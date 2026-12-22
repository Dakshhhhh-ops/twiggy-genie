// Tests for the server's edges: what a profile may contain, and what one caller may cost everyone else.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';

const db = await openDb();
const http = (await createApp(db, async () => ({ content: 'Hello.' }))).listen(0);
await new Promise((r) => http.once('listening', r));
after(() => http.close());
const base = `http://localhost:${(http.address() as AddressInfo).port}`;

async function call(method: string, path: string, { token, body }: { token?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) } });
  const text = await res.text();
  return { status: res.status, headers: res.headers, ...(text.startsWith('{') ? JSON.parse(text) : { text }) } as any;
}
const PROFILE = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 };
const token = (p: object = {}) => call('POST', '/api/eval/token', { body: { ...PROFILE, ...p } });
const me = async (p: object) => call('GET', '/api/me', { token: (await token(p)).token });

test('a vegan profile is kept as vegetarian with no dairy, and a misspelt key cannot drop an allergy', async () => {
  const vegan = await me({ diet: 'Vegan', allergens: ['peanut'] });
  assert.deepEqual([vegan.diet, vegan.allergens], ['veg', ['dairy', 'peanut']]);
  assert.deepEqual((await me({ diet: 'vegan', allergens: undefined })).allergens, ['dairy']);
  assert.equal((await token({ diet: 'vegan', allergens: 'peanut' })).status, 400, 'a bad list is still an error');
  const { allergens, ...rest } = PROFILE;
  assert.deepEqual((await me({ ...rest, allergens: undefined, allergies: ['peanut'] })).allergens, ['peanut']);
});

test('other names for the seven allergens are understood, and an unlabelled one is refused by name', async () => {
  for (const [said, want] of [['walnut', 'tree_nut'], ['pistachios', 'tree_nut'], ['treenut', 'tree_nut'], ['soybean', 'soy'], ['shell fish', 'shellfish'], ['crustaceans', 'shellfish'],
    ['Paneer', 'dairy'], ['ghee', 'dairy'], ['curd', 'dairy']])
    assert.deepEqual((await me({ allergens: [said] })).allergens, [want], said);
  for (const said of ['sesame', 'fish', 'mustard']) {
    const no = await token({ allergens: [said] });
    assert.deepEqual([no.status, no.error], [400, 'unknown_allergen'], said);
    assert.match(no.message, new RegExp(said));
  }
});

test('a budget is a number or nothing, and coordinates must be in the city', async () => {
  for (const [sent, want] of [[500, 500], ['500', 500], [499.5, 499], [0, null], ['', null], [null, null], [undefined, null]] as const)
    assert.equal((await me({ budget: sent })).budget, want, String(sent));
  for (const bad of [true, [500], '₹500', 'abc', -5, 2_000_000]) assert.equal((await token({ budget: bad })).status, 400, String(bad));
  assert.equal((await token({ lat: 12.97, lng: 77.59 })).status, 200);
  assert.equal((await token({ lat: 12.97 })).status, 400, 'half a position');
  assert.match((await token({ lat: 51.5, lng: -0.1 })).message, /not in Bengaluru/);
  assert.equal((await token({ city: 'constructor' })).status, 400);
});

test('an email far too long is refused, and every reply says how it may be used by a browser', async () => {
  const long = `${'a'.repeat(9000)}@example.com`;
  assert.equal((await call('POST', '/api/login', { body: { email: long, password: 'password1' } })).status, 400);
  assert.equal((await call('POST', '/api/signup', { body: { ...PROFILE, email: long, password: 'password1' } })).status, 400);
  const page = await call('GET', '/api/health');
  assert.deepEqual([page.headers.get('x-content-type-options'), page.headers.get('x-frame-options')], ['nosniff', 'DENY']);
});

