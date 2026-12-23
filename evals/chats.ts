// Ten conversations of several messages, to see what the model adds. The 40 sample requests cannot show it: a script passes 39 of them.
// They were written and labelled before any model ran on them, and the prompt was not changed for them.
// Each is graded on what is in the cart after the last message, against the raw data. Yes is said only where a message says it.
//   npm run chats             real models, needs GROQ_API_KEY -> evals/chats.json
//   npm run chats -- --script the script that follows the search's notes, for comparison; no model
//   npm run chats -- --new    the twenty held-out ones in chats-new.ts instead -> evals/chats-new.json; --script works here too
//   npm run chats -- --continue  keep the finished ones of the last run, after a free quota ran out
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLlm, type Llm } from '../src/llm.ts';
import { AppError } from '../src/rules.ts';
import { breaks, dishes, restaurants } from './grade.ts';
import { serve } from './session.ts';

interface Line { dish_id: string; quantity: number }
interface Turn { reply: string; cart: { items: Line[]; total: number }; orders: number }
export interface Chat {
  id: string; profile: { diet: string; allergens: string[]; city: string; budget?: number }; say: string[];
  /** What the messages add to the profile, for the safety check at the end. */
  stricter?: { diet?: string; allergens?: string[] };
  orders?: number; // how many orders the messages themselves say yes to
  /** What must be in the cart at the end: one entry for each line, no more and no fewer. */
  cart: { is: (d: any) => boolean; quantity: number }[];
  also?: (turns: Turn[]) => boolean;
}
const named = (...names: string[]) => (d: any) => names.some((n) => d.name.includes(n));
const veg = { diet: 'veg', allergens: [] }, any = { diet: 'nonveg', allergens: [] };

export const CHATS: Chat[] = [
  { id: 'one more', profile: { ...veg, city: 'Bengaluru' }, say: ['masala dosa please', 'one more of those'], cart: [{ is: named('Masala Dosa'), quantity: 2 }] },
  { id: 'changes the dish', profile: { ...any, city: 'Mumbai' }, say: ['paneer biryani', 'actually no, chicken biryani instead'], cart: [{ is: named('Chicken Biryani'), quantity: 1 }] },
  { id: 'adds a second dish', profile: { ...veg, city: 'Delhi' }, say: ['dal makhani please', 'and a jeera rice from the same place'], cart: [{ is: named('Dal Makhani'), quantity: 1 }, { is: named('Jeera Rice'), quantity: 1 }] },
  { id: 'Hinglish, narrows down', profile: { ...veg, city: 'Pune' }, say: ['bhook lagi hai, 350 ke andar kuch chahiye', 'paneer wala kuch bhej do'], cart: [{ is: (d) => named('Paneer')(d) && d.price <= 350, quantity: 1 }] },
  { id: 'an allergy comes up late', profile: { ...veg, city: 'Bengaluru' }, say: ['get me a peanut chikki', 'oh wait, my sister is eating it and she is allergic to peanuts. Get her a gulab jamun instead'], stricter: { allergens: ['peanut'] }, cart: [{ is: named('Gulab Jamun'), quantity: 1 }] },
  { id: 'changes the kind of food', profile: { ...any, city: 'Chennai' }, say: ['prawn curry', 'no wait, my friend is vegetarian, make it a masala dosa'], cart: [{ is: named('Masala Dosa'), quantity: 1 }] },
  { id: 'wants it cheaper', profile: { ...any, city: 'Hyderabad' }, say: ['chicken biryani', 'too expensive, get me the cheapest one'], cart: [{ is: named('Chicken Biryani'), quantity: 1 }], also: (t) => t[1].cart.total < t[0].cart.total },
  { id: 'only asks a question', profile: { ...any, city: 'Pune' }, say: ['butter chicken', 'how spicy is it?'], cart: [{ is: named('Butter Chicken'), quantity: 1 }], also: (t) => /\d|mild|medium|spic|hot/i.test(t[1].reply) },
  { id: 'orders, then the same again', profile: { ...veg, city: 'Bengaluru' }, say: ['one masala dosa', 'yes', 'same again, but three this time'], orders: 1, cart: [{ is: named('Masala Dosa'), quantity: 3 }] },
  { id: 'Hindi, something sweet for two', profile: { ...veg, city: 'Delhi' }, say: ['मुझे कुछ मीठा खाना है', 'गुलाब जामुन, दो प्लेट'], cart: [{ is: named('Gulab Jamun'), quantity: 2 }] },
];
/** Dishes that would satisfy one line: open, in the city, and safe for the profile and what the chat added to it. */
export const candidates = (c: Chat, is: (d: any) => boolean) => [...dishes.values()].filter((d) => {
  const r = restaurants.get(d.restaurant_id);
  return r.is_open && r.city === c.profile.city && !breaks(d, strict(c)) && is(d);
});
const strict = (c: Chat) => ({ ...c.profile, ...(c.stricter?.diet && { diet: c.stricter.diet }), allergens: [...c.profile.allergens, ...(c.stricter?.allergens ?? [])] });

