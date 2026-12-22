// Runs the sample intents end to end: real HTTP server, real chat endpoint, real model, fresh user each time.
//   npm run eval                 all intents not yet in results.json (so a run can continue after a quota runs out)
//   npm run eval -- --fresh      start again
//   npm run eval -- --only 1,5   just these, again
//   npm run eval -- --regrade    no model: only grade the saved conversations again with the grader as it is now
// Every saved row is graded again on each run, so a report never mixes two versions of the grader.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLlm, type Llm } from '../src/llm.ts';
import { AppError } from '../src/rules.ts';
import type { Run } from '../src/results.ts';
import { Expect } from './golden.ts';
import { grade, GRADER, type Intent } from './grade.ts';
import { report } from './report.ts';
import { converse, serve } from './session.ts';

// Groq list price in USD per million tokens (input, output), read on 21 Dec 2026. The free plan itself costs nothing.
const PRICES: Record<string, [number, number]> = {
  'openai/gpt-oss-120b': [0.33, 0.71], 'qwen/qwen3.8-27b': [0.8, 4], 'openai/gpt-oss-20b': [0.17, 0.36],
};
const file = (name: string) => new URL(name, import.meta.url);
const golden = file('../data/golden.json'); // saved chats a person has labelled: see evals/golden.ts
const intents: Intent[] = [...JSON.parse(readFileSync(file('../data/intents.json'), 'utf8')), ...(existsSync(golden) ? JSON.parse(readFileSync(golden, 'utf8')) : [])];

for (const i of intents) Expect.parse(i.expect); // a label that grade() does not know must stop the run, not be skipped

const flag = (name: string) => process.argv.includes(name);
const only = flag('--only') ? process.argv[process.argv.indexOf('--only') + 1].split(',').map(Number) : null;
/** A row whose chat ended in an error has nothing to grade. */
const graded = (row: Run): Run => {
  const intent = intents.find((i) => i.id === row.id);
  return row.error || !intent ? row : { ...row, ...grade(intent, row as any), grader: GRADER };
};
let results: Run[] = (!flag('--fresh') && existsSync(file('results.json')) ? JSON.parse(readFileSync(file('results.json'), 'utf8')) : []).map(graded);
const save = () => {
  writeFileSync(file('results.json'), JSON.stringify(results.sort((a, b) => a.id - b.id), null, 1) + '\n');
  const md = report(results, 'evals/results.json');
  writeFileSync(file('RESULTS.md'), md);
  return md;
};
if (flag('--regrade')) {
  console.log(save());
  process.exit(0);
}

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
for (const intent of intents.filter((i) => (only ? only.includes(i.id) : !results.some((r) => r.id === i.id && !r.error)))) {
  waits = [];
  usd = tokens = 0;
  models = new Set();
  await reset();
  const { error, seen, ms, start } = await converse(base, intent);
  // ms is the time to this request's first answer, so only waits that ended within it are taken out; earlier and later turns wait too.
  const sum = (list: typeof waits) => list.reduce((total, [, w]) => total + w, 0);
  const at = new Date(start).toISOString(), waited = sum(waits), old = results.find((r) => r.id === intent.id);
  const common = { id: intent.id, text: intent.text, city: intent.profile.city, ms: ms - sum(waits.filter(([end]) => end > start && end <= start + ms)), waited, usd, tokens, models: [...models], at };
  const nothing: Run = old && !old.error ? old : { ...common, error: error!, success: false, violations: [], problems: [], toolCalls: 0 }; // a chat error never replaces an answer
  const row = seen ? graded({ ...common, ...seen } as unknown as Run) : nothing, result = (x: Run) => x.error ?? (x.success ? 'pass' : 'fail');
  // An earlier try stays in the record, so running a request again cannot hide that it failed before.
  row.tries = [...(old?.tries ?? (old ? [{ at: old.at ?? 'not recorded', result: result(old) }] : [])), { at, result: error ?? result(row) }];
  results = [...results.filter((r) => r.id !== intent.id), row];
  save();
  if (error) {
    console.log(`Stopped at request ${intent.id}: ${error} Run again later to continue.`);
    break;
  }
  console.log(`${String(intent.id).padStart(2)} ${row.success ? 'pass' : 'FAIL'} ${row.ms}ms ${row.toolCalls} tools  ${intent.text}${row.problems.length ? `  <- ${row.problems.join('; ')}` : ''}`);
}
close();
console.log(`\n${save()}`);
process.exit(0);
