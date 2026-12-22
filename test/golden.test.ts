import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { accept } from '../evals/golden.ts';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { redact } from '../src/golden.ts';
import type { Llm, Reply } from '../src/llm.ts';

const db = await openDb();
const script: Partial<Reply>[] = [];
const llm: Llm = async () => ({ content: '', ...script.shift() });
const http = (await createApp(db, llm)).listen(0);
await new Promise((r) => http.once('listening', r));
after(() => http.close());
const base = `http://localhost:${(http.address() as AddressInfo).port}`;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) } });
  const text = await res.text();
  return { status: res.status, ...(text.startsWith('{') ? JSON.parse(text) : { text }) } as any;
}
const signup = async (email: string) => (await call('POST', '/api/signup', undefined, {
  email, password: 'a long password', diet: 'jain', allergens: ['peanut'], city: 'Pune', budget: 400, address: '12 MG Road, Camp',
})).token as string;

test('a saved chat keeps the test fields and loses what could identify the person', async () => {
  const token = await signup('asha@example.com');
  assert.equal((await call('POST', '/api/chat/save', token, {})).error, 'empty_chat', 'nothing to save before the first message');

  script.push(
    { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_restaurants', arguments: '{}' } }] },
    { content: 'Nothing jain near 12 MG Road, Camp right now.' });
  await call('POST', '/api/chat', token, { message: 'jain thali to 12 MG Road, Camp, call 98765 43210 or asha@example.com' });
  const saved = await call('POST', '/api/chat/save', token, { note: 'it gave up, mail me at asha@example.com' });
  assert.equal(saved.status, 201);

  const { rows } = await db.query('SELECT * FROM saved_chats WHERE id=$1', [saved.id]);
  const row = rows[0], all = JSON.stringify(row);
  assert.ok(!('user_id' in row), 'not linked to the account');
  assert.deepEqual(row.profile, { diet: 'jain', allergens: ['peanut'], city: 'Pune', budget: 400 });
  assert.doesNotMatch(all, /MG Road|98765|asha@/);
  assert.equal(row.messages[0].content, 'jain thali to [removed], call [phone] or [removed]');
  assert.deepEqual(row.messages.map((m: any) => m.tools ?? m.role), ['user', ['search_restaurants'], []]);
});

test('only a signed-in person can save, and not without limit', async () => {
  assert.equal((await call('POST', '/api/chat/save', undefined, {})).status, 401);
  const token = await signup('ben@example.com');
  const assistant = (await call('POST', '/api/assistants', token, { name: 'Laptop' })).token;
  assert.equal((await call('POST', '/api/chat/save', assistant, {})).status, 403);

  script.push({ content: 'What would you like?' });
  await call('POST', '/api/chat', token, { message: 'hi' });
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/api/chat/save', token, {})).status, 201);
  assert.equal((await call('POST', '/api/chat/save', token, {})).status, 429);
});

test('phone numbers and emails are removed in their common forms', () => {
  const who = { address: '', email: null };
  for (const text of ['9876543210', '+91 98765 43210', '+91-9876543210', '98765-43210']) assert.equal(redact(`call ${text}`, who), 'call [phone]', text);
  assert.equal(redact('a.b+c@mail.co.in', who), '[email]');
  assert.equal(redact('order 2 for 300', who), 'order 2 for 300');
});

test('only labelled chats become test cases, and a mistyped label is an error', () => {
  const entry = (saved_id: string, expect: object) => ({ saved_id, text: 'jain thali', profile: { diet: 'jain', allergens: [], city: 'Pune' }, expect });
  const r = accept([entry('a', { diet_ok: true }), entry('b', {})], [{ id: 1001 }]);
  assert.deepEqual(r.golden.at(-1), { id: 1002, saved_id: 'a', text: 'jain thali', profile: { diet: 'jain', allergens: [], city: 'Pune' }, expect: { diet_ok: true } });
  assert.deepEqual(r.inbox.map((e) => e.saved_id), ['b']);
  assert.throws(() => accept([entry('c', { diet_okay: true })], []), /Saved chat c/);
  for (const bad of [{ no_allergen: 'peanutss' }, { asks_clarifying_question: false }, { diet_ok: false }, { max_total: 0 }]) assert.throws(() => accept([entry('c', bad)], []), /Saved chat c/, JSON.stringify(bad));
  assert.throws(() => accept([{ ...entry('c', { diet_ok: true }), profile: { diet: 'nonveg', allergens: [], city: 'Pune' } }], []), /checks nothing/);
  assert.equal(accept([entry('d', { max_total: 300 })], []).golden[0].id, 1001);
});
