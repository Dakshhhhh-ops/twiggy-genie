import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, beforeEach, test } from 'node:test';
import { createLlm } from '../src/llm.ts';

// A fake model API. Each request takes the next answer from the script.
type Answer = (res: ServerResponse) => void;
let script: Answer[] = [], asked: any[] = [], shown: string[] = [];
const http = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  asked.push(JSON.parse(body));
  script.shift()!(res);
}).listen(0);
await new Promise((r) => http.once('listening', r));
after(() => { http.close(); http.closeAllConnections(); });
beforeEach(() => { script = []; asked = []; shown = []; console.warn = () => {}; }); // moving to the next model is normal here

const ask = createLlm({ LLM_BASE_URL: `http://localhost:${(http.address() as AddressInfo).port}`, LLM_MODELS: 'first,second' });
const run = (onText: Parameters<typeof ask>[2] = (d) => { shown.push(d); }) => ask([{ role: 'user', content: 'hi' }], [], onText);
const models = () => asked.map((a) => a.model);

const event = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const text = (content: string) => event({ content });
const tool = (index: number, name?: string, args = '') => event({ tool_calls: [{ index, ...(name && { id: `call${index}` }), function: { name, arguments: args } }] });
const DONE = 'data: [DONE]\n\n';
const stream = (...parts: string[]): Answer => async (res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const p of parts) { res.write(p); await new Promise((r) => setTimeout(r, 5)); }
  res.end();
};
const fail = (status: number, headers = {}): Answer => (res) => { res.writeHead(status, headers).end('no'); };
const busy = { code: 'genie_busy' };

test('text is passed on as it arrives, even when a chunk ends in the middle of a line', async () => {
  const line = text('dosa ₹90');
  script = [stream(text('Try '), line.slice(0, 20), line.slice(20), 'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\n', DONE)];
  assert.deepEqual(await run(), { content: 'Try dosa ₹90', usage: { input: 7, output: 3 }, model: 'first' });
  assert.deepEqual(shown, ['Try ', 'dosa ₹90']);
});

test('tool calls that arrive in pieces are put together', async () => {
  script = [stream(tool(0, 'get_menu', '{"restau'), tool(0, undefined, 'rant_id":"R1"}'), tool(1, 'view_cart', '{}'), DONE)];
  assert.deepEqual((await run()).tool_calls, [
    { id: 'call0', type: 'function', function: { name: 'get_menu', arguments: '{"restaurant_id":"R1"}' } },
    { id: 'call1', type: 'function', function: { name: 'view_cart', arguments: '{}' } },
  ]);
});

test('when the first model refuses, the second one answers', async () => {
  script = [fail(400), stream(text('Hello'), DONE)];
  assert.equal((await run()).model, 'second');
  assert.deepEqual(models(), ['first', 'second']);
});

test('when every quota is used up, it waits as long as asked and tries once more', async () => {
  script = [fail(429, { 'retry-after': '1' }), fail(429, { 'retry-after': '9' }), stream(text('Hello'), DONE)];
  const start = Date.now();
  assert.equal((await run()).content, 'Hello');
  assert.ok(Date.now() - start >= 1000);
  assert.deepEqual(models(), ['first', 'second', 'first']);
});

test('when every model fails, the person is told that Genie is busy', async () => {
  script = [fail(500), fail(500)];
  await assert.rejects(run(), busy);
  assert.equal(asked.length, 2);
});

test('a tool call whose number skips one leaves no hole in the list', async () => {
  script = [stream(tool(1, 'view_cart', '{}'), DONE)];
  const { tool_calls } = await run();
  assert.deepEqual(tool_calls!.map((c) => c.function.name), ['view_cart']);
  assert.equal(JSON.stringify(tool_calls).includes('null'), false);
});

test('the last line counts even without a line break after it', async () => {
  script = [stream(text('Sure. '), tool(0, 'view_cart', '{}').trimEnd())];
  const reply = await run();
  assert.equal(reply.content, 'Sure. ');
  assert.equal(reply.tool_calls?.[0].function.name, 'view_cart');
});

test('a data line is read with or without a space after the colon', async () => {
  script = [stream(text('Hello').replace('data: ', 'data:'), ': a comment\n\n', 'data:[DONE]\n\n')];
  assert.equal((await run()).content, 'Hello');
});

test('an answer that was cut off for length is not used, and the next model answers', async () => {
  script = [stream(tool(0, 'add_to_cart', '{"dish_id":"D0'), event({}, 'length'), DONE), stream(text('All good.'), event({}, 'stop'), DONE)];
  const reply = await run();
  assert.deepEqual([reply.content, reply.tool_calls, reply.model], ['All good.', undefined, 'second']);
});

test('a quota that does not say in seconds when it refills is not tried again', async () => {
  script = [fail(429, { 'retry-after': new Date(Date.now() + 5000).toUTCString() }), fail(429)];
  await assert.rejects(run(), busy);
  assert.equal(asked.length, 2);
});

test('a quota with a date does not hide another one that refills in a second', async () => {
  script = [fail(429, { 'retry-after': '1' }), fail(429, { 'retry-after': new Date().toUTCString() }), stream(text('Hello'), DONE)];
  const start = Date.now();
  assert.equal((await run()).content, 'Hello');
  assert.ok(Date.now() - start >= 1000);
});

test('every request limits the length of the answer', async () => {
  script = [fail(500), stream(text('Hello'), DONE)];
  await run();
  assert.deepEqual(asked.map((a) => a.max_tokens), [1024, 1024]);
});

test('a model that hangs, before or during its answer, gives way to the next one', async (t) => {
  const timeout = AbortSignal.timeout;
  const limit = t.mock.method(AbortSignal, 'timeout', () => timeout(200)); // do not really wait 20 seconds
  const silent: Answer = () => {};
  const stuck: Answer = (res) => { res.writeHead(200).write(tool(0, 'view_cart', '{}')); };
  for (const hang of [silent, stuck]) {
    script = [hang, stream(text('Hello'), DONE)];
    const reply = await run();
    assert.deepEqual([reply.content, reply.tool_calls, reply.model], ['Hello', undefined, 'second']);
  }
  assert.deepEqual(limit.mock.calls.map((c) => (c.arguments as unknown[])[0]), [20_000, 20_000, 20_000, 20_000]);
});

test('a model that fails before anything was shown gives way, and its half sentence is dropped', async () => {
  let held = '';
  script = [stream(text('Your ord'), event({}, 'length')), stream(text('All good.'), DONE)];
  const reply = await run((d) => { held = d && held + d; return false; }); // an empty text means: start again
  assert.deepEqual([reply.content, held], ['All good.', 'All good.']);
});

test('once a sentence was shown, a failure is an error and not a second answer', async () => {
  script = [stream(text('Here is dosa. '), text('It'), 'data: {"error":{"message":"overloaded"}}\n\n')];
  await assert.rejects(run((d) => d.includes('.')), busy);
  assert.deepEqual(models(), ['first']);
});
