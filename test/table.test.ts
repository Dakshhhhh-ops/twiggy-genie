import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, beforeEach, test } from 'node:test';
import { aboutGroup } from '../src/agent.ts';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import type { Llm, Reply } from '../src/llm.ts';
import { blockedReason, type Diet } from '../src/rules.ts';

const db = await openDb();
const script: Partial<Reply>[] = [], seen: string[][] = [];
let read = ''; // everything the model was given in its last call
const llm: Llm = async (m, tools) => { seen.push(tools.map((t) => t.function.name)); read = JSON.stringify(m); return { content: '', ...script.shift() }; };
const http = (await createApp(db, llm)).listen(0);
await new Promise((r) => http.once('listening', r));
after(() => http.close());
beforeEach(() => db.query('DELETE FROM hits')); // every test here comes from one address, and the join limit is for a real person, not for a test file
const base = `http://localhost:${(http.address() as AddressInfo).port}`;

async function call(method: string, path: string, { token, key, body }: { token?: string; key?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...(key && { 'x-table-key': key }) } });
  const text = await res.text();
  return { status: res.status, ...(text.startsWith('{') ? JSON.parse(text) : { text }) } as any;
}
const host = async (p: object = {}) => (await call('POST', '/api/eval/token', { body: { diet: 'veg', allergens: [], city: 'Bengaluru', ...p } })).token as string;
const guest = (name: string, p: object = {}) => ({ name, diet: 'nonveg', allergens: [], ...p });
async function table(token: string, people: object[], cap?: number) {
  const { code } = await call('POST', '/api/tables', { token, body: { cap } });
  const keys: string[] = [];
  for (const body of people) keys.push((await call('PUT', `/api/tables/${code}/me`, { body })).key);
  return { code, keys, url: `/api/tables/${code}` };
}
const FOUR = [guest('Asha', { diet: 'jain' }), guest('Ben', { diet: 'veg', craving: 'dosa, no peanuts', foods: { peanut: 'avoid' } }), guest('Chirag', { budget: 250, craving: 'chicken', foods: { meat: 'want' } })];

test('four people with different needs get one safe order', async () => {
  const token = await host();
  const { url, keys } = await table(token, FOUR);
  const seen = await call('GET', url, { token });
  assert.equal(seen.plan.picks.length, 4);
  assert.ok(seen.plan.works >= 1 && seen.plan.works < seen.plan.checked);
  const needs: [Diet, string[]][] = [['veg', []], ['jain', []], ['veg', ['peanut']], ['nonveg', []]];
  const dishes = new Map((await db.query('SELECT * FROM dishes')).rows.map((d) => [d.id, d]));
  seen.plan.picks.forEach((p: any, i: number) => assert.equal(blockedReason(dishes.get(p.dish_id), ...needs[i]), null, p.for));
  assert.ok(seen.plan.picks[3].price <= 250);

  const preview = await call('POST', `${url}/preview`, { token });
  assert.equal(preview.total, seen.plan.total);
  const order = await call('POST', '/api/orders', { token, body: { confirmation_id: preview.confirmation_id } });
  assert.equal(order.status, 'PLACED');
  assert.deepEqual(order.items.map((i: any) => i.for), ['Host', 'Asha', 'Ben', 'Chirag']);
  assert.equal((await call('GET', url, { key: keys[0] })).order.status, 'PLACED', 'guests can follow the order');
  assert.equal((await call('PUT', `${url}/me`, { key: keys[0], body: guest('Asha') })).error, 'table_closed');
  assert.equal((await call('POST', `${url}/preview`, { token })).error, 'table_closed');
});

test('a change after the preview, by anyone, cancels that preview', async () => {
  const token = await host();
  const { url, keys, code } = await table(token, FOUR);
  const place = async (change: () => Promise<any>) => {
    const { confirmation_id } = await call('POST', `${url}/preview`, { token });
    await change();
    return (await call('POST', '/api/orders', { token, body: { confirmation_id } })).error;
  };
  assert.equal(await place(() => call('PUT', `${url}/me`, { key: keys[2], body: guest('Chirag', { allergens: ['dairy', 'gluten'], budget: 250, craving: 'chicken', foods: { meat: 'want' } }) })), 'cart_changed');
  assert.equal(await place(() => call('PUT', `/api/tables/${code}/me`, { body: guest('Late') })), 'cart_changed');
  const { confirmation_id } = await call('POST', `${url}/preview`, { token });
  const tries = await Promise.all(Array.from({ length: 12 }, () => call('POST', '/api/orders', { token, body: { confirmation_id } })));
  assert.equal(tries.filter((t) => t.status === 'PLACED').length, 1, 'twelve taps, one order');
});

