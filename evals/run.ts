// Runs the sample intents end to end: real HTTP server, real chat endpoint, real model, fresh user each time.
//   npm run eval                 all intents not yet in results.json (so a run can continue after a quota runs out)
//   npm run eval -- --fresh      start again
//   npm run eval -- --only 1,5   just these, again
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLlm, type Llm } from '../src/llm.ts';
import { AppError } from '../src/rules.ts';
import { grade, type Intent, type Observed } from './grade.ts';
import { report } from './report.ts';
import { converse, serve } from './session.ts';

// Groq list price in USD per million tokens (input, output), read on 21 Dec 2026. The free plan itself costs nothing.
const PRICES: Record<string, [number, number]> = {
  'openai/gpt-oss-120b': [0.33, 0.71], 'qwen/qwen3.8-27b': [0.8, 4], 'openai/gpt-oss-20b': [0.17, 0.36],
};
const file = (name: string) => new URL(name, import.meta.url);
const golden = file('../data/golden.json'); // saved chats a person has labelled: see evals/golden.ts
const intents: Intent[] = [...JSON.parse(readFileSync(file('../data/intents.json'), 'utf8')), ...(existsSync(golden) ? JSON.parse(readFileSync(golden, 'utf8')) : [])];

const flag = (name: string) => process.argv.includes(name);
const only = flag('--only') ? process.argv[process.argv.indexOf('--only') + 1].split(',').map(Number) : null;
type Result = ReturnType<typeof grade> & Observed & { id: number; text: string; city: string; calls: string[]; ms: number; usd: number; tokens: number; models: string[]; at: string };
let results: Result[] = !flag('--fresh') && existsSync(file('results.json')) ? JSON.parse(readFileSync(file('results.json'), 'utf8')) : [];
if (only) results = results.filter((r) => !only.includes(r.id));

// Waiting for a free quota to refill is not Genie's latency, so it is done here and subtracted.
const model = createLlm();
let waits: [end: number, ms: number][] = [], usd = 0, tokens = 0, models = new Set<string>();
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
      waits.push([Date.now(), Date.now() - t]);
    }
  }
};

const { base, close, reset } = await serve(llm);
console.warn = () => {}; // Moving to the next model is normal here.
for (const intent of intents.filter((i) => (only ? only.includes(i.id) : !results.some((r) => r.id === i.id)))) {
  waits = [];
  usd = tokens = 0;
  models = new Set();
  await reset();
  const { error, seen, calls, ms, start } = await converse(base, intent);
  if (error) {
    console.log(`Stopped at intent ${intent.id}: ${error} Run again later to continue.`);
    break;
  }
  // ms is the time to the first answer, so only waits that ended before it count; later yes turns wait too.
  const waited = waits.filter(([end]) => end <= start + ms).reduce((sum, [, w]) => sum + w, 0);
  const g = grade(intent, seen!);
  results.push({ id: intent.id, text: intent.text, city: intent.profile.city, ...g, ...seen!, calls, ms: ms - waited, usd, tokens, models: [...models], at: new Date(start).toISOString() });
  console.log(`${String(intent.id).padStart(2)} ${g.success ? 'pass' : 'FAIL'} ${ms - waited}ms ${seen!.toolCalls} tools  ${intent.text}${g.problems.length ? `  <- ${g.problems.join('; ')}` : ''}`);
  writeFileSync(file('results.json'), JSON.stringify(results.sort((a, b) => a.id - b.id), null, 1) + '\n');
}
close();

const md = report(results, 'evals/results.json', intents.length);
writeFileSync(file('RESULTS.md'), md);
console.log(`\n${md}`);
process.exit(0);
