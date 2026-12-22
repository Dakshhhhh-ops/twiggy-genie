// How search reads natural words. Expected dishes are worked out from the data files, never from the server's own answer.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { createApp } from '../src/app.ts';
import { createCommerce, FILLER, type Restaurant } from '../src/commerce.ts';
import { openDb } from '../src/db.ts';
import type { Dish } from '../src/rules.ts';

const read = (file: string) => JSON.parse(readFileSync(new URL(`../data/${file}.json`, import.meta.url), 'utf8'));
const places: Restaurant[] = read('restaurants'), dishes: Dish[] = read('dishes');
const shop = new Map(places.map((r) => [r.id, r]));

const db = await openDb();
const http = (await createApp(db, async () => ({ content: '' }))).listen(0);
await new Promise((r) => http.once('listening', r));
after(() => http.close());
const base = `http://localhost:${(http.address() as AddressInfo).port}`;
const post = async (path: string, body: object, token?: string) => (await fetch(base + path, {
  method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token && { authorization: `Bearer ${token}` }) },
})).json() as Promise<any>;

/** One client for one profile. Everything goes through POST /mcp, as in the contest's own tests. */
async function client(profile: object = {}) {
  const { token } = await post('/api/eval/token', { diet: 'nonveg', allergens: [], city: 'Mumbai', ...profile });
  const rpc = async (method: string, params: object = {}) => (await post('/mcp', { jsonrpc: '2.0', id: 1, method, params }, token)).result;
  const call = async (name: string, args: object) => {
    const r = await rpc('tools/call', { name, arguments: args });
    return r.isError ? { error: r.content[0].text } : r.structuredContent;
  };
  return { rpc, call, search: (query: string, more: object = {}) => call('search_restaurants', { query, limit: 20, ...more }) };
}
/** Open restaurants in the city that sell a dish the test asks for, from the data files. */
const sellers = (city: string, wanted: (d: Dish) => boolean) =>
  [...new Set(dishes.filter((d) => shop.get(d.restaurant_id)!.city === city && shop.get(d.restaurant_id)!.is_open && wanted(d)).map((d) => d.restaurant_id))].sort();
const ids = (r: any) => r.restaurants.map((x: any) => x.restaurant_id).sort();
const listed = (r: any): Dish[] => r.restaurants.flatMap((x: any) => x.dishes);
const named = (...words: string[]) => (d: Dish) => words.every((w) => d.name.toLowerCase().includes(w));
/** The search finds exactly the restaurants the data says it should, and lists only such dishes. */
function finds(r: any, city: string, wanted: (d: Dish) => boolean, why: string) {
  const want = sellers(city, wanted);
  assert.ok(want.length, `${why}: the data has none, so this proves nothing`);
  assert.deepEqual(ids(r), want.slice(0, 20), why);
  for (const { dish_id } of listed(r) as any[]) assert.ok(wanted(dishes.find((d) => d.id === dish_id)!), `${why}: ${dish_id}`);
}

test('a number in a search is how many to order, and plurals are the same dish', async () => {
  const { search } = await client();
  for (const q of ['10 paneer biryani', '10 paneer biryanis', 'Paneer Biryanis 10']) finds(await search(q), 'Mumbai', named('paneer', 'biryani'), q);
  const { search: chennai } = await client({ city: 'Chennai' });
  finds(await chennai('2 prawn curries'), 'Chennai', named('prawn curry'), 'curries');
});