const batch = (t: string, n: number) => fetch(`${base}/mcp`, { method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${t}` },
  body: JSON.stringify(Array.from({ length: n }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/list' }))) });

test('every call in a batch counts towards the limit, and the refusal says when to come back', async () => {
  const { token: t } = await token();
  for (let i = 0; i < 3; i++) assert.equal((await batch(t, 100)).status, 200);
  const over = await batch(t, 1);
  assert.equal(over.status, 429);
  const wait = Number(over.headers.get('retry-after'));
  assert.ok(wait > 0 && wait <= 60, `Retry-After ${wait}`);
  assert.match((await over.json() as any).message, /about 1 minute\./);
});

test('the page API refuses a search long enough to stall the server, and reads an empty number as no limit', async () => {
  const { token: t } = await token({ allergens: [] });
  assert.equal((await call('GET', `/api/restaurants?query=${'zq+'.repeat(60)}`, { token: t })).status, 400);
  const all = await call('GET', '/api/restaurants', { token: t });
  assert.equal((await call('GET', '/api/restaurants?max_price=', { token: t })).total_restaurants, all.total_restaurants);
  const prices: number[] = (await call('GET', '/api/restaurants?sort=price', { token: t })).restaurants.map((r: any) => r.dishes[0].price);
  assert.equal(prices[0], Math.min(...prices), 'cheapest first');
});

test('an unknown API path answers in JSON, health reads the database, and logging out ends the token', async () => {
  const lost = await call('GET', '/api/nope');
  assert.deepEqual([lost.status, lost.error], [404, 'not_found']);
  assert.equal((await call('GET', '/api/health')).ok, true);
  const { token: web } = await call('POST', '/api/signup', { body: { ...PROFILE, email: 'out@example.com', password: 'password1' } });
  assert.equal((await call('DELETE', '/api/session', { token: web })).status, 204);
  assert.equal((await call('GET', '/api/me', { token: web })).status, 401);
  assert.equal((await call('DELETE', '/api/session', { token: (await token()).token })).status, 403, 'a test token is not a login');
});

test('a wrong field is named in plain words, and half an emoji is refused before it reaches the database', async () => {
  assert.match((await token({ budget: 2_000_000 })).message, /^budget: /);
  const { token: t } = await token();
  const res = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: '{"message":"hello \\ud800"}' });
  assert.equal(res.status, 400);
});

test('a used confirmation id says the order may exist, and a limit said in chat holds for the cart buttons too', async () => {
  const data = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}.json`, import.meta.url), 'utf8'));
  const places = new Map<string, any>(data('restaurants').map((r: any) => [r.id, r]));
  const here = (d: any) => d.veg_type === 'veg' && places.get(d.restaurant_id).is_open && places.get(d.restaurant_id).city === 'Bengaluru';
  const peanut = data('dishes').find((d: any) => here(d) && d.allergens.includes('peanut')), plain = data('dishes').find((d: any) => here(d) && !d.allergens.length);
  const { token: t } = await token({ allergens: [], budget: null });

  await call('POST', '/api/cart/items', { token: t, body: { dish_id: plain.id } });
  const preview = await call('POST', '/api/orders/preview', { token: t });
  assert.equal((await call('POST', '/api/orders', { token: t, body: { confirmation_id: preview.confirmation_id } })).status, 'PLACED');
  const again = await call('POST', '/api/orders', { token: t, body: { confirmation_id: preview.confirmation_id.toUpperCase() } });
  assert.deepEqual([again.status, again.error], [409, 'invalid_confirmation']);
  assert.match(again.message, /already used.*track_order/);

  assert.equal((await call('POST', '/api/cart/items', { token: t, body: { dish_id: peanut.id } })).total, peanut.price, 'allowed before the chat');
  await call('DELETE', '/api/cart/items', { token: t });
  await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: JSON.stringify({ message: 'I am allergic to peanuts' }) }).then((r) => r.text());
  const blocked = await call('POST', '/api/cart/items', { token: t, body: { dish_id: peanut.id, replace_cart: true } });
  assert.deepEqual([blocked.status, blocked.error], [422, 'blocked_by_profile']);
});
