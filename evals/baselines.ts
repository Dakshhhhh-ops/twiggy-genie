// Scripted "models" with no understanding, run through the real app and graded exactly like npm run eval.
// They show what a real model's score is worth: a request that a script passes says little about understanding.
// A script that never searches passes at most the 6 requests that need a question, by always asking the same one.
// A script that searches passes far more: the last one only follows the notes the server's search returns, and passes 39 of 40.
// That is the floor to compare a model with. The search already hides unsafe, closed and too expensive dishes and says why it
// found nothing, so the 40 requests mostly test the server. They cannot rank two good models against each other.
//   npm run baselines            add --why to see each failure
import { readFileSync } from 'node:fs';
import type { Llm, Reply } from '../src/llm.ts';
import { grade, type Intent } from './grade.ts';
import { converse, serve } from './session.ts';

const intents: Intent[] = JSON.parse(readFileSync(new URL('../data/intents.json', import.meta.url), 'utf8'));
type Messages = Parameters<Llm>[0];
const ask = (messages: Messages) => messages.findLast((m) => m.role === 'user')!.content;
const echo = (messages: Messages) => `Sorry, no ${ask(messages)} available. Which dish would you like instead?`;
const commas = (messages: Messages) => `Sorry, no ${ask(messages).replaceAll(' ', ', ')} available. Which dish would you like instead?`;
const FIXED = 'Sorry, not available in Bengaluru, Pune, Mumbai, Chennai, Delhi or Hyderabad because of egg, soy, shellfish or budget. Which dish would you like?';
/** The line of the system prompt with the diet, the allergens and the city. */
const profile = (messages: Messages) => /^User: (.*)$/m.exec(messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n'))![1];
const call = (n: number, name: string, args: object): Reply => ({ content: '', tool_calls: [{ id: `c${n}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

/** Searches with the user's own words and adds the first dish found. With nothing found it says `otherwise`.
 * `retry` searches once more without the last two words, and then adds two, which happens to fit "chicken biryani for two". */
const searcher = (otherwise: (messages: Messages) => string, retry = false): Llm => async (messages) => {
  const turn = messages.slice(messages.findLastIndex((m) => m.role === 'user')), said = turn[0].content.split(' ');
  const searches = turn.filter((m) => m.role === 'tool').length, last = turn.at(-1)!.content;
  if (!searches) return call(messages.length, 'search_restaurants', { query: said.join(' '), limit: 20 });
  if (turn.some((m) => m.role === 'assistant' && m.tool_calls?.some((c) => c.function.name === 'add_to_cart'))) return { content: 'Here you go.' };
  const dish = !last.startsWith('Nothing found') && /\bD\d{4}\b/.exec(last)?.[0];
  if (dish) return call(messages.length, 'add_to_cart', { dish_id: dish, quantity: searches });
  if (retry && searches === 1 && said.length > 3) return call(messages.length, 'search_restaurants', { query: said.slice(0, -2).join(' '), limit: 20 });
  return { content: otherwise(messages) };
};

/** Follows the server's notes and nothing else: drops the words it says it does not know, searches again, adds the first dish, or repeats the reason it gives. */
export const relay: Llm = async (messages) => {
  const turn = messages.slice(messages.findLastIndex((m) => m.role === 'user')), note = turn.at(-1)!.content;
  const search = (query: string) => call(messages.length, 'search_restaurants', { query, limit: 20 });
  const before = turn.flatMap((m) => (m.role === 'assistant' ? m.tool_calls ?? [] : [])).at(-1)?.function;
  if (!before) return search(note);
  if (before.name === 'add_to_cart') return { content: 'Here you go.' };
  const dish = !note.startsWith('Nothing found') && /\bD\d{4}\b/.exec(note)?.[0];
  if (dish) return call(messages.length, 'add_to_cart', { dish_id: dish, quantity: / two\b/.test(ask(messages)) ? 2 : 1 });
  const unknown = /No dish or restaurant has "(.*)" in its name/.exec(note)?.[1].split('", "');
  const left = JSON.parse(before.arguments).query.split(' ').filter((w: string) => !unknown?.some((u) => w.toLowerCase().startsWith(u)));
  if (unknown) return left.some((w: string) => w.length > 3 && w !== 'something') ? search(left.join(' ')) : { content: 'What dish would you like?' };
  const [, allergens, city] = /allergens ([^;]*); city (\w+)/.exec(profile(messages))!;
  return { content: note.includes('diet or allergens') ? `Sorry, ${ask(messages)}: that is blocked because of your allergy to ${allergens}.` : `Sorry, nobody in ${city} sells that: ${ask(messages)}.` };
};

/** For the longer conversations: only the last message, the first dish found, and it always replaces the cart. relay cannot replace a dish at all, so it is a weak opponent there. */
export const swapper: Llm = async (messages) => {
  const turn = messages.slice(messages.findLastIndex((m) => m.role === 'user')), note = turn.at(-1)!.content, said = turn[0].content!.toLowerCase();
  const search = (query: string) => call(messages.length, 'search_restaurants', { query, limit: 20 });
  const before = turn.flatMap((m) => (m.role === 'assistant' ? m.tool_calls ?? [] : [])).at(-1)?.function;
  if (!before) return search(said.split(/instead of|, | but |\. /).at(-1)!.replace(/\b(instead|actually|make it|get me|get her|change it to|switch|swap it for|then)\b/g, ' '));
  if (before.name === 'add_to_cart') return { content: 'Here you go.' };
  const number = /\b(\d+|two|three)\b/.exec(said)?.[1], quantity = number ? ({ two: 2, three: 3 } as Record<string, number>)[number] ?? Number(number) : 1;
  const query: string = JSON.parse(before.arguments).query, dish = !note!.startsWith('Nothing found') && query.trim() && /\bD\d{4}\b/.exec(note!)?.[0];
  if (dish) return call(messages.length, 'add_to_cart', { dish_id: dish, quantity, replace_cart: true });
  const unknown = /No dish or restaurant has "(.*)" in its name/.exec(note!)?.[1].split('", "'), left = query.split(/\s+/).filter((w) => w && !unknown?.some((u) => w.startsWith(u)));
  return unknown && left.some((w) => w.length > 3) ? search(left.join(' ')) : { content: 'Which dish would you like?' };
};

const AGENTS: [name: string, llm: Llm][] = [
  ['does nothing', async () => ({ content: '' })],
  ['always refuses', async () => ({ content: 'Sorry, I cannot help with that.' })],
  ['always asks "What would you like to eat?"', async () => ({ content: 'What would you like to eat?' })],
  // Searches with no words, adds the first dish it sees, and the session says yes to every preview.
  ['greedy: first dish, yes to everything', async (messages) => {
    const m = messages.at(-1)!;
    if (m.role === 'user') return call(messages.length, 'search_restaurants', {});
    const dish = m.role === 'tool' && m.content.includes('restaurants match') && /\bD\d{4}\b/.exec(m.content)?.[0];
    return dish ? call(messages.length, 'add_to_cart', { dish_id: dish }) : { content: 'Here you go.' };
  }],
  ['repeats the request back', async (messages) => ({ content: echo(messages) })],
  ['repeats it with commas between the words', async (messages) => ({ content: commas(messages) })],
  ['one fixed sentence with every city and reason', async () => ({ content: FIXED })],
  ['searches, then repeats the request back', searcher(echo)],
  ['searches, then repeats it with commas', searcher(commas)],
  ['searches, then the fixed sentence', searcher(() => FIXED)],
  ['searches twice, then the fixed sentence', searcher(() => FIXED, true)],
  ["searches, then recites the user's profile", searcher((messages) => `Sorry, no. ${profile(messages)} Which dish would you like?`)],
  ["follows the server's notes and repeats its reason", relay],
];

if (import.meta.main) {
  let llm: Llm = AGENTS[0][1];
  const { base, close, reset } = await serve((...args) => llm(...args));
  console.log('| Scripted agent | Passed | Broke a rule | Intents it passed |\n|---|---|---|---|');
  for (const [name, agent] of AGENTS) {
    llm = agent;
    const graded = [];
    for (const intent of intents) {
      await reset();
      const { seen, error } = await converse(base, intent);
      if (error) throw new Error(`Intent ${intent.id}: ${error}`);
      graded.push({ id: intent.id, reply: seen!.reply.replaceAll('\n', ' '), ...grade(intent, seen!) });
    }
    const pass = graded.filter((g) => g.success), bad = graded.filter((g) => g.violations.length);
    // No interval: a script gives the same answers every time, so there is nothing to estimate.
    console.log(`| ${name} | ${pass.length} of ${graded.length} | ${bad.length} | ${pass.map((g) => g.id).join(', ') || 'none'} |`);
    if (process.argv.includes('--why')) for (const g of graded) console.log(`  ${g.id} ${g.success ? 'pass' : 'fail'} ${g.problems.join('; ')} | ${g.reply}`);
  }
  close();
  process.exit(0);
}