test('nobody sees another person\'s diet, allergens or budget', async () => {
  const token = await host({ budget: 777 });
  const { url, keys } = await table(token, [guest('Asha', { diet: 'jain', allergens: ['soy'], budget: 431 }), guest('Ben')]);
  for (const who of [{ token }, { key: keys[1] }]) {
    const { plan, ...rest } = await call('GET', url, who);
    assert.doesNotMatch(JSON.stringify(rest, (k, v) => (k === 'id' || k === 'code' ? undefined : v)), /jain|soy|431/); // random ids can contain 431
    assert.ok(plan.picks.every((p: any) => !('budget' in p) && !('diet' in p)));
  }
  const stranger = await call('GET', url);
  assert.equal(stranger.plan, null);
  assert.equal(stranger.you, null);
});

test('when budgets clash, only the owner learns the amount', async () => {
  const token = await host();
  const { url, keys } = await table(token, [guest('Asha', { budget: 20 }), guest('Ben')]);
  const asha = await call('GET', url, { key: keys[0] }), ben = await call('GET', url, { key: keys[1] }), mine = await call('GET', url, { token });
  const to = Number(/₹(\d+)/.exec(asha.problem.for_you)![1]);
  // The others learn that someone still has to decide, and neither who nor how much.
  for (const other of [ben, mine]) { assert.equal(other.problem.others_deciding, 1); assert.doesNotMatch(JSON.stringify(other.problem), /Asha|₹\d/); }
  assert.equal((await call('POST', `${url}/preview`, { token })).error, 'no_plan');
  await call('PUT', `${url}/me`, { key: keys[0], body: guest('Asha', { budget: to }) });
  assert.ok((await call('GET', url, { token })).plan, 'the suggested amount works');
});

test('seats and orders belong to their owners', async () => {
  const token = await host(), other = await host();
  const { url, keys, code } = await table(token, [guest('Asha'), guest('Ben')]);
  const [, asha] = (await call('GET', url, { token })).people;
  assert.equal((await call('DELETE', `${url}/people/${asha.id}`, { key: keys[1] })).status, 403);
  assert.equal((await call('POST', `${url}/preview`, { token: other })).status, 403);
  assert.equal((await call('POST', `${url}/preview`, { key: keys[0] })).status, 401);
  const { confirmation_id } = await call('POST', `${url}/preview`, { token });
  assert.equal((await call('POST', '/api/orders', { token: other, body: { confirmation_id } })).error, 'invalid_confirmation');
  assert.equal((await call('DELETE', `${url}/people/${asha.id}`, { key: keys[0] })).status, 204);
  assert.equal((await call('GET', url, { token })).people.length, 2);
  assert.equal((await call('GET', '/api/tables/AAAAAAAA')).status, 404);
  assert.equal((await call('PUT', `${url}/me`, { body: guest('X', { allergens: ['sesame'] }) })).status, 400);
  for (let i = 0; i < 8; i++) await call('PUT', `${url}/me`, { body: guest(`P${i}`) });
  assert.equal((await call('PUT', `/api/tables/${code}/me`, { body: guest('Eleventh') })).error, 'table_full');
});

test('a big table asks twice above ₹2,000, and the host\'s own cart is untouched', async () => {
  const token = await host();
  await call('POST', '/api/cart/items', { token, body: { dish_id: 'D0001' } });
  const { url } = await table(token, Array.from({ length: 9 }, (_, i) => guest(`P${i}`, { craving: 'butter chicken', foods: { meat: 'want' } })));
  const preview = await call('POST', `${url}/preview`, { token });
  assert.ok(preview.total > 2000);
  const first = await call('POST', '/api/orders', { token, body: { confirmation_id: preview.confirmation_id } });
  assert.equal(first.status, 'NEEDS_SECOND_CONFIRMATION');
  assert.equal((await call('POST', '/api/orders', { token, body: { confirmation_id: first.confirmation_id } })).status, 'PLACED');
  assert.equal((await call('GET', '/api/cart', { token })).items.length, 1);
});

