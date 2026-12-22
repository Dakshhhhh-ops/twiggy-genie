// Tests for the server's edges: what a profile may contain, and what one caller may cost everyone else.
import assert from 'node:assert/strict';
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
