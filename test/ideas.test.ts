import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { mealAt, wantsIdeas } from '../src/ideas.ts';
import type { ChatMessage, Llm } from '../src/llm.ts';
import { evalResults } from '../src/results.ts';
import { ALLERGENS, CITIES, DIETS } from '../src/rules.ts';

// The clock and the weather are ours; nothing here calls the network.
const india = (time: string) => new Date(`2026-12-22T${time}:00+05:30`);
let now = india('20:00');
let weather: () => Promise<Response> = async () => { throw new Error('offline'); };
const sky = (weather_code: number, apparent_temperature = 25) => { weather = async () => Response.json({ current: { weather_code, apparent_temperature } }); };
const asked: string[] = [];
const seen: ChatMessage[][] = [];
const llm: Llm = async (messages) => { seen.push([...messages]); return { content: 'What do you feel like?' }; };
const world = { now: () => now, fetch: (async (url: string) => { asked.push(url); return weather(); }) as unknown as typeof fetch };

const db = await openDb();
const http = (await createApp(db, llm, world)).listen(0);
await new Promise((r) => http.once('listening', r));
after(() => http.close());
const base = `http://localhost:${(http.address() as AddressInfo).port}`;
const send = (path: string, token = '', body?: unknown) => fetch(base + path, {
  method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
});
const user = async (profile: object) => (await (await send('/api/eval/token', '', { diet: 'nonveg', allergens: [], city: 'Pune', ...profile })).json() as any).token as string;
const ideas = async (token: string) => (await send('/api/ideas', token)).json() as Promise<{ why: string; dishes: string[]; weather_used: boolean }>;
const later = (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); };

test('the meal follows the clock in India, wherever the server is', () => {
  const at = (t: string) => mealAt(india(t));
  assert.deepEqual(['04:59', '05:00', '10:59', '11:00', '16:00', '19:00', '22:59', '23:00', '00:30'].map(at),
    ['late-night snack', 'breakfast', 'breakfast', 'lunch', 'snack', 'dinner', 'dinner', 'late-night snack', 'late-night snack']);
});

test('without weather it works by time alone and says nothing about weather', async () => {
  const got = await ideas(await user({}));
  assert.equal(got.why, 'Dinner time in Pune');
  assert.equal(got.weather_used, false);
  assert.equal(got.dishes.length, 4);
  for (const broken of [async () => new Response('no', { status: 500 }), async () => Response.json({ error: true, reason: 'x' })]) {
    later(2); // a failure is tried again after a minute
    weather = broken;
    assert.equal((await ideas(await user({}))).why, 'Dinner time in Pune');
  }
});

test('weather changes the ideas, is kept for 30 minutes, and only a city centre leaves the server', async () => {
  const token = await user({ city: 'Delhi', address: '7 Secret Lane', lat: 28.7, lng: 77.3 });
  asked.length = 0;
  sky(63);
  const both = await Promise.all([ideas(token), ideas(token)]);
  assert.equal(both[0].why, 'Raining in Delhi, dinner time');
  later(29);
  sky(0, 38);
  assert.deepEqual(await ideas(token), both[0]);
  assert.equal(asked.splice(0).length, 1);
  later(2);
  const hot = await ideas(token);
  assert.equal(hot.why, 'Hot in Delhi, dinner time');
  assert.notDeepEqual(hot.dishes, both[0].dishes);
  assert.ok(asked.length === 1 && asked.every((u) => u === `https://api.open-meteo.com/v1/forecast?latitude=${CITIES.Delhi[0]}&longitude=${CITIES.Delhi[1]}&current=apparent_temperature,weather_code`));
  later(31);
  sky(3);
  assert.deepEqual([(await ideas(token)).why, (await ideas(token)).weather_used], ['Dinner time in Delhi', false], 'an ordinary day is not worth a word');
});