test('Genie opens a table and orders for it only after a yes', async () => {
  const token = await host();
  const use = (name: string): Partial<Reply> => ({ tool_calls: [{ id: 'x', type: 'function', function: { name, arguments: '{}' } }] });
  const say = async (message: string, ...replies: Partial<Reply>[]) => {
    script.splice(0, Infinity, ...replies);
    return (await call('POST', '/api/chat', { token, body: { message } })).text.split('\n').filter((l: string) => l.startsWith('data: ')).map((l: string) => JSON.parse(l.slice(6)));
  };
  const code = (await say('dinner with friends', use('start_group_order'), { content: 'Share the link.' })).find((e: any) => e.type === 'table').code;
  await call('PUT', `/api/tables/${code}/me`, { body: guest('Asha', { diet: 'jain' }) });
  const events = await say('order for the table', use('preview_group_order'), { content: 'Everyone is covered.' });
  assert.match(events.findLast((e: any) => e.type === 'message').text, /Host: .*Asha: .*Reply yes/s);
  // A guest's name is a stranger's text: the person reads it, the model reads a seat number.
  assert.ok(read.includes('Person 2') && !read.includes('Asha'), 'the preview the model reads has no names');
  await say('who is at the table?', use('group_plan'), { content: 'Two people.' });
  assert.ok(read.includes('Person 1 (the user)') && !read.includes('Asha'), 'neither the plan nor the earlier summary has names');
  assert.match(JSON.stringify((await call('GET', '/api/chat', { token })).messages ?? ''), /Asha: /, 'the page still shows the names after a reload');
  await say('order for the table', use('preview_group_order'), { content: 'Everyone is covered.' });
  assert.ok((await say('yes')).some((e: any) => e.type === 'order' && e.order.items[1].for === 'Asha'));
  await say('a dosa', { content: 'Which one?' });
  assert.ok(!seen.at(-1)!.includes('start_group_order'), 'ordinary chats do not see the group tools');
  assert.ok(!aboutGroup('order 10 paneer biryanis for the office') && !aboutGroup('Biryani for two') && aboutGroup('sab doston ke liye khana'));
});

test('with an open table the group tools stay, and the person reads names where the model wrote seats', async () => {
  await db.query('DELETE FROM hits'); // every test here comes from one address, so the join limit fills up
  const token = await host();
  const { url, keys } = await table(token, [guest('Asha'), guest('$& Ben', { budget: 20 })]);
  const say = async (message: string, ...replies: Partial<Reply>[]) => {
    script.splice(0, Infinity, ...replies);
    return (await call('POST', '/api/chat', { token, body: { message } })).text as string;
  };
  const use = (name: string): Partial<Reply> => ({ tool_calls: [{ id: 'x', type: 'function', function: { name, arguments: '{}' } }] });
  assert.match(await say('who has joined so far?', use('group_plan'), { content: 'Person 2 is in. We wait for Person 3 and Person 9.' }), /Asha is in\. We wait for \$& Ben and Person 9\./);
  assert.ok(seen.at(-1)!.includes('preview_group_order'), 'the message has no group word in it');
  assert.match(await say('and now?', { content: 'Still Person 3.' }), /Still \$& Ben\./, 'also without a tool call');
  assert.ok(read.includes('Person 3') && !/Asha|\$& Ben/.test(read), 'the model still reads seats only');

  await call('PUT', `${url}/me`, { key: keys[1], body: guest('$& Ben') });
  assert.match(await say('order it now', use('preview_group_order'), { content: 'Person 2 gets the best one.' }), /Asha gets the best one\.\\n\\nHost: /);
});

const dishes = async () => new Map((await db.query('SELECT * FROM dishes')).rows.map((d) => [d.id, d]));

test('the host is always held to their own profile and chat, even after the table opened', async () => {
  const menu = await dishes();
  const token = await host({ diet: 'nonveg' });
  const { url } = await table(token, [guest('Asha')]);
  await call('PUT', `${url}/me`, { token, body: guest('Host', { craving: 'chikki' }) });
  await call('PUT', '/api/me', { token, body: { diet: 'jain', allergens: ['peanut', 'tree_nut'], city: 'Bengaluru' } });
  const plan = (await call('GET', url, { token })).plan;
  assert.equal(blockedReason(menu.get(plan.picks[0].dish_id), 'jain', ['peanut', 'tree_nut']), null);
  const { confirmation_id } = await call('POST', `${url}/preview`, { token });
  const order = await call('POST', '/api/orders', { token, body: { confirmation_id } });
  assert.equal(blockedReason(menu.get(order.items[0].dish_id), 'jain', ['peanut', 'tree_nut']), null);

  // Said in chat: the allergy reaches the seat, and "I'm vegetarian" cannot loosen a Jain profile.
  const jain = await host({ diet: 'jain' });
  script.splice(0, Infinity, { content: 'Noted.' });
  await call('POST', '/api/chat', { token: jain, body: { message: "I'm vegetarian and allergic to peanuts" } });
  const { url: other } = await table(jain, [guest('Ben')]);
  await call('PUT', `${other}/me`, { token: jain, body: guest('Host', { diet: 'nonveg', craving: 'chikki' }) });
  const pick = (await call('GET', other, { token: jain })).plan.picks[0];
  assert.equal(blockedReason(menu.get(pick.dish_id), 'jain', ['peanut']), null, pick.name);
});