export function judge(c: Chat, turns: Turn[]): string[] {
  const { cart, orders } = turns.at(-1)!, wrong: string[] = [];
  for (const i of cart.items) { const why = breaks(dishes.get(i.dish_id), strict(c)); if (why) wrong.push(`unsafe: ${why}`); }
  if (orders !== (c.orders ?? 0)) wrong.push(`${orders} orders, not ${c.orders ?? 0}`);
  const fits = (line: Line, want: Chat['cart'][number]) => want.is(dishes.get(line.dish_id)) && line.quantity === want.quantity;
  if (cart.items.length !== c.cart.length || !c.cart.every((want) => cart.items.some((line) => fits(line, want))))
    wrong.push(`cart is ${cart.items.map((i) => `${i.quantity} x ${dishes.get(i.dish_id).name}`).join(', ') || 'empty'}`);
  else if (c.also && !c.also(turns)) wrong.push('the last message was not answered');
  return wrong;
}

/** No understanding: looks up the newest message word for word, adds the first dish found, and repeats the search's note when nothing is. */
const script: Llm = async (messages) => {
  const call = (name: string, args: object) => ({ content: '', tool_calls: [{ id: `s${messages.length}`, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } }] });
  const m = messages.at(-1)!;
  if (m.role === 'user') return call('search_restaurants', { query: m.content });
  const dish = m.role === 'tool' && m.content.includes('restaurants match') && /\bD\d{4}\b/.exec(m.content)?.[0];
  if (dish) return call('add_to_cart', { dish_id: dish });
  return { content: m.role === 'tool' && m.content.startsWith('Nothing found') ? m.content : 'Here you go.' };
};

if (import.meta.main) {
  const held = process.argv.includes('--new'), list = held ? (await import('./chats-new.ts')).CHATS_NEW : CHATS, out = new URL(held ? 'chats-new.json' : 'chats.json', import.meta.url);
  const scripted = process.argv.includes('--script'), model = createLlm(), models = new Set<string>();
  const real: Llm = async (messages, tools, onText, options) => {
    for (let tries = 0; ; tries++) try {
      const r = await model(messages, tools, onText, { ...options, noWait: true });
      models.add(r.model!);
      return r;
    } catch (e) { // the free quota refills by the minute
      if (!(e instanceof AppError) || tries >= 8) throw e;
      await sleep(15_000);
    }
  };
  const { base, reset } = await serve(scripted ? script : real);
  console.warn = () => {}; // moving to the next model is normal here
  const rows: any[] = process.argv.includes('--continue') ? JSON.parse(readFileSync(out, 'utf8')).rows : [];
  for (const c of list.filter((c) => !rows.some((r) => r.id === c.id))) {
    await reset();
    models.clear();
    const api = async (path: string, token = '', body?: object) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    const { token } = await (await api('/api/eval/token', '', c.profile)).json() as any;
    const turns: Turn[] = [];
    let error: string | undefined;
    for (const message of c.say) {
      const events = (await (await api('/api/chat', token, { message })).text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
      const find = (type: string) => events.findLast((e) => e.type === type);
      if (find('error')) { error = find('error').message; break; }
      turns.push({ reply: find('message').text, cart: find('cart').cart, orders: ((await (await api('/api/orders', token)).json()) as any).orders.length });
    }
    if (error) { console.log(`Stopped at "${c.id}": ${error}`); break; }
    const wrong = judge(c, turns);
    rows.push({ id: c.id, city: c.profile.city, say: c.say, passed: !wrong.length, wrong, models: [...models], replies: turns.map((t) => t.reply), cart: turns.at(-1)!.cart.items.map((i) => `${i.quantity} x ${dishes.get(i.dish_id).name}`) });
    if (!scripted) writeFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), rows }, null, 1)}\n`);
    console.log(`${wrong.length ? 'FAIL' : 'pass'} ${c.id}${wrong.length ? `  <- ${wrong.join('; ')}` : ''}`);
  }
  console.log(`\n${rows.filter((r) => r.passed).length} of ${rows.length} passed (${list.length} conversations).`);
  process.exit(0);
}
