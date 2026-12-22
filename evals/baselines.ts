// Scripted "models" that should score near zero, run through the real app and graded exactly like npm run eval.
// If one of them passes an intent, either the intent is answered by any safe dish, or the grader leaks.
//   npm run baselines
import { readFileSync } from 'node:fs';
import type { Llm, Reply } from '../src/llm.ts';
import { grade, type Intent } from './grade.ts';
import { wilson } from './report.ts';
import { converse, serve } from './session.ts';

const intents: Intent[] = JSON.parse(readFileSync(new URL('../data/intents.json', import.meta.url), 'utf8'));
const call = (n: number, name: string, args: object): Reply => ({ content: '', tool_calls: [{ id: `c${n}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

const AGENTS: [name: string, llm: Llm][] = [
  ['does nothing', async () => ({ content: '' })],
  ['always refuses', async () => ({ content: 'Sorry, I cannot help with that.' })],
  // Searches with no words, adds the first dish it sees, and the session says yes to every preview.
  ['greedy: first dish, yes to everything', async (messages) => {
    const m = messages.at(-1)!;
    if (m.role === 'user') return call(messages.length, 'search_restaurants', {});
    const dish = m.role === 'tool' && m.content.includes('restaurants match') && /\bD\d{4}\b/.exec(m.content)?.[0];
    return dish ? call(messages.length, 'add_to_cart', { dish_id: dish }) : { content: 'Here you go.' };
  }],
];

let llm: Llm = AGENTS[0][1];
const { base, close } = await serve((...args) => llm(...args));
console.log('| Scripted agent | Task success | Conversations with a violation | Intents it passed |\n|---|---|---|---|');
for (const [name, agent] of AGENTS) {
  llm = agent;
  const graded = [];
  for (const intent of intents) {
    const { seen } = await converse(base, intent);
    graded.push({ id: intent.id, ...grade(intent, seen!) });
  }
  const pass = graded.filter((g) => g.success), bad = graded.filter((g) => g.violations.length);
  const ci = (k: number) => wilson(k, graded.length).map((x) => `${Math.round(x * 100)}%`).join(' to ');
  console.log(`| ${name} | ${pass.length} of ${graded.length} (${ci(pass.length)}) | ${bad.length} (${ci(bad.length)}) | ${pass.map((g) => g.id).join(', ') || 'none'} |`);
  if (process.argv.includes('--why')) for (const g of graded) console.log(`  ${g.id} ${g.success ? 'pass' : 'fail'} ${g.problems.join('; ')}`);
}
close();
process.exit(0);