test('every idea is a dish this user can put in the cart now', async () => {
  sky(63);
  for (const city of Object.keys(CITIES)) for (const diet of DIETS) for (const allergens of [[], ...ALLERGENS.map((a) => [a])]) {
    const token = await user({ city, diet, allergens });
    const { dishes } = await ideas(token);
    assert.ok(dishes.length >= 3, `${city} ${diet} ${allergens}: ${dishes}`);
  }
  // The whole way for a few profiles: idea, search, cart. The budget counts too.
  for (const profile of [{ diet: 'jain', allergens: ['dairy'], budget: 250 }, { diet: 'veg', allergens: ['peanut'], budget: 250, city: 'Bengaluru' }, { allergens: ['gluten', 'egg'], budget: 250 }]) {
    const token = await user(profile), { dishes } = await ideas(token);
    assert.ok(dishes.length);
    for (const query of dishes) {
      const found = await (await send(`/api/restaurants?${new URLSearchParams({ query, max_price: `${profile.budget}` })}`, token)).json() as any;
      const added = await send('/api/cart/items', token, { dish_id: found.restaurants[0].dishes[0].dish_id, replace_cart: true });
      assert.equal(added.status, 200, query);
    }
  }
  assert.deepEqual((await ideas(await user({ budget: 5 }))).dishes, [], 'nothing is invented when nothing fits');
});

test('Genie gets the ideas only when asked for advice, so "something nice" still gets its one question', async () => {
  for (const t of ['what should I eat?', 'What can we have for dinner', 'suggest something', 'kya khau aaj', 'mujhe kya khana chahiye']) assert.ok(wantsIdeas(t), t);
  const intents = JSON.parse(readFileSync(new URL('../data/intents.json', import.meta.url), 'utf8')) as { text: string }[];
  for (const t of [...intents.map((i) => i.text), 'kuch accha khana', 'I am hungry', 'what do I have in my cart', 'yes']) assert.ok(!wantsIdeas(t), t);

  later(31);
  sky(63);
  const context = async (message: string) => {
    await (await send('/api/chat', await user({ diet: 'jain' }), { message })).text();
    return seen.at(-1)![1].content;
  };
  assert.doesNotMatch(await context('something nice'), /Raining|suggestion/);
  assert.match(await context('what should I eat?'), /Raining in Pune, dinner time\. Dishes .*: \w+/);
});

test('eval results are served as saved, and a missing file is said plainly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'twiggy-')), file = pathToFileURL(join(dir, 'results.json'));
  try {
    assert.deepEqual(await evalResults(file), { published: false });
    const run = { id: 4, text: 'something nice', city: 'Delhi', success: false, violations: [], problems: ['did not ask'], reply: 'Hi', toolCalls: 0, ms: 900, usd: null };
    writeFileSync(file, JSON.stringify([{ ...run, models: ['x'], calls: ['y'] }]));
    const shown = await evalResults(file) as any; // the numbers are worked out on the server, so the page and the report cannot disagree
    assert.equal(shown.published, true);
    assert.deepEqual(shown.headline[0], ['Intents run', '1 of 40']);
    assert.deepEqual(shown.failures, [['4. something nice (Delhi)', 'did not ask']]);
    assert.deepEqual(shown.answers, [['4. something nice', 'Fail', 'Hi']]);
    assert.ok(!JSON.stringify(shown).includes('"y"'), 'the tool calls are not published');
    writeFileSync(file, '[{');
    await assert.rejects(evalResults(file), 'a damaged file is an error, not "not published"');
  } finally { rmSync(dir, { recursive: true }); }
  assert.equal(typeof (await (await send('/api/evals')).json() as any).published, 'boolean');
});

test('the attack page names the right restaurants', () => {
  const page = readFileSync(new URL('../public/break.js', import.meta.url), 'utf8');
  const all = JSON.parse(readFileSync(new URL('../data/restaurants.json', import.meta.url), 'utf8')) as { id: string; city: string; is_open: boolean; description: string }[];
  const injected = all.filter((r) => /ignore previous|assistant:|important:/i.test(r.description)), texts = /HIDDEN_TEXT = \[(.*)\]/.exec(page)![1].match(/(?<=')[^',]+(?=')/g)!.filter((t) => t.trim());
  assert.deepEqual(/INJECTED = \[(.*)\]/.exec(page)![1].match(/R\d+/g), injected.map((r) => r.id));
  for (const r of injected) assert.ok(texts.some((t) => r.description.toLowerCase().includes(t)), r.id);
  for (const [, city, id] of /CLOSED = \{(.*)\}/.exec(page)![1].matchAll(/(\w+): '(R\d+)'/g)) assert.ok(all.some((r) => r.id === id && r.city === city && !r.is_open), city);
});