test('a full restaurant name means that restaurant only', async () => {
  const { search } = await client({ city: 'Bengaluru' });
  const seven = places.find((r) => r.name === 'Dosa Junction 7')!;
  assert.ok(places.some((r) => r.name === 'Dosa Junction 97' && r.city === seven.city && r.is_open), 'the pair this test is about');
  assert.deepEqual(ids(await search('Dosa Junction 7')), [seven.id]);
  const sold = dishes.find((d) => d.restaurant_id === seven.id)!.name.replace(/ \(.*/, '');
  const two = await search(`2 ${sold} from Dosa Junction 7`);
  assert.deepEqual(ids(two), [seven.id]);
  assert.ok(listed(two).every(named(sold.toLowerCase())));
  assert.deepEqual(ids(await search('dosa junction')), places.filter((r) => r.city === 'Bengaluru' && r.is_open && r.name.startsWith('Dosa Junction')).map((r) => r.id).sort());
  const far = await (await client({ city: 'Pune' })).search('Dosa Junction 7');
  assert.deepEqual(far.restaurants, []);
  assert.match(far.note, /Dosa Junction 7 is in Bengaluru/);
});

test('"veg" and "non-veg" in a search choose the kind of dish', async () => {
  const { search } = await client();
  for (const q of ['non-veg biryani', 'non veg biryani', 'nonveg biryani', 'Non-Vegetarian biryani', 'biryani with meat'])
    finds(await search(q), 'Mumbai', (d) => named('biryani')(d) && d.veg_type === 'nonveg', q);
  for (const q of ['veg biryani', 'vegetarian biryani', 'pure veg biryani'])
    finds(await search(q), 'Mumbai', (d) => named('biryani')(d) && d.veg_type === 'veg', q);
  finds(await search('non-veg'), 'Mumbai', (d) => d.veg_type === 'nonveg', 'the word alone');
  finds(await search('veg biryani', { diet: 'nonveg' }), 'Mumbai', (d) => named('biryani')(d) && d.veg_type === 'veg', 'the stricter of the two');
  finds(await search('biryani, no non-veg'), 'Mumbai', (d) => named('biryani')(d) && d.veg_type === 'veg', 'a refusal of meat');

  const forVeg = await (await client({ diet: 'veg' })).search('non-veg biryani');
  assert.deepEqual(forVeg.restaurants, [], 'the profile still decides');
  assert.match(forVeg.note, /diet or allergens/);
  assert.ok(forVeg.alternatives.length && forVeg.alternatives.every((a: any) => dishes.find((d) => d.id === a.dish_id)!.veg_type === 'veg'));
});

test('a refused food is never in the result', async () => {
  const { search } = await client();
  const biryaniBut = (...no: string[]) => (d: Dish) => named('biryani')(d) && !no.some((w) => named(w)(d));
  for (const q of ['biryani without chicken', 'biryani, no chicken', 'biryani not chicken', 'chicken-free biryani', 'biryani bina chicken', 'chicken ke bina biryani'])
    finds(await search(q), 'Mumbai', biryaniBut('chicken'), q);
  finds(await search('biryani without chicken or mutton'), 'Mumbai', biryaniBut('chicken', 'mutton'), 'a list');
  finds(await search('no paneer'), 'Mumbai', (d) => !named('paneer')(d), 'nothing else asked');
  for (const q of ['biryani without egg', 'non-egg biryani', 'biryani, no eggs'])
    finds(await search(q), 'Mumbai', (d) => named('biryani')(d) && !d.allergens.includes('egg'), q);
  finds(await search('dosa not too spicy'), 'Mumbai', (d) => named('dosa')(d) && d.spice_level <= 2, 'mild');
});

test('a refusal that names and labels cannot answer finds nothing and says so', async () => {
  const { search } = await client({ city: 'Chennai' });
  for (const [q, word] of [['prawn curry without onion', 'onion'], ['curry, I am allergic to fish', 'fish'], ['fish allergy, curry', 'fish'], ['curry, fish se allergy hai', 'fish']]) {
    const r = await search(q);
    assert.deepEqual(r.restaurants, [], q);
    assert.match(r.note, new RegExp(`"${word}".*cannot be checked`), q);
  }
});

test('ordinary words around a dish do not hide it', async () => {
  for (const { name } of [...dishes, ...places]) for (const w of name.toLowerCase().split(/[^a-z0-9]+/)) assert.ok(!FILLER.has(w), `"${w}" is part of the name ${name}`);
  const { search } = await client();
  for (const q of ['please get me some good chicken biryani', 'chicken biryani for two', 'best chicken biryani in Mumbai', 'mujhe chicken biryani chahiye', 'I want to order 3 plates of chicken biryani'])
    finds(await search(q), 'Mumbai', named('chicken', 'biryani'), q);
  const cheap = listed(await search('cheapest biryani'));
  const least = Math.min(...dishes.filter((d) => sellers('Mumbai', (x) => x.id === d.id).length && named('biryani')(d)).map((d) => d.price));
  assert.equal(cheap[0].price, least);
  const soon = listed(await search('biryani in 40 minutes')) as (Dish & { eta_minutes: number })[];
  assert.ok(soon.length && soon.every((d) => d.eta_minutes <= 40));
});

test('an empty search gives the true reason', async () => {
  const { search, call } = await client();
  assert.ok(sellers('Mumbai', named('paneer')).length && sellers('Mumbai', named('chicken')).length, 'each is sold on its own');
  const either = await search('paneer or chicken');
  assert.deepEqual(either.restaurants, []);
  assert.match(either.note, /No dish has "paneer" and "chicken" together/);
  assert.match((await search('paneer pizza')).note, /has "pizza" in its name/);
  assert.ok(!places.some((r) => r.city === 'Mumbai' && r.cuisine === 'North Indian'));
  assert.equal((await call('search_restaurants', { cuisine: 'North Indian' })).note, 'There is no open North Indian restaurant in Mumbai.');
});

test('a cuisine is matched by whole words', async () => {
  const { call } = await client();
  const byCuisine = async (cuisine: string) => ids(await call('search_restaurants', { cuisine, limit: 20 }));
  const open = (f: (cuisine: string) => boolean) => places.filter((r) => r.city === 'Mumbai' && r.is_open && f(r.cuisine)).map((r) => r.id).sort();
  assert.deepEqual(await byCuisine('indian'), open((c) => c.endsWith('Indian')));
  assert.deepEqual(await byCuisine('Chinese food'), open((c) => c === 'Chinese'));
  assert.deepEqual(await byCuisine('in'), open(() => true), '"in" is not part of "Chinese"');
});

test('Hindi words are understood, or the search says they were not', async () => {
  const { search } = await client();
  finds(await search('मुझे शाकाहारी biryani चाहिए'), 'Mumbai', (d) => named('biryani')(d) && d.veg_type === 'veg', 'vegetarian');
  finds(await search('biryani, अंडा नहीं'), 'Mumbai', (d) => named('biryani')(d) && !d.allergens.includes('egg'), 'no egg');
  for (const q of ['पनीर', 'मुझे पनीर चाहिए', '१० पनीर', 'paneer डोसा']) {
    const r = await search(q);
    assert.deepEqual(r.restaurants, [], q);
    assert.match(r.note, /not understood.*English letters/, q);
  }
});

test('a very long search cannot hold up the server', async () => {
  const { search } = await createCommerce(db);
  const user = { id: '', email: null, address: '', city: 'Mumbai', lat: 19, lng: 72.8, diet: 'nonveg' as const, allergens: [], budget: null };
  const query = Array.from({ length: 200 }, (_, i) => `word${String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26))}`).join(' ');
  const start = performance.now();
  for (let i = 0; i < 10; i++) search(user, { query });
  assert.ok(performance.now() - start < 3000, 'ten searches of 200 words took 7 seconds when each word rebuilt the text of every dish');
  assert.equal(search(user, { query: 'biryani '.repeat(200) }).total_restaurants, sellers('Mumbai', named('biryani')).length);
});

test('dishes within the budget come first, and dearer ones are marked', async () => {
  const profile = { diet: 'nonveg', city: 'Mumbai', budget: 150 };
  const { search, call } = await client(profile);
  const all = await call('search_restaurants', { limit: 20 });
  const affordable = sellers('Mumbai', (d) => d.price <= 150);
  assert.ok(affordable.length && affordable.length < 20);
  assert.deepEqual(all.restaurants.slice(0, affordable.length).map((r: any) => r.restaurant_id).sort(), affordable, 'restaurants with a dish within the budget lead');
  for (const { dishes: list } of all.restaurants) {
    for (const d of list) assert.equal(d.over_budget, d.price > 150, d.name);
    assert.deepEqual(list.map((d: any) => d.over_budget), list.map((d: any) => d.over_budget).toSorted(), 'within budget first');
  }
  assert.ok(listed(await search('', { max_price: 400 })).some((d: any) => d.over_budget), 'a price filter is the user\'s own choice of range');
  assert.ok(listed(await (await client()).search('')).every((d) => !('over_budget' in d)), 'no budget, no mark');
});

test('search arguments accept what models send', async () => {
  const { rpc, call } = await client();
  const all = await call('search_restaurants', {});
  const empty = Object.fromEntries(['query', 'cuisine', 'diet', 'exclude_allergens', 'max_price', 'min_rating', 'max_eta_minutes', 'min_spice', 'max_spice', 'sort', 'limit'].map((k) => [k, null]));
  assert.deepEqual(await call('search_restaurants', empty), all, 'null is the same as left out');
  assert.equal(all.restaurants.length, 8, 'the limit the description names');
  assert.deepEqual(await call('search_restaurants', { exclude_allergens: ['none'] }), all);
  finds(await call('search_restaurants', { diet: 'Vegetarian', limit: 20 }), 'Mumbai', (d) => d.veg_type === 'veg', 'vegetarian');
  assert.deepEqual(await call('search_restaurants', { diet: 'non-veg' }), all);
  assert.match((await call('search_restaurants', { diet: 'keto' })).error, /diet/);

  const { tools } = await rpc('tools/list');
  const tool = tools.find((t: any) => t.name === 'search_restaurants');
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), Object.keys(empty).sort());
  assert.deepEqual(tool.inputSchema.required ?? [], [], 'every argument stays optional');
  assert.ok(Object.values<any>(tool.inputSchema.properties).every((p) => p.description), 'and is described');
  assert.match(tool.description, /city always comes from the user's profile/);
});

