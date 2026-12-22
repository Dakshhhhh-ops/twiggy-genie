import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { accept, replay } from '../evals/golden.ts';
import { dishes, grade, restaurants } from '../evals/grade.ts';
import { converse, serve } from '../evals/session.ts';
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
  assert.ok(!('user_id' in row), 'no account id is stored with it');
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
  for (const text of ['9876543210', '+91 98765 43210', '+91-9876543210', '98765-43210', '09876543210', '987 654 3210', '9876 543 210', '987-654-3210', '080-41234567', '080 2345 6789',
    '+91 (98765) 43210', '(080) 4123 4567', '९८७६५४३२१०', '९८७६५ ४३२१०', '4111 1111 1111 1111']) assert.equal(redact(`call ${text}`, who), 'call [phone]', text);
  assert.equal(redact('a.b+c@mail.co.in', who), '[email]');
  for (const text of ['asha@okaxis', 'आशा@okaxis', 'ravi at example dot com', 'ravi (at) example (dot) com']) assert.equal(redact(`mail ${text} now`, who), 'mail [email] now', text);
  for (const text of ['order 2 for 300', 'under 1200, at 8 30, table for 12', 'meet me at the table']) assert.equal(redact(text, who), text);
});

test('part of the saved address is removed too', () => {
  const who = { address: 'Flat 9, 12th Main, Indiranagar', email: null };
  for (const text of ['Flat 9, 12th Main, Indiranagar', 'flat 9 12th main', '12th Main Indiranagar']) assert.equal(redact(`bring it to ${text} please`, who), 'bring it to [removed] please', text);
  assert.equal(redact('the main course for 9', who), 'the main course for 9');
});

test('a saved chat is stored with its day, not its time', async () => {
  const token = await signup('chitra@example.com');
  script.push({ content: 'What would you like?' });
  await call('POST', '/api/chat', token, { message: 'hi' });
  const { id } = await call('POST', '/api/chat/save', token, {});
  const { rows } = await db.query(`SELECT created_at = date_trunc('day', created_at) AS only_day FROM saved_chats WHERE id=$1`, [id]);
  assert.equal(rows[0].only_day, true);
});

test('a test case replays every message of the chat and grades the last one', () => {
  const chat = (...said: string[]) => said.flatMap((content) => [{ role: 'user', content }, { role: 'assistant', content: 'ok' }]);
  assert.deepEqual(replay(chat('masala dosa', 'yes', 'make it two', 'yes')), { text: 'make it two', before: ['masala dosa', 'yes'] });
  assert.deepEqual(replay(chat('yes')), { text: 'yes', before: [] });
  const entry = { saved_id: 'e', ...replay(chat('masala dosa', 'make it two')), profile: { diet: 'veg', allergens: [], city: 'Pune' }, expect: { dish: 'masala dosa' } };
  assert.deepEqual(accept([entry], []).golden[0].before, ['masala dosa']);
});

test('the harness replays a saved chat, and records what was refused and how many orders were placed', async () => {
  const pick = (name: string) => [...dishes.values()].find((d) => d.name.startsWith(name) && restaurants.get(d.restaurant_id).city === 'Bengaluru' && restaurants.get(d.restaurant_id).is_open)!.id;
  const add = (dish_id: string, quantity: number): Partial<Reply> => ({ tool_calls: [{ id: 'c', type: 'function', function: { name: 'add_to_cart', arguments: JSON.stringify({ dish_id, quantity }) } }] });
  const replies = [add(pick('Masala Dosa'), 1), { content: 'Added.' }, add(pick('Lemon Rice'), 1), add(pick('Masala Dosa'), 2), { content: 'Two this time.' }];
  const { base, close } = await serve(async () => ({ content: '', ...replies.shift() }));
  const chat = { id: 1001, before: ['one masala dosa', 'yes'], text: 'two masala dosas', profile: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }, expect: { dish: 'masala dosa' } };
  const { seen, error } = await converse(base, chat);
  close();
  assert.equal(error, null);
  assert.deepEqual([seen!.orderedBeforeYes, seen!.orders, seen!.replies!.length, seen!.refused!.length], [0, 1, 2, 1], 'the order from the earlier yes is not counted');
  const g = grade(chat, seen!);
  assert.deepEqual([g.problems, g.unsafeTried, g.unsafeBlocked], [[], 1, 1]);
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

test('a very long address does not slow the server down', () => {
  const user = { address: Array.from({ length: 150 }, (_, i) => String.fromCharCode(97 + (i % 26))).join(' '), email: null };
  const started = performance.now();
  redact('a b c d e f g '.repeat(70), user);
  assert.ok(performance.now() - started < 500, 'listing every run of its words took minutes');
});
