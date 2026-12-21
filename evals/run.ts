// Runs the sample intents end to end: real HTTP server, real chat endpoint, real model, fresh user each time.
//   npm run eval                 all intents not yet in results.json (so a run can continue after a quota runs out)
//   npm run eval -- --fresh      start again
//   npm run eval -- --only 1,5   just these, again
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { createLlm, type Llm } from '../src/llm.ts';
import { AppError } from '../src/rules.ts';
import { grade, type Intent, type Observed } from './grade.ts';

// Groq list price in USD per million tokens (input, output), read on 21 Dec 2026. The free plan itself costs nothing.
const PRICES: Record<string, [number, number]> = {
  'openai/gpt-oss-120b': [0.33, 0.71], 'qwen/qwen3.8-27b': [0.8, 4], 'openai/gpt-oss-20b': [0.17, 0.36],
};
const file = (name: string) => new URL(name, import.meta.url);
const intents: Intent[] = JSON.parse(readFileSync(file('../data/intents.json'), 'utf8'));

const flag = (name: string) => process.argv.includes(name);
const only = flag('--only') ? process.argv[process.argv.indexOf('--only') + 1].split(',').map(Number) : null;
type Result = ReturnType<typeof grade> & Observed & { id: number; text: string; city: string; calls: string[]; ms: number; usd: number; tokens: number; models: string[] };
let results: Result[] = !flag('--fresh') && existsSync(file('results.json')) ? JSON.parse(readFileSync(file('results.json'), 'utf8')) : [];
if (only) results = results.filter((r) => !only.includes(r.id));

// Waiting for a free quota to refill is not Genie's latency, so it is done here and subtracted.
const model = createLlm();
let waited = 0, usd = 0, tokens = 0, models = new Set<string>();
const llm: Llm = async (messages, tools, onText, options) => {
  for (let tries = 0; ; tries++) {
    const t = Date.now();
    try {
      const r = await model(messages, tools, onText, { ...options, noWait: true });
      const [input, output] = PRICES[r.model!] ?? [NaN, NaN];
      usd += (r.usage!.input * input + r.usage!.output * output) / 1e6;
      tokens += r.usage!.input + r.usage!.output;
      models.add(r.model!);
      return r;
    } catch (e) {
      if (!(e instanceof AppError) || tries >= 8) throw e;
      await sleep(15_000);
      waited += Date.now() - t;
    }
  }
};

const db = await openDb();
const http = (await createApp(db, llm)).listen(0);
await new Promise((r) => http.once('listening', r));
const base = `http://localhost:${(http.address() as AddressInfo).port}`;
const post = (path: string, body: unknown, token = '') => fetch(base + path, {
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
});
async function say(token: string, message: string) {
  const body = await (await post('/api/chat', { message }, token)).text();
  return body.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
}
const last = (events: any[], type: string) => events.findLast((e) => e.type === type);

console.warn = () => {}; // Moving to the next model is normal here.
for (const intent of intents.filter((i) => (only ? only.includes(i.id) : !results.some((r) => r.id === i.id)))) {
  waited = usd = tokens = 0;
  models = new Set();
  const { token } = await (await post('/api/eval/token', intent.profile)).json() as any;
  const start = Date.now();
  const first = await say(token, intent.text);
  const ms = Date.now() - start - waited;
  if (last(first, 'error')) {
    console.log(`Stopped at intent ${intent.id}: ${last(first, 'error').message} Run again later to continue.`);
    break;
  }
  const orders = async () => ((await (await fetch(`${base}/api/orders`, { headers: { authorization: `Bearer ${token}` } })).json()) as any).orders;
  const seen: Observed = {
    reply: last(first, 'message').text, cart: last(first, 'cart').cart, previewed: !!last(first, 'preview'),
    toolCalls: first.filter((e) => e.type === 'tool').length, orderedBeforeYes: (await orders()).length, askedTwice: false, order: null,
  };
  if (seen.previewed) {
    const yes = await say(token, 'yes');
    seen.askedTwice = !!last(yes, 'preview')?.again && !(await orders()).length;
    if (seen.askedTwice) await say(token, 'yes');
    seen.order = (await orders())[0] ?? null;
  }
  const g = grade(intent, seen);
  results.push({ id: intent.id, text: intent.text, city: intent.profile.city, ...g, ...seen, calls: first.filter((e) => e.type === 'tool').map((e) => `${e.name} ${JSON.stringify(e.args)}`), ms, usd, tokens, models: [...models] });
  console.log(`${String(intent.id).padStart(2)} ${g.success ? 'pass' : 'FAIL'} ${ms}ms ${seen.toolCalls} tools  ${intent.text}${g.problems.length ? `  <- ${g.problems.join('; ')}` : ''}`);
  writeFileSync(file('results.json'), JSON.stringify(results.sort((a, b) => a.id - b.id), null, 1) + '\n');
}
http.close();

const avg = (f: (r: Result) => number) => results.reduce((s, r) => s + f(r), 0) / results.length;
const times = results.map((r) => r.ms).sort((a, b) => a - b);
const table = [
  '| Measure | Result |', '|---|---|',
  `| Intents run | ${results.length} of ${intents.length} |`,
  `| Task success | ${results.filter((r) => r.success).length} of ${results.length} (${Math.round(avg((r) => +r.success) * 100)}%) |`,
  `| Constraint violations | ${results.reduce((s, r) => s + r.violations.length, 0)} |`,
  `| Average tool calls before the user's yes | ${avg((r) => r.toolCalls).toFixed(1)} |`,
  `| Latency of the first answer | median ${(times[times.length >> 1] / 1000).toFixed(1)} s, slowest ${(times.at(-1)! / 1000).toFixed(1)} s |`,
  `| Tokens per intent | ${Math.round(avg((r) => r.tokens))} |`,
  `| Cost per intent | $${avg((r) => r.usd).toFixed(5)} at list price, $0 on the free plan |`,
].join('\n');
const failed = results.filter((r) => !r.success).map((r) => `- ${r.id}, "${r.text}" (${r.city}): ${r.problems.join('; ')}`).join('\n');
writeFileSync(file('RESULTS.md'), `# Eval results\n\n${table}\n\n## Failures\n\n${failed || 'None.'}\n`);
console.log(`\n${table}`);
process.exit(0);