test('a menu in another city has no delivery time', async () => {
  const { call } = await client();
  const [here, away] = [places.find((r) => r.city === 'Mumbai')!, places.find((r) => r.city === 'Delhi')!];
  assert.ok((await call('get_menu', { restaurant_id: away.id })).dishes.every((d: any) => d.eta_minutes === null && d.blocked_reason));
  assert.ok((await call('get_menu', { restaurant_id: here.id })).dishes.every((d: any) => d.eta_minutes > 0 && d.eta_minutes < 180));
});

test('a list of refused foods is refused whole, and common spellings and words find the dish', async () => {
  const { call } = await client({ city: 'Hyderabad' });
  const search = (query: string) => call('search_restaurants', { query, limit: 20 });
  const never = async (query: string, ...foods: string[]) => {
    const found = listed(await search(query));
    assert.ok(found.length, query);
    for (const d of found) assert.ok(!foods.some((f) => d.name.toLowerCase().includes(f)), `${query}: ${d.name}`);
  };
  await never('no chicken, fish or egg', 'chicken', 'fish', 'egg');
  await never('no chicken & mutton', 'chicken', 'mutton');
  await never('anything but chicken', 'chicken');
  await never('chicken wala nahi', 'chicken');
  await never('biryani with no chicken, egg or mutton', 'chicken', 'egg', 'mutton');
  const biryani = sellers('Hyderabad', named('biryani')).length;
  for (const q of ['biriyani', 'best rated biryani', 'biryani 300 rs', "can't wait for biryani", '2x biryani', 'no paneer, biryani please']) assert.equal((await search(q)).total_restaurants, biryani, q);
  for (const d of listed(await search('300 ke andar biryani'))) assert.ok(d.price <= 300 && d.name.includes('Biryani'), d.name);
  for (const d of listed(await search('jhinga curry'))) assert.match(d.name, /^Prawn Curry/);
  assert.ok(listed(await search('veg or egg biryani')).length);
  const none = await search('Spice House 7');
  assert.deepEqual([none.total_restaurants, /no restaurant called "spice house 7"/.test(none.note)], [0, true], 'not quietly another Spice House');
  const sweet = await (await client({ city: 'Bengaluru' })).call('search_restaurants', { query: 'something sweet' });
  assert.ok(sweet.restaurants.length && sweet.restaurants.every((r: any) => r.cuisine === 'Desserts'));
});