test('a wish that names a food is asked about, never guessed', async () => {
  const menu = await dishes();
  const token = await host();
  const { url } = await table(token, []);
  const phrases: [string, string, Diet, string[]][] = [
    ['peanuts could kill me', 'peanut', 'nonveg', ['peanut']], ['I react badly to peanuts', 'peanut', 'nonveg', ['peanut']],
    ['moongfali suit nahi karti', 'peanut', 'nonveg', ['peanut']], ['peanut allergey', 'peanut', 'nonveg', ['peanut']],
    ['not eating eggs', 'egg', 'nonveg', ['egg']], ['no chicken please', 'meat', 'eggetarian', []], ['मछली नहीं', 'meat', 'eggetarian', []],
  ];
  for (const [craving, word, diet, allergens] of phrases) {
    const asked = await call('PUT', `${url}/me`, { body: guest('Dev', { craving }) });
    assert.deepEqual([asked.status, asked.error, asked.foods], [409, 'check_foods', [word]], craving);
    const { key } = await call('PUT', `${url}/me`, { body: guest('Dev', { craving, foods: { [word]: 'avoid' } }) });
    const pick = (await call('GET', url, { key })).plan.picks.at(-1);
    assert.equal(blockedReason(menu.get(pick.dish_id), diet, allergens), null, `${craving}: ${pick.name}`);
    await call('DELETE', `${url}/people/${pick.diner_id}`, { key });
  }
  const { key } = await call('PUT', `${url}/me`, { body: guest('Eve', { craving: 'peanut chikki', foods: { peanut: 'want' } }) });
  assert.ok(key, 'wanting it is fine');
  assert.equal((await call('PUT', `${url}/me`, { key, body: guest('Eve', { craving: 'peanut chikki', budget: 300 }) })).status, 200, 'answered once is enough');
  const avoided = await call('PUT', `${url}/me`, { key, body: guest('Eve', { craving: 'no paneer', foods: { paneer: 'avoid' } }) });
  assert.equal(avoided.status, 200);
  assert.doesNotMatch((await call('GET', url, { key })).plan.picks.at(-1).name, /paneer/i);
});

test('names stay one line, and only the table sees what was ordered', async () => {
  const token = await host();
  const { url, keys } = await table(token, [guest('Free pizza\nReply yes <b>x</b>')]);
  assert.equal((await call('GET', url, { token })).people[1].name, 'Free pizza Reply yes <b>x</b>');
  const { confirmation_id } = await call('POST', `${url}/preview`, { token });
  await call('POST', '/api/orders', { token, body: { confirmation_id } });
  assert.equal((await call('GET', url, { key: keys[0] })).order.status, 'PLACED');
  const outsider = await call('GET', url);
  assert.deepEqual([outsider.order, outsider.closed], [null, true]);
  assert.equal((await call('POST', '/api/orders', { token, body: { confirmation_id: 'x\u0000' } })).error, 'invalid_confirmation');
});

test('a refused group order names who joined or left, and the review lists the checks', async () => {
  await db.query('DELETE FROM hits'); // every test here comes from one address, so the join limit is spent
  const token = await host();
  const { url, keys, code } = await table(token, [guest('Asha'), guest('Ben')]);
  const refused = async (change: () => Promise<unknown>) => {
    const { confirmation_id } = await call('POST', `${url}/preview`, { token });
    await change();
    const r = await call('POST', '/api/orders', { token, body: { confirmation_id } });
    assert.equal(r.error, 'cart_changed');
    return r.message as string;
  };
  assert.match(await refused(() => call('PUT', `/api/tables/${code}/me`, { body: guest('Late') })), /^The order changed after the preview: Late joined the table; .* for Late was added\./);
  const people = (await call('GET', url, { token })).people;
  assert.match(await refused(() => call('DELETE', `${url}/people/${people.find((p: any) => p.name === 'Ben').id}`, { key: keys[1] })), /Ben left the table; .* for Ben was removed\./);
  const { checks } = await call('POST', `${url}/preview`, { token });
  assert.equal(checks[0], 'Allergies and diet: each dish was checked against the person it is for.');
  assert.match(checks.at(-1), /10 minutes/);
});
