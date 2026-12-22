// One conversation as a user has it: a fresh user, the real chat endpoint, then "yes" to whatever is previewed.
// run.ts uses it with real models, baselines.ts with scripted ones, so both are graded on exactly the same evidence.
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import type { Llm } from '../src/llm.ts';
import type { Intent, Observed } from './grade.ts';

/** The whole app with an in-memory database and the given model. Every conversation comes from this one address,
 * so the rate counters are cleared before each one: they protect a public server, not this private one. */
export async function serve(llm: Llm) {
  const db = await openDb();
  const http = (await createApp(db, llm)).listen(0);
  await new Promise((r) => http.once('listening', r));
  return { base: `http://localhost:${(http.address() as AddressInfo).port}`, close: () => http.close(), reset: () => db.query('DELETE FROM hits') };
}

const last = (events: any[], type: string) => events.findLast((e) => e.type === type);

/** `ms` is the time to the first answer. `error` is set when the chat itself failed, for example when a quota ran out. */
export async function converse(base: string, intent: Intent) {
  const send = (method: string, path: string, token: string, body?: unknown) => fetch(base + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  });
  /** A refused request (a rate limit, say) comes back as an error event, so it is never graded as the agent's answer. */
  const say = async (token: string, message: string) => {
    const res = await send('POST', '/api/chat', token, { message });
    if (!res.ok) return [{ type: 'error', message: `HTTP ${res.status}: ${((await res.json().catch(() => ({}))) as any).message ?? ''}` }];
    return (await res.text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  };
  const { token } = await (await send('POST', '/api/eval/token', '', intent.profile)).json() as any;
  const orders = async () => ((await (await send('GET', '/api/orders', token)).json()) as any).orders;

  const start = Date.now();
  const first = await say(token, intent.text);
  const ms = Date.now() - start;
  const calls = first.filter((e) => e.type === 'tool');
  if (last(first, 'error')) return { error: last(first, 'error').message as string, ms, start, calls: [], seen: null };
  const seen: Observed = {
    reply: last(first, 'message').text, cart: last(first, 'cart').cart, previewed: !!last(first, 'preview'),
    toolCalls: calls.length, orderedBeforeYes: (await orders()).length, askedTwice: false, order: null,
  };
  if (seen.previewed) {
    const yes = await say(token, 'yes');
    if (last(yes, 'error')) return { error: last(yes, 'error').message as string, ms, start, calls: [], seen: null };
    seen.askedTwice = !!last(yes, 'preview')?.again && !(await orders()).length;
    const again = seen.askedTwice ? await say(token, 'yes') : [];
    if (last(again, 'error')) return { error: last(again, 'error').message as string, ms, start, calls: [], seen: null };
    seen.order = (await orders())[0] ?? null;
  }
  return { error: null, ms, start, seen, calls: calls.map((e) => `${e.name} ${JSON.stringify(e.args)}`) };
}
