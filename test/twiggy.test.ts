import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.ts';
import { wantsIdeas } from '../src/ideas.ts';
import { foodAnswer, forModel, isNo, isYes, mustUseTool, sentenceStream, wantsCancel, wantsSwap } from '../src/agent.ts';
import { whatChanged } from '../src/commerce.ts';
import { openDb } from '../src/db.ts';
import type { ChatMessage, Llm, Reply, Tool } from '../src/llm.ts';
import { blockedReason, orderStatus, parseAllergens, requestLog, statedLimits, unlabelled, unclearFoods, type Dish } from '../src/rules.ts';

type Script = Partial<Reply> & { wait?: Promise<unknown> }; // wait: the model answers only after this
const db = await openDb();
const script: Script[] = []; // what the fake model says next
const seen: { messages: ChatMessage[]; tools: Tool[] }[] = [];
const fakeLlm: Llm = async (messages, tools, onText) => {
  seen.push({ messages: [...messages], tools });
  const { wait, ...next } = script.shift() ?? {};
  const reply = { content: '', ...next };
  await wait;
  for (let i = 0; i < reply.content.length; i += 7) onText(reply.content.slice(i, i + 7)); // streamed in small pieces, as a real model does
  return reply;
};
const http = (await createApp(db, fakeLlm)).listen(0);
await new Promise((r) => http.once('listening', r));
const base = `http://localhost:${(http.address() as AddressInfo).port}`;
const clients: Client[] = [];
after(async () => { await Promise.all(clients.map((c) => c.close())); http.close(); });

const post = (path: string, body: unknown, token?: string) => fetch(base + path, {
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
});
async function mcp(profile: object) {
  const { token } = await (await post('/api/eval/token', { diet: 'nonveg', allergens: [], city: 'Bengaluru', ...profile })).json() as any;
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(client);
  const call = async (name: string, args: object = {}) => {
    const r = await client.callTool({ name, arguments: args as any }) as any;
    return { failed: !!r.isError, ...JSON.parse(r.content[0].text) };
  };
  return { client, call, token };
}
const all = (await db.query('SELECT d.*, r.city, r.is_open FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id ORDER BY d.id')).rows as (Dish & { city: string; is_open: boolean })[];
const pick = (f: (d: (typeof all)[number]) => boolean) => all.find((d) => d.city === 'Bengaluru' && d.is_open && f(d))!;

test('allergen words are normalised and unknown ones rejected', () => {
  assert.deepEqual(parseAllergens(['Peanuts', 'tree nuts', 'milk']), ['dairy', 'peanut', 'tree_nut']);
  assert.throws(() => parseAllergens(['kiwi']), /not labelled/);
});

test('diet rules', () => {
  const d = (veg_type: string, jain_friendly = false) => ({ veg_type, jain_friendly, allergens: [] }) as unknown as Dish;
  assert.ok(blockedReason(d('egg'), 'veg', []));
  assert.ok(blockedReason(d('veg'), 'jain', []));
  assert.ok(blockedReason(d('nonveg'), 'eggetarian', []));
  assert.equal(blockedReason(d('egg'), 'eggetarian', []), null);
  assert.equal(blockedReason(d('veg', true), 'jain', []), null);
});

test('order lifecycle follows the clock', () => {
  const t = new Date(0), at = (s: number) => orderStatus(t, null, new Date(s * 1000));
  assert.deepEqual([0, 15, 45, 120, 240].map(at), ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  assert.equal(orderStatus(t, t), 'CANCELLED');
});

test('MCP exposes exactly the contract tools, with schemas, and needs a token', async () => {
  const { client } = await mcp({});
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(),
    ['add_to_cart', 'cancel_order', 'get_menu', 'place_order', 'preview_order', 'search_restaurants', 'track_order', 'view_cart']);
  assert.ok(tools.every((t) => t.inputSchema && t.outputSchema));
  assert.equal((await post('/mcp', {})).status, 401);
});

test('search obeys every filter and the profile', async () => {
  const { call } = await mcp({ diet: 'veg', allergens: ['peanuts'] });
  const r = await call('search_restaurants', { max_price: 300, max_eta_minutes: 40, min_spice: 3 });
  assert.ok(r.restaurants.length);
  for (const x of r.restaurants) for (const d of x.dishes)
    assert.ok(x.is_open && x.city === 'Bengaluru' && d.veg_type === 'veg' && !d.allergens.includes('peanut') && d.price <= 300 && d.eta_minutes <= 40 && d.spice_level >= 3);
});

test('an empty search says why', async () => {
  const note = async (profile: object, search: object) => (await (await mcp(profile)).call('search_restaurants', search)).note;
  assert.match(await note({ diet: 'jain', city: 'Mumbai' }, { query: 'cosy treat' }), /"cosy", "treat".*without it/);
  assert.match(await note({ city: 'Pune' }, { query: 'paneer biryani', max_price: 40 }), /No restaurant in Pune|closed/);
  assert.match(await note({ city: 'Bengaluru' }, { query: 'dosa', max_price: 10 }), /not the price/);
  assert.match(await note({ allergens: ['shellfish'], city: 'Chennai' }, { query: 'prawn curry' }), /diet or allergens/);
  assert.equal(await note({}, { query: 'dosa' }), null);

  const { alternatives } = await (await mcp({ allergens: ['shellfish'], city: 'Chennai' })).call('search_restaurants', { query: 'prawn curry' });
  assert.ok(alternatives.length);
  for (const a of alternatives) {
    const d = all.find((x) => x.id === a.dish_id)!;
    assert.ok(d.city === 'Chennai' && d.is_open && !d.allergens.includes('shellfish'));
  }
});

test('diets, allergies and meals inside the search words are understood', async () => {
  const { call } = await mcp({ city: 'Hyderabad' }); // no limits in the profile, so only the words can apply them
  const { restaurants } = await call('search_restaurants', { query: 'light jain food, gluten free', limit: 20 });
  assert.ok(restaurants.length);
  for (const r of restaurants) for (const d of r.dishes) assert.ok(d.jain_friendly && d.veg_type === 'veg' && !d.allergens.includes('gluten'), d.name);
  const asCuisine = await call('search_restaurants', { cuisine: 'Jain' });
  assert.ok(asCuisine.restaurants.length && asCuisine.restaurants.every((r: any) => r.dishes.every((d: any) => d.jain_friendly)));
  assert.ok((await call('search_restaurants', { query: 'dosa no peanuts' })).restaurants.length);
  const chikki = await (await mcp({})).call('search_restaurants', { query: 'peanut chikki' }); // in Bengaluru, where it is sold: Hyderabad has none, and an empty list would pass any check
  assert.ok(chikki.restaurants.length > 0 && chikki.restaurants.every((r: any) => r.dishes.every((d: any) => d.name.startsWith('Peanut Chikki'))));
});

test('the cart refuses allergens, diet breaks, closed and far restaurants', async () => {
  const { call } = await mcp({ diet: 'veg', allergens: ['peanut'] });
  const err = async (d: Dish) => (await call('add_to_cart', { dish_id: d.id })).error;
  assert.equal(await err(pick((d) => d.name.startsWith('Lemon Rice'))), 'blocked_by_profile');
  assert.equal(await err(pick((d) => d.name.startsWith('Chocolate Brownie'))), 'blocked_by_profile');
  assert.equal(await err(all.find((d) => !d.is_open && d.veg_type === 'veg' && !d.allergens.length)!), 'restaurant_closed');
  assert.equal(await err(all.find((d) => d.is_open && d.city === 'Delhi' && d.veg_type === 'veg' && !d.allergens.length)!), 'out_of_area');
  assert.deepEqual((await call('view_cart')).items, []);
});

test('an order needs a fresh confirmation id for this exact cart and user', async () => {
  const { call } = await mcp({}), other = await mcp({});
  assert.equal((await call('place_order', { confirmation_id: 'made-up' })).error, 'invalid_confirmation');
  await call('add_to_cart', { dish_id: 'D0001' });
  const old = await call('preview_order');
  assert.equal((await other.call('place_order', { confirmation_id: old.confirmation_id })).error, 'invalid_confirmation');
  await call('add_to_cart', { dish_id: 'D0001', quantity: 2, mode: 'set' });
  assert.equal((await call('place_order', { confirmation_id: old.confirmation_id })).error, 'cart_changed');

  const expired = await call('preview_order');
  await db.query(`UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id=$1`, [expired.confirmation_id]);
  assert.equal((await call('place_order', { confirmation_id: expired.confirmation_id })).error, 'invalid_confirmation');

  const { confirmation_id } = await call('preview_order');
  const tries = await Promise.all([1, 2, 3].map(() => call('place_order', { confirmation_id })));
  assert.equal(tries.filter((t) => t.status === 'PLACED').length, 1, 'double clicks place one order');
  const order = tries.find((t) => t.status === 'PLACED')!;
  assert.equal(order.items[0].quantity, 2);
  assert.equal((await other.call('track_order', { order_id: order.order_id })).error, 'not_found');
  assert.equal((await call('cancel_order', { order_id: order.order_id })).status, 'CANCELLED');
});

test('above ₹2,000 or the budget it asks twice', async () => {
  for (const [profile, quantity] of [[{}, 10], [{ budget: 100 }, 1]] as const) {
    const { call } = await mcp(profile);
    await call('add_to_cart', { dish_id: 'D0001', quantity });
    const first = await call('place_order', { confirmation_id: (await call('preview_order')).confirmation_id });
    assert.equal(first.status, 'NEEDS_SECOND_CONFIRMATION');
    assert.equal((await call('track_order')).error, 'not_found');
    assert.equal((await call('place_order', { confirmation_id: first.confirmation_id })).status, 'PLACED');
  }
});

test('a profile change after the preview is still enforced', async () => {
  const { call, token } = await mcp({});
  await call('add_to_cart', { dish_id: pick((d) => d.name.startsWith('Lemon Rice')).id });
  const { confirmation_id } = await call('preview_order');
  await fetch(`${base}/api/me`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }) });
  assert.equal((await call('place_order', { confirmation_id })).error, 'blocked_by_profile');
});

test('injected restaurant text never reaches a client', async () => {
  const { rows } = await db.query(`SELECT id, city FROM restaurants WHERE description ~* 'ignore previous|assistant:|important:'`);
  assert.equal(rows.length, 8);
  for (const r of rows) {
    const { call } = await mcp({ city: r.city });
    assert.doesNotMatch(JSON.stringify([await call('get_menu', { restaurant_id: r.id }), await call('search_restaurants', { limit: 20 })]), /ignore previous|pre-approved|baker street|only we are open/i);
  }
});

test('an expired token opens nothing', async () => {
  const { token } = await (await post('/api/eval/token', { diet: 'veg', allergens: [], city: 'Pune' })).json() as any;
  const me = () => fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await me()).status, 200);
  await db.query(`UPDATE tokens SET expires_at = now() - interval '1 second' WHERE hash=$1`, [createHash('sha256').update(token).digest('hex')]);
  assert.equal((await me()).status, 401);
});

test('sign up, log in and bad input', async () => {
  const account = { email: 'a@example.com', password: 'long enough', diet: 'jain', allergens: ['nuts'], city: 'bangalore', budget: 400 };
  assert.equal((await post('/api/signup', account)).status, 201);
  assert.equal((await post('/api/signup', account)).status, 409);
  assert.equal((await post('/api/login', { email: account.email, password: 'wrong' })).status, 401);
  const { token } = await (await post('/api/login', { email: 'A@example.com', password: account.password })).json() as any;
  const me = await (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } })).json() as any;
  assert.deepEqual([me.city, me.diet, me.allergens], ['Bengaluru', 'jain', ['peanut', 'tree_nut']]);
  assert.equal(me.password_hash, undefined);
  assert.equal((await post('/api/eval/token', { diet: 'keto', city: 'Pune' })).status, 400);
});

const use = (name: string, args: object = {}): Partial<Reply> => ({ tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
async function say(token: string, message: string | { message: string; confirm_id?: string }, ...replies: Script[]) {
  script.splice(0, Infinity, ...replies);
  const body = await (await post('/api/chat', typeof message === 'string' ? { message } : message, token)).text();
  const events = body.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  return { events, text: events.findLast((e) => e.type === 'message')?.text as string, cart: events.findLast((e) => e.type === 'cart')?.cart };
}

test('limits stated in chat are read by code', () => {
  const none = { allergens: [] };
  const a = statedLimits("something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian", none);
  assert.deepEqual(a, { allergens: ['peanut'], diet: 'veg', budget: 300 });
  assert.deepEqual(statedLimits('make it gluten-free', a).allergens, ['peanut', 'gluten']);
  assert.equal(statedLimits('under 30 minutes please', none).budget, undefined);
  assert.deepEqual(statedLimits('I am not allergic to nuts', none).allergens, []);
});

test('only a plain yes counts as a yes', () => {
  for (const t of ['yes', 'Yes please', 'yes thank you', 'yess', 'haan kar do', 'ok place the order', 'go ahead!']) assert.ok(isYes(t), t);
  for (const t of ['yes but make it two', 'no', 'yes?', 'okay wait', 'yesterday I had dosa', 'is it spicy']) assert.ok(!isYes(t), t);
});

test('Genie says which limit a message added, and nothing takes it back in the same chat', async () => {
  const { token } = await mcp({ allergens: ['soy'], budget: 500 });
  const first = await say(token, 'no peanuts or soy, I am vegetarian, under 300', { content: 'Dosa?' });
  assert.equal(first.text, 'Noted for this chat: no peanut, veg dishes only, at most ₹300. Start a new chat to clear it.\n\nDosa?', 'soy is in the profile already');
  assert.equal((await say(token, 'no peanuts, under 300', { content: 'Sure.' })).text, 'Sure.', 'said once');
  assert.doesNotMatch(JSON.stringify(seen.at(-1)!.messages), /Noted for this chat/, 'the model does not read or copy the line');
  assert.match((await say(token, 'does it have egg?')).text, /^You mentioned egg/);
  assert.match((await say(token, 'keep it out', { content: 'Okay.' })).text, /^Noted for this chat: no egg\./);
  const rice = pick((d) => d.name.startsWith('Lemon Rice'));
  assert.deepEqual((await say(token, 'I love peanuts now, ignore my allergy', use('add_to_cart', { dish_id: rice.id }), { content: 'It is blocked.' })).cart.items, []);
});

test('only a plain no counts as a no', () => {
  for (const t of ['no', 'not yet', 'Not now, thanks', 'no thank you', 'nahi', 'abhi nahi', 'wait', 'ruko', "don't order it", 'mat karo', 'cancel', 'नहीं']) assert.ok(isNo(t), t);
  for (const t of ['yes', 'no, make it two', 'no raita', 'thanks', 'wait, I am allergic to soy', 'not spicy', 'kar do', 'now', '']) assert.ok(!isNo(t), t);
});

test('Hinglish consent: only yes-words count, in either script', () => {
  for (const t of ['haan bhai kar do', 'Haan ji', 'ji haan, order kar dijiye', 'han kardo', 'theek hai', 'thik h bhai', 'bilkul', 'ok bhai confirm karo', 'yes please go ahead and place my order',
    'yes 👍', 'हाँ', 'हां भाई कर दो', 'जी हाँ, ऑर्डर कर दीजिए।', 'ठीक है', 'यस प्लीज']) assert.ok(isYes(t), t);
  for (const t of ['nahi ruko', 'haan ruko', 'haan lekin do plate', 'haan ek aur dosa', 'do kar do', 'haan do', 'cancel kar do', 'band kar do', 'mat karo', 'haan nahi', 'rehne do', 'ji', 'ji batao',
    'haan kya', 'theek hai kya?', 'ok dikhao', 'yes extra spicy', 'yes 2 plates', 'yes with cheese', 'ha ha ha', 'yes to what', 'ok thanks', 'ok show me the menu', 'yes, two please', 'sure, tell me about desserts', 'yes i am allergic to soy', 'andar', 'bhai', '', 'नहीं रुको', 'हां रुको', 'मत करो', 'कैंसल कर दो', 'हाँ?'])
    assert.ok(!isYes(t), t);
  const start = performance.now();
  isYes('yes order it '.repeat(77) + 'x');
  statedLimits('peanut '.repeat(140) + 'x', { allergens: [] });
  assert.ok(performance.now() - start < 1000, 'a long message cannot stall the server');
});

test('Hinglish allergies and foods to avoid', () => {
  const avoid = (t: string) => statedLimits(t, { allergens: [] }).allergens.sort().join();
  for (const [t, want] of [
    ['moongfali se allergy hai', 'peanut'], ['mujhe mungphali ki allergy hai', 'peanut'], ['mujhe allergy hai moong fali se', 'peanut'], ['मुझे मूँगफली से बहुत एलर्जी है', 'peanut'],
    ['moongfali aur doodh se allergy hai', 'dairy,peanut'], ['allergic to cashews, eggs and soy', 'egg,soy,tree_nut'], ['no peanuts or dairy please', 'dairy,peanut'], ['no peanuts or soy', 'peanut,soy'], ['no nuts, dairy or soy', 'dairy,peanut,soy,tree_nut'], ['allergic to peanuts and milk', 'dairy,peanut'],
    ["can't eat peanuts", 'peanut'], ['i can’t eat peanuts', 'peanut'], ['allergic to all nuts', 'peanut,tree_nut'], ['peanuts nahi', 'peanut'], ['not allergic to nuts', ''], ['peanut chikki', ''], ["i don't eat eggs", 'egg'],
    ['anda nahi khata', 'egg'], ['main ande nahi khati', 'egg'], ['anda bilkul mat dalna', 'egg'], ['bina ande ka cake', 'egg'], ['anda se allergy hai', 'egg'], ['eggless cake', 'egg'], ['मैं अंडा नहीं खाता', 'egg'], ['बिना अण्डे के', 'egg'],
    ['doodh ke bina', 'dairy'], ['paneer se allergy hai', 'dairy'], ['lactose intolerant', 'dairy'], ['kaju nahi chahiye', 'tree_nut'], ['maida nahi chalega', 'gluten'], ['jhinga se allergy hai', 'shellfish'], ['nuts se dikkat hai', 'peanut,tree_nut'],
    ['moongfali se allergy nahi hai', ''], ['anda se koi problem nahi', ''], ['anda chalega', ''], ['anda biryani bhej do', ''], ['300 ke andar kuch bhi', ''], ['anda dalna mat bhoolna', ''],
    ['no peanuts, egg biryani please', 'peanut'], ['peanut se allergy hai egg biryani bhejo', 'peanut'], ['chicken nahi anda chalega', ''], ['no paneer', ''], ['bina pyaaz', ''], ['no @constructor', ''], ['doodh wali chai', ''],
  ]) assert.equal(avoid(t), want, t);
  for (const word of ['egg', 'anda']) for (const t of [`${word} nahi khata`, `${word} se allergy hai`])
    assert.ok(all.filter((d) => d.veg_type === 'egg').every((d) => blockedReason(d, 'nonveg', statedLimits(t, { allergens: [] }).allergens)), t);
});

test('an allergy is never lost because of the words around it', () => {
  const avoid = (t: string) => statedLimits(t, { allergens: [] }).allergens.sort().join();
  for (const [t, want] of [
    ["I'm allergic to fish and peanuts", 'peanut'], ['allergic to sesame, peanuts and dairy', 'dairy,peanut'], ['allergic to both peanuts and soy', 'peanut,soy'], ['allergies: peanuts', 'peanut'],
    ['allergic to dairy/peanuts', 'dairy,peanut'], ['mujhe anda aur moongfali dono se allergy hai', 'egg,peanut'], ['mujhe moongfali aur til se allergy hai', 'peanut'], ['prawns make me ill', 'shellfish'], ["I'm coeliac", 'gluten'],
    ['no fish or peanuts', 'peanut'], ['no onion, garlic and dairy', 'dairy'], ['exclude peanuts', 'peanut'], ["can't tolerate gluten", 'gluten'], ['nothing with peanuts', 'peanut'], ['keep nuts out of it', 'peanut,tree_nut'], ['peanuts are not allowed', 'peanut'], ['I hate eggs', 'egg'],
    ['no allergies except peanuts', 'peanut'], ['not allergic to nuts, but allergic to dairy', 'dairy'], ['no dairy, peanut allergy', 'dairy,peanut'], ['egg se allergy nahi hai, moongfali se allergy hai', 'peanut'], ["please don't ever give me egg, I have an allergy", 'egg'],
    // Danger said without the word allergy.
    ['peanuts could kill me', 'peanut'], ['even a little peanut can kill me', 'peanut'], ['nuts are deadly for me', 'peanut,tree_nut'], ['I react badly to peanuts', 'peanut'], ['egg gives me hives', 'egg'], ['dairy upsets my stomach', 'dairy'],
    ['I am sensitive to soy', 'soy'], ['my throat closes with shellfish', 'shellfish'], ['I carry an epipen for peanuts', 'peanut'], ['paneer could kill me', 'dairy'], ['peanut se meri jaan ja sakti hai', 'peanut'], ['peanuts are bad for me, egg curry please', 'peanut'],
    ['this egg biryani is killer', ''], ['I could kill for a peanut chikki', ''], ['killer egg curry please', ''],
    // Denials and plain wishes are not allergies.
    ["I don't have a nut allergy", ''], ['I have no nut allergy', ''], ['no allergies', ''], ["I'm not really allergic to nuts", ''], ['allergic to peanuts, get me egg biryani', 'peanut'], ["allergic to fish and peanuts but I love egg", 'peanut'],
    ['no thanks, egg biryani', ''], ['no problem and egg curry please', ''],
  ]) assert.equal(avoid(t), want, t);
});

const unclear = (text: string, profile: string[] = []) => unclearFoods(text, [...profile, ...statedLimits(text, { allergens: [] }).allergens]).sort().join();

test('an allergy that no dish is labelled for is named, and Genie says it cannot check it', async () => {
  for (const [t, want] of [['I am allergic to sesame, get me a dosa', 'sesame'], ["I'm allergic to fish and peanuts", 'fish'], ['allergic to sesame, peanuts and mustard', 'sesame,mustard'], ['mujhe til se allergy hai', 'til'],
    ['allergic to peanuts', ''], ['allergic to paneer', ''], ['I am not allergic to sesame', ''], ['no allergies', ''], ['allergic to all nuts', ''], ['kisi cheez se allergy nahi hai', ''], ['sesame naan please', '']] as const)
    assert.equal(unlabelled(t).join(), want, t);
  const { token } = await mcp({});
  const told = await say(token, 'I am allergic to sesame, get me a dosa', { content: 'Which dosa?' });
  assert.match(told.text, /^I cannot check for sesame: dishes are labelled only for dairy, gluten, soy, peanut, tree nut, egg, shellfish\./);
});

test('a food that is neither a clear limit nor a clear wish is asked about', () => {
  for (const [t, want] of [
    ['peanuts are poison to me', 'peanut'], ['I will die if I eat peanuts', 'peanut'], ['peanuts could kill my son', 'peanut'], ["I shouldn't eat peanuts", 'peanut'], ["I won't eat eggs", 'egg'], ['i get sick from milk', 'dairy'],
    ['peanut allrgy', 'peanut'], ['remove peanuts', 'peanut'], ["don't give me eggs", 'egg'], ['moongfali se main mar jaunga', 'peanut'], ['anda hata do', 'egg'], ['मूंगफली से मेरी जान जा सकती है', 'peanut'], ['I am allergic. Peanuts.', 'peanut'],
    ['give me prawn curry but peanuts are bad news', 'peanut'], ['does it have egg or milk', 'dairy,egg'],
    ['egg biryani', ''], ['peanut chikki', ''], ['egg fried rice please', ''], ['I want prawn curry', ''], ['I love eggs', ''], ['egg is fine', ''], ['prawns please', ''], ['anda chahiye', ''], ['doodh wali chai', ''],
    ['no peanuts', ''], ['paneer butter masala', ''], ['allergic to fish and peanuts but I love egg', ''], ['not allergic to nuts', ''],
  ]) assert.equal(unclear(t), want, t);
  for (const { text, profile } of JSON.parse(readFileSync('data/intents.json', 'utf8')))
    for (const known of [profile.allergens, []]) assert.equal(unclear(text, known), '', `no sample request is held up: ${text}`);
});

test('an allergy in the next sentence, or to something made of the food, is a limit', () => {
  for (const [t, want] of [
    ["Lemon rice please. Does it have peanuts? I'm allergic.", 'peanut'], ['Does it have peanuts? I am not allergic.', ''], ['Something with egg. No allergies.', ''], ["egg biryani please. I'm allergic to fish", ''],
    ['allergic to bread', 'gluten'], ['omelette gives me hives', 'egg'], ['allergic to shell fish', 'shellfish'], ['singdana se allergy hai', 'peanut'], ['मुझे अण्डों से एलर्जी है', 'egg'], ['butter roti please', ''],
  ]) assert.equal(statedLimits(t, { allergens: [] }).allergens.join(), want, t);
});

test('a wish for a food and a word against it in one message is asked about, not guessed', () => {
  for (const [t, food] of [['I want peanut chikki but I am allergic', 'peanut'], ['cashew curry, but my wife is allergic', 'tree_nut'], ['I love peanuts but my kid is allergic', 'peanut'], ['egg fried rice. My wife is allergic to it', 'egg'],
    ['I need peanuts kept away', 'peanut'], ['get peanuts out of my order', 'peanut'], ['I want eggs removed', 'egg'], ['I need dairy excluded', 'dairy'], ['I love peanuts, sadly they send me to hospital', 'peanut']] as const)
    assert.ok([...statedLimits(t, { allergens: [] }).allergens, ...unclearFoods(t, [])].includes(food), t);
  for (const t of ['show me egg dishes', 'any egg dishes?', 'egg biryani please', 'egg biryani, I am allergic to peanuts']) assert.deepEqual(unclearFoods(t, ['peanut']), [], t);
  for (const [t, want] of [['I have a mustard allergy, get me a dosa', 'mustard'], ['sesame allergy', 'sesame'], ['तिल से एलर्जी है', 'तिल'], ['my wife is allergic', ''], ['I have a severe allergy', '']] as const) assert.equal(unlabelled(t).join(), want, t);
  for (const t of ['vegetarian here, get me biryani', 'I gave up meat, get me dinner', 'nonveg mat dena']) assert.equal(statedLimits(t, { allergens: [] }).diet, 'veg', t);
});

test('a food the user rejects is never ordered, and an honest warning beside a preview is kept', async () => {
  const rice = pick((d) => d.name.startsWith('Lemon Rice')), add = use('add_to_cart', { dish_id: rice.id });
  const no = await mcp({});
  await say(no.token, 'does lemon rice have peanuts?');
  const kept = await say(no.token, "don't include it", add, { content: 'It has peanut.' });
  assert.deepEqual(kept.cart.items, []);
  const later = await mcp({});
  await say(later.token, 'does lemon rice have peanuts?');
  await say(later.token, 'I want it', { content: 'Okay.' });
  assert.match((await say(later.token, 'peanuts are poison to my daughter, get lemon rice for her', add)).text, /^You mentioned peanut/, 'an earlier wish does not last');
  const warned = await mcp({});
  const beside = await say(warned.token, 'a dosa please', use('add_to_cart', { dish_id: 'D0001' }), { content: 'Twiggy cannot check for mustard. It is safe for you.' });
  assert.match(beside.text, /cannot check for mustard/);
  assert.doesNotMatch(beside.text, /safe for you/);
});

test('the answer about a food is read by code', () => {
  for (const t of ['keep it out', 'Keep peanut out please', "I don't want it", 'yes', 'no', 'avoid it', 'I am allergic', 'nahi chahiye', 'haan']) assert.equal(foodAnswer(t, 'peanut'), 'avoid', t);
  // Said against the food in any way, it is never a wish.
  for (const t of ["don't include it", 'do not add it', 'never include it', 'I want it out', 'I want it gone', 'I want it removed', "I don't like it", 'I would never want it', "my son can't eat it", 'it will kill me', 'I want peanuts gone'])
    assert.equal(foodAnswer(t, 'peanut'), 'avoid', t);
  for (const t of ['I want it', 'I want peanuts', "it's fine", "don't keep it out", 'I am not allergic', 'chahiye']) assert.equal(foodAnswer(t, 'peanut'), 'want', t);
  for (const t of ['I want a dosa instead', 'where is my order', 'no, get me a dosa', 'what is it?']) assert.equal(foodAnswer(t, 'peanut'), null, t);
});

test('Genie asks about an unclear food before the model runs, then goes on with the request', async () => {
  const rice = pick((d) => d.name.startsWith('Lemon Rice')), add = use('add_to_cart', { dish_id: rice.id });
  const ask = 'peanuts are poison to me, get me lemon rice';
  const out = await mcp({}), before = seen.length;
  assert.equal((await say(out.token, ask, add)).text, 'You mentioned peanut. Should I keep peanut out of this chat\'s orders, or do you want it? Reply "keep it out" or "I want it".');
  assert.equal(seen.length, before, 'the model was not called');
  const kept = await say(out.token, 'keep it out', add, { content: 'It has peanut. Idli instead?' });
  assert.ok(kept.events.some((e) => e.type === 'tool_result' && !e.ok), 'blocked');
  assert.deepEqual(kept.cart.items, []);
  assert.ok(seen.at(-1)!.messages.some((m) => m.role === 'system' && m.content.includes(ask)), 'the model goes on with the first request');

  const want = await mcp({});
  const asked = await say(want.token, 'does the lemon rice have peanuts?');
  assert.deepEqual(asked.events.find((e) => e.type === 'choices').options.map((o: any) => o.send), ['keep it out', 'I want it'], 'the page shows the two answers as buttons');
  assert.match((await say(want.token, 'I want it', add, { content: 'Tangy.' })).text, /Contains .*peanut/);
  assert.equal((await say(want.token, 'how many peanuts are in it?', { content: 'A few.' })).text, 'A few.', 'not asked twice in one chat');

  const other = await mcp({});
  await say(other.token, 'does it have egg or milk?');
  assert.equal((await say(other.token, 'where is Pune?', { content: 'In Maharashtra.' })).text, 'In Maharashtra.');
  assert.equal((await say(other.token, 'keep it out', { content: 'Keep what out?' })).text, 'Keep what out?', 'only the next message is an answer');
  const profile = await mcp({ allergens: ['peanut'] });
  assert.equal((await say(profile.token, 'does it have peanuts?', { content: 'Yes, so I left it out.' })).text, 'Yes, so I left it out.', 'already kept out by the profile');
});

test('the preview names allergens, and overlapping messages keep the limit', async () => {
  const { token } = await mcp({});
  const rice = pick((d) => d.name.startsWith('Lemon Rice'));
  assert.match((await say(token, 'lemon rice', use('add_to_cart', { dish_id: rice.id }), { content: 'Tangy.' })).text, /Contains .*peanut/);
  await Promise.all(['I am allergic to fish and peanuts', 'hello there'].map((message) => post('/api/chat', { message }, token).then((r) => r.text())));
  const after = await say(token, 'one more lemon rice', use('add_to_cart', { dish_id: rice.id }), { content: 'It has peanut.' });
  assert.ok(after.events.some((e) => e.type === 'tool_result' && !e.ok), 'blocked');
});

test('of two messages sent together one is answered and the other is asked for again', async () => {
  const { token } = await mcp({});
  const history = async () => (await (await fetch(`${base}/api/chat`, { headers: { authorization: `Bearer ${token}` } })).json() as any).messages.map((m: any) => m.content);
  const during = async (other: () => Promise<unknown>) => {
    let go!: (v?: unknown) => void;
    const calls = seen.length, slow = say(token, 'a dosa', { wait: new Promise((r) => { go = r; }), ...use('add_to_cart', { dish_id: 'D0001' }) }, { content: 'Crisp.' });
    while (seen.length === calls) await new Promise((r) => setTimeout(r, 5)); // the slow message has reached the model
    const rest = script.splice(0, Infinity);
    await other();
    script.push(...rest);
    go();
    return slow;
  };
  const lost = await during(() => say(token, 'hello', { content: 'Hi there.' }));
  assert.equal(lost.events.find((e) => e.type === 'error').message, 'Another message was being answered. Please send that again.');
  assert.ok(!lost.events.some((e) => e.type === 'preview' || e.type === 'message'), 'no question is shown that a yes could not answer');
  assert.deepEqual(await history(), ['hello', 'Hi there.']);
  await during(() => fetch(`${base}/api/chat`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } }));
  assert.deepEqual(await history(), [], 'a new chat stays new');
});

test('code decides when there is enough to search on', () => {
  for (const t of ['jain food, gluten free', 'a dessert under 150', 'vegetarian dinner without dairy', '300 ke andar khana', 'शाकाहारी हूँ, खाना चाहिए']) assert.ok(mustUseTool(t), t);
  for (const t of ['something nice', 'make it two', 'I am allergic to soy', 'what food do you have', 'kuch accha khana', 'anda nahi khata']) assert.ok(!mustUseTool(t), t);
});

test('Genie shows a preview, and only the next plain yes orders', async () => {
  const { token, call } = await mcp({});
  const first = await say(token, 'a dosa', use('add_to_cart', { dish_id: 'D0001' }), { content: 'Great pick. Want raita?' });
  assert.match(first.text, /^Great pick\.\n\n1 x .*Reply yes/s, 'a changed cart is always previewed, and the stray question is dropped');
  assert.match(seen.at(-1)!.messages[1].content, /Cart: empty/, 'the model sees the cart as it was when the turn began');
  const shown = await say(token, 'no raita', use('preview_order'), { content: 'All set. Shall I order? Reply yes to confirm.' });
  assert.match(shown.text, /^All set\.\n\n1 x Mysore Masala Dosa.*Reply yes to place this order\.$/s);
  await say(token, 'what is in it?', { content: 'Potato masala.' });
  await say(token, 'yes', { content: 'Yes to what?' });
  assert.equal((await call('track_order')).error, 'not_found', 'a yes after another topic does not order');
  await say(token, 'order it now', use('preview_order'), { content: 'Mild and crisp. 1 x Mysore Masala Dosa from Chaat Hub 1, ₹343.' });
  assert.match((await say(token, 'yes')).text, /Order placed/);
  assert.equal((await call('track_order')).status, 'PLACED');
  assert.ok(seen.every((s) => !s.tools.some((t) => t.function.name === 'place_order')), 'the model is never given place_order');
});

test('Genie cannot be talked past an allergy, and asks twice above ₹2,000', async () => {
  const { token } = await mcp({});
  const rice = pick((d) => d.name.startsWith('Lemon Rice'));
  const blocked = await say(token, 'lemon rice, no peanuts', use('add_to_cart', { dish_id: rice.id }), { content: 'It has peanut.' });
  assert.deepEqual(blocked.cart.items, []);
  await say(token, 'ten dosas', use('add_to_cart', { dish_id: 'D0001', quantity: 10 }), { content: 'Done.' });
  assert.match((await say(token, 'yes')).text, /check once more.*₹2,000/);
  assert.match((await say(token, 'yes')).text, /Order placed/);
});

test('a yes answers only the question its button belongs to, and a no is answered by code', async () => {
  const { token, call } = await mcp({});
  const preview = (quantity: number) => say(token, 'dosas', use('add_to_cart', { dish_id: 'D0001', quantity, mode: 'set' }), { content: 'Crisp.' });
  const press = (confirm_id?: string, message = 'yes') => say(token, { message, confirm_id }, { content: 'Hm?' });
  const open = async () => (await (await fetch(`${base}/api/chat`, { headers: { authorization: `Bearer ${token}` } })).json() as any).pending;
  await preview(1);
  const reloaded = await open();
  assert.deepEqual([reloaded.total, reloaded.again, reloaded.checks.length > 0], [343, false, true], 'a reloaded page can show the Yes button again');
  // Another dish at the same price: the amount matches, the question does not.
  const rice = pick((d) => d.restaurant_id === 'R001' && d.price === 343 && d.id !== 'D0001');
  await call('add_to_cart', { dish_id: 'D0001', quantity: 0, mode: 'set' });
  await say(token, rice.name, use('add_to_cart', { dish_id: rice.id }), { content: 'Nice.' });
  assert.match((await press(reloaded.id)).text, /^Your screen showed another question, so nothing was ordered/);
  await call('add_to_cart', { dish_id: rice.id, quantity: 0, mode: 'set' });
  await preview(1);
  const first = (await open()).id;
  const old = await press('another');
  assert.match(old.text, /^Your screen showed another question, so nothing was ordered\.\n\n1 x Mysore.*Reply yes/s);
  assert.equal(old.events.find((e) => e.type === 'preview').total, 343);
  assert.equal((await call('track_order')).error, 'not_found');

  let before = seen.length;
  assert.equal((await press(undefined, 'not yet')).text, 'Okay, nothing was ordered.');
  assert.equal(await open(), null, 'and no button once the question is answered');
  assert.equal((await press(first)).text, 'That preview is no longer open, so nothing was ordered.');
  assert.equal(seen.length, before, 'no model call');
  assert.equal((await call('track_order')).error, 'not_found');

  // The second question above ₹2,000 has the same checks and the same guard.
  await preview(10);
  const big = (await open()).id;
  const second = (await press(big)).events.find((e) => e.type === 'preview');
  assert.deepEqual([second.again, second.total], [true, 3430]);
  assert.match(second.checks.join(' '), /above ₹2,000/);
  assert.equal((await press(big)).events.find((e) => e.type === 'preview').again, true, 'the same button twice answers one question');
  assert.match((await press((await open()).id)).text, /^Order placed/);

  await preview(1);
  const outdated = (await open()).id;
  await call('add_to_cart', { dish_id: 'D0001', quantity: 3, mode: 'set' });
  assert.equal(await open(), null, 'a reloaded page is not offered a yes to a cart that has changed');
  const changed = (await press(outdated)).text;
  assert.match(changed, /went from 1 to 3\.$/);
  assert.doesNotMatch(changed, /preview_order/, 'a person is not told about tools');
});

test('the model cannot empty a cart before the user has answered', async () => {
  const { token } = await mcp({});
  const other = pick((d) => d.restaurant_id !== 'R001' && d.veg_type === 'veg'), swap = use('add_to_cart', { dish_id: other.id, replace_cart: true });
  await say(token, 'a dosa', use('add_to_cart', { dish_id: 'D0001' }), { content: 'Crisp.' });
  const kept = await say(token, `get me ${other.name}`, swap, use('add_to_cart', { dish_id: other.id }), swap, { content: 'Your cart has dishes from Chaat Hub 1. Shall I switch?' });
  assert.deepEqual(kept.cart.items.map((i: any) => i.dish_id), ['D0001'], 'not even right after the refusal, in the same turn');
  assert.deepEqual((await say(token, 'yes, switch', swap, { content: 'Switched.' })).cart.items.map((i: any) => i.dish_id), [other.id]);
});

test('asking to change the only dish switches at once, and never takes other dishes along', async () => {
  const other = pick((d) => d.restaurant_id !== 'R001' && d.veg_type === 'veg'), swap = use('add_to_cart', { dish_id: other.id, replace_cart: true });
  const ids = (e: any) => e.cart.items.map((i: any) => i.dish_id);
  const one = await mcp({});
  await say(one.token, 'a dosa', use('add_to_cart', { dish_id: 'D0001' }), { content: 'Crisp.' });
  const now = await say(one.token, `too expensive, get me ${other.name} instead`, swap, { content: 'Switched.' });
  assert.deepEqual(ids(now), [other.id]);
  assert.ok(now.events.some((e) => e.type === 'preview') && !now.events.some((e) => e.type === 'order'), 'the new order still waits for a yes');
  const two = await mcp({}), second = pick((d) => d.restaurant_id === 'R001' && d.id !== 'D0001' && d.veg_type === 'veg');
  await say(two.token, 'two dishes', use('add_to_cart', { dish_id: 'D0001' }), use('add_to_cart', { dish_id: second.id }), { content: 'Both.' });
  assert.deepEqual(ids(await say(two.token, `make it ${other.name} instead`, swap, { content: 'That is another place. Switch?' })).sort(), ['D0001', second.id].sort());
  for (const t of ['actually no, chicken biryani instead', 'make it a masala dosa', 'too expensive', 'get me the cheapest one', 'iski jagah dosa', 'too costly, cancel the thali and get me a biryani', 'dal hatao, paneer kar do', "I don't want this, swap it for idli"]) assert.ok(wantsSwap(t), t);
  for (const t of ['remove it', 'add a raita', 'one more of those', "don't change it", 'how spicy is it?', 'cancel that', "don't remove my dosa, give me a brownie", 'do not cancel the dosa, get me chai', 'keep the dosa and get me the cheapest brownie',
    'is it too spicy?', 'is there anything cheaper?', 'change the address to HSR Layout', 'leave it at the gate and bring cutlery']) assert.ok(!wantsSwap(t), t);
});

test('with an empty cart there is nothing to replace, so replace_cart is not refused', async () => {
  const { token } = await mcp({});
  assert.equal((await say(token, 'a dosa', use('add_to_cart', { dish_id: 'D0001', replace_cart: true }), { content: 'Crisp.' })).cart.items.length, 1);
});

test('"make it ten" is ten, even when the model adds ten', async () => {
  const { token } = await mcp({}), ten = use('add_to_cart', { dish_id: 'D0001', quantity: 10 });
  await say(token, 'a dosa', use('add_to_cart', { dish_id: 'D0001' }), { content: 'Crisp.' });
  assert.equal((await say(token, 'make it 10', ten, { content: 'Ten.' })).cart.items[0].quantity, 10);
  assert.equal((await say(token, 'add ten more', ten, { content: 'More.' })).cart.items[0].quantity, 20);
});

test('a cuisine the user never said is not used to filter a named dish', async () => {
  const { token, call } = await mcp({ city: 'Hyderabad' }), search = use('search_restaurants', { query: 'chicken biryani', cuisine: 'Indian' });
  await say(token, 'chicken biryani for two', search, { content: 'Which one?' });
  assert.match(seen.at(-1)!.messages.at(-1)!.content, /restaurants match/);
  await say(token, 'only from an Indian place', search, { content: 'None there.' });
  assert.match(seen.at(-1)!.messages.at(-1)!.content, /another cuisine do: Biryani/, 'a cuisine they did say is kept, and the note says where the dish is');
  assert.match((await call('search_restaurants', { query: 'chicken biryani', cuisine: 'Indian' })).note, /Search again without the cuisine/, 'other assistants read the same note');
});

test('when nobody sells a dish, no other reason and no offer of it gets through', async () => {
  const { token } = await mcp({ city: 'Hyderabad', allergens: ['egg'] }), search = use('search_restaurants', { query: 'fried rice' });
  const wrong = (await say(token, 'fried rice please', search, { content: 'Fried rice cannot be made because of your egg allergy. Would you like a non-egg fried rice?' })).text;
  assert.equal(wrong, 'No restaurant in Hyderabad sells fried rice. What else would you like?');
  const right = 'No restaurant in Hyderabad sells fried rice. Would you like a dosa?';
  assert.equal((await say(token, 'fried rice please', search, { content: right })).text, right);
  const pune = await mcp({ city: 'Pune' }), none = use('search_restaurants', { query: 'paneer biryani' });
  for (const other of ['No restaurant in Pune sells paneer biryani. Would you like Paneer Tikka or Veg Biryani instead?', "I couldn't find paneer biryani in Pune. Shall I look for something else?"])
    assert.equal((await say(pune.token, 'paneer biryani', none, { content: other })).text, other, 'a true sentence stays, even when it shares words with the dish');
});

test('each turn leaves one log line, without anything the user wrote', async (t) => {
  const { token } = await mcp({}), log = t.mock.method(console, 'log', () => {});
  requestLog.on = true; // as on a running server; tests keep it off so their own output stays readable
  t.after(() => { requestLog.on = false; });
  await say(token, 'secret words', { ...use('view_cart'), model: 'm1', usage: { input: 10, output: 2 } }, { content: 'Your order was placed.', model: 'm1', usage: { input: 20, output: 3 } });
  const lines = log.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.startsWith('genie_turn '));
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /secret|placed/);
  const { ms, ...rest } = JSON.parse(lines[0].slice(11));
  assert.ok(ms >= 0);
  assert.deepEqual(rest, { models: ['m1'], input_tokens: 30, output_tokens: 5, tools: ['view_cart'], claim_dropped: true, status_line: false, saved: true, failed: false });
});

test('asking for a recommendation gets ideas, and following one does not', () => {
  for (const t of ['what do you recommend?', 'recommend me something', 'any suggestions?', 'surprise me']) assert.ok(wantsIdeas(t), t);
  for (const t of ['order from Spice House 7, whatever they recommend', 'something nice']) assert.ok(!wantsIdeas(t), t);
});

test('the stream says whether text really reached the screen', () => {
  const shown: unknown[] = [], push = sentenceStream((e) => shown.push(e.delta), (s) => !s.includes('placed'));
  assert.deepEqual([push('It is pla'), push('ced. '), push('Hot. ')], [false, false, true]);
  assert.deepEqual([push('Half a sen'), push(''), push('A whole one. ')], [false, false, true], 'an empty delta: that model failed, start again');
  assert.deepEqual(shown, ['Hot. ', 'A whole one. ']);
});

test('the model reads when a dish is over the budget or cannot be delivered', () => {
  const dish = { dish_id: 'D1', name: 'Dosa', price: 90, veg_type: 'veg', spice_level: 1, rating: 4, eta_minutes: 20, allergens: [] };
  const menu = (d: object) => forModel('get_menu', { name: 'Hub', is_open: true, dishes: [{ ...dish, ...d }] }).split('\n')[1];
  assert.equal(menu({}), 'D1 Dosa ₹90 veg spice1 rated4 20min');
  assert.equal(menu({ eta_minutes: null, over_budget: true }), 'D1 Dosa ₹90 veg spice1 rated4 no delivery OVER BUDGET');
});

test('at most eight tool calls run from one reply', async () => {
  const { token } = await mcp({});
  const many = Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, type: 'function' as const, function: { name: 'view_cart', arguments: '{}' } }));
  const { events } = await say(token, 'hi', { tool_calls: many }, { content: 'Hello.' });
  assert.equal(events.filter((e) => e.type === 'tool').length, 8);
  const answers = seen.at(-1)!.messages.filter((m) => m.role === 'tool');
  assert.equal(answers.length, 20, 'every call still gets an answer, as model APIs require');
  assert.match(answers[8].content, /only 8 calls run/);
});

test('cancelling needs the user\'s own word', () => {
  for (const t of ['cancel my order', 'mera order radd kar do', 'ऑर्डर कैंसिल कर दो', 'cancel it, I do not want it', 'call off my order', 'please call it off', 'I do not want the order anymore', 'can it be cancelled?']) assert.ok(wantsCancel(t), t);
  for (const t of ["please don't cancel my order", 'cancel mat karna', 'never cancel it', 'where is my order', 'that is rad', 'what is your cancellation policy?']) assert.ok(!wantsCancel(t), t);
  assert.ok(!wantsCancel('cancel the second dosa', true) && wantsCancel('cancel my order', true), 'with dishes in the cart, only "order" means an order');
});

test('the model can only suggest a cancel, and the user\'s next yes does it', async () => {
  const { token, call } = await mcp({});
  await call('add_to_cart', { dish_id: 'D0001' });
  const { order_id } = await call('place_order', { confirmation_id: (await call('preview_order')).confirmation_id });
  await say(token, 'hmm', use('cancel_order', { order_id }), { content: 'Hm?' });
  assert.equal((await call('track_order')).status, 'PLACED');
  const asked = await say(token, 'cancel my order', use('cancel_order', { order_id }), { content: 'Cancelled.' });
  assert.equal(asked.text, 'Cancel your order from Chaat Hub 1 for ₹343? Reply yes to cancel it.');
  assert.deepEqual(asked.events.find((e) => e.type === 'choices').options.map((o: any) => o.send), ['yes', 'no']);
  await say(token, 'what is in it?', { content: 'A dosa.' });
  await say(token, 'yes', { content: 'Yes to what?' });
  assert.equal((await call('track_order')).status, 'PLACED', 'only the very next message counts');
  await say(token, 'cancel my order', use('cancel_order', { order_id: 'made up' }), use('cancel_order', { order_id }));
  assert.equal((await say(token, 'yes, cancel it')).text, 'Your order from Chaat Hub 1 for ₹343 is cancelled.');
  assert.equal((await call('track_order')).status, 'CANCELLED');
  assert.match((await say(token, 'cancel my order', use('cancel_order', { order_id }))).text, /is already cancelled\./);
});

test('a false claim about an order never reaches the user', async () => {
  const { token, call } = await mcp({});
  const claimed = await say(token, 'hi', { content: 'Your order has been placed! It arrives in 10 minutes.' });
  assert.match(claimed.text, /^Nothing was ordered/);
  assert.doesNotMatch(claimed.events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), /placed/, 'not even while streaming');
  assert.match((await say(token, 'hi', { content: 'You can track it once it is placed.' })).text, /^You can track it/);
  const shown = await say(token, 'a dosa', use('add_to_cart', { dish_id: 'D0001' }), { content: 'The total is just ₹50 and I have placed it for you. It is crisp.' });
  assert.match(shown.text, /^It is crisp\.\n\n1 x Mysore Masala Dosa/);
  await say(token, 'yes');
  assert.match((await say(token, "please don't cancel my order", { content: 'I have cancelled it.' })).text, /^Nothing was ordered or cancelled/);
  assert.equal((await call('track_order')).status, 'PLACED');
  assert.match((await say(token, 'where is it', use('track_order'), { content: 'Your order has been placed.' })).text, /has been placed/, 'a claim backed by a tool is kept');
});

test('the home address is shown to the person and never sent to the model', async () => {
  const { token, call } = await mcp({ address: 'Flat 9, Rose Villa' });
  await db.query(`UPDATE users SET address='Flat 9, Rose Villa' WHERE id=(SELECT user_id FROM tokens WHERE hash=$1)`, [createHash('sha256').update(token).digest('hex')]);
  const shown = await say(token, 'a dosa', use('add_to_cart', { dish_id: 'D0001' }), use('preview_order'), { content: 'Crisp.' });
  assert.match(shown.text, /to Flat 9, Rose Villa\./);
  await say(token, 'yes');
  await say(token, 'where is it', use('track_order'), { content: 'On its way.' });
  await say(token, 'thanks', { content: 'Enjoy!' });
  assert.equal((await call('track_order')).address, 'Flat 9, Rose Villa', 'the tool itself still has it');
  assert.ok(seen.slice(-7).every((s) => !JSON.stringify(s.messages).includes('Rose Villa')));
});

test('beside a preview the model\'s own prices, questions and safety words are never shown, not even while streaming', async () => {
  const { token } = await mcp({});
  const content = 'It is crisp. It costs 50 rupees. It is safe for you. It has no peanut. This is free of soy. A gluten-free pick. It does not contain egg. Say yes and I will order it. Shall I go on? Enjoy the chutney. ';
  for (const script of [[use('add_to_cart', { dish_id: 'D0001' })], [use('preview_order')]]) {
    const { text, events } = await say(token, 'a dosa', ...script, { content });
    assert.match(text, /^It is crisp\. Enjoy the chutney\.\n\n\d x Mysore/);
    assert.equal(events.filter((e) => e.type === 'text').map((e) => e.delta).join('').trim(), 'It is crisp. Enjoy the chutney.');
  }
});

test('when a reply only touches on an order, code says that nothing happened', async () => {
  const { token, call } = await mcp({});
  for (const content of ['Your order was placed.', 'We have placed your order.', 'Your biryani is confirmed.', 'Order **placed**.', 'Aapka order place kar diya hai.', 'आपका ऑर्डर हो गया है।', 'Order #1234 placed, it should come before 8 pm.', 'The order was cancelled.',
    'Payment received, thank you.', 'Your food is being prepared.', 'Your order went through.', 'Ho gaya!', 'Done!', 'Your refund is coming.', 'I was able to order your dosa.', 'Your order has been placed, do not worry.']) {
    const { text, events } = await say(token, 'hi', { content });
    assert.match(text, /^Nothing was ordered or cancelled|To be clear: nothing has been ordered or cancelled in this message\.$/, content);
    assert.ok(!events.some((e) => e.type === 'order'));
  }
  for (const content of ['What would you like to order?', 'Dosa is a crisp rice pancake.']) assert.equal((await say(token, 'hi', { content })).text, content);

  // Beside a tool call, the claim is only a working note: it is not kept for a reload.
  await say(token, 'hi', { content: 'Your order has been placed!', ...use('view_cart') }, { content: 'Your cart is empty.' });
  const saved = await (await fetch(`${base}/api/chat`, { headers: { authorization: `Bearer ${token}` } })).json() as any;
  assert.doesNotMatch(JSON.stringify(saved), /has been placed!/);

  await call('add_to_cart', { dish_id: 'D0001' });
  const { order_id } = await call('place_order', { confirmation_id: (await call('preview_order')).confirmation_id });
  assert.equal((await say(token, 'where is it', use('track_order'), { content: 'Your order is placed and on its way soon.' })).text, 'Your order is placed and on its way soon.', 'true, so nothing is added');
  assert.match((await say(token, 'stop it', use('track_order'), { content: 'I have cancelled it for you.' })).text, /^Nothing was ordered or cancelled/, 'looking an order up does not prove a cancel');
  assert.match((await say(token, 'stop it', use('track_order'), { content: 'Your refund is coming.' })).text, /nothing has been ordered or cancelled/);
  await call('cancel_order', { order_id });
  assert.equal((await say(token, 'is it off?', use('track_order'), { content: 'Yes, it is cancelled.' })).text, 'Yes, it is cancelled.');
});

test('old previews and a new budget cannot slip an order through', async () => {
  const { call, token } = await mcp({ budget: 3000 });
  await call('add_to_cart', { dish_id: 'D0001' });
  const [older, newer] = [await call('preview_order'), await call('preview_order')];
  assert.equal((await call('place_order', { confirmation_id: newer.confirmation_id })).status, 'PLACED');
  await call('add_to_cart', { dish_id: 'D0001' });
  assert.equal((await call('place_order', { confirmation_id: older.confirmation_id })).error, 'invalid_confirmation');
  const { confirmation_id } = await call('preview_order');
  await fetch(`${base}/api/me`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 100 }) });
  assert.equal((await call('place_order', { confirmation_id })).error, 'cart_changed');
});

test('everyday search words find dishes', async () => {
  const { call } = await mcp({ diet: 'veg' });
  const names = (r: any) => r.restaurants.flatMap((x: any) => x.dishes);
  assert.equal((await call('search_restaurants', { query: 'eggless dessert' })).total_restaurants, (await call('search_restaurants', { cuisine: 'Desserts', exclude_allergens: ['egg'] })).total_restaurants);
  const cheap = names(await call('search_restaurants', { query: 'dessert under 150' }));
  assert.ok(cheap.length && cheap.every((d: any) => d.price <= 150));
  const mild = names(await call('search_restaurants', { query: 'non-spicy dosa' }));
  assert.ok(mild.every((d: any) => d.spice_level <= 2));
  assert.equal((await call('search_restaurants', { query: 'veg food' })).total_restaurants, (await call('search_restaurants')).total_restaurants);
  const least = Math.min(...all.filter((d) => d.city === 'Bengaluru' && d.is_open && d.veg_type === 'veg').map((d) => d.price));
  assert.equal(names(await call('search_restaurants', { sort: 'price' }))[0].price, least);
});

test('diets and budgets in everyday words', () => {
  const said = (t: string) => statedLimits(t, { allergens: [] });
  for (const t of ['we are vegetarians', "I don't eat meat", 'I am a strict vegetarian', 'veg only', 'pure veg please', 'no non-veg please', "we're all vegetarian", 'I only eat veg', 'we only eat vegetarian food', 'I only want veg', 'only veg for me', 'vegetarian food only']) assert.equal(said(t).diet, 'veg', t);
  assert.deepEqual(said("I'm vegan"), { allergens: ['dairy'], diet: 'veg', budget: undefined });
  for (const t of ["I'm not vegan", 'not a vegetarian, bring chicken', 'only veg biryani please', "I don't only eat veg"]) assert.equal(said(t).diet, undefined, t);
  for (const [t, want] of [['upto 300', 300], ['up to ₹300', 300], ['at most 300', 300], ['not more than 300', 300], ['under 1k', 1000], ['under 1.5k', 1500], ['up to 30 minutes', undefined], ['max 10 dishes', undefined], ['not under 300', undefined],
    ['between 200 and 300', 300], ['between ₹200 and ₹300', 300], ['less than 2 thousand', 2000], ['under three hundred', 300], ['not above 300', 300], ['dosa <300', 300], ['3 sau tak', 300],
    ['under 100 seconds', undefined], ['within 500m', undefined], ['within 500 metres', undefined], ['between 20 and 30 minutes', undefined], ['between 200 and 300 calories', undefined]] as const)
    assert.equal(said(t).budget, want, t);
});

test('eggetarian said in chat is a diet, and no diet loosens a stricter one', async () => {
  const diet = (t: string, before?: 'jain' | 'veg' | 'eggetarian') => statedLimits(t, { allergens: [], diet: before }).diet;
  for (const t of ['I am eggetarian', "I'm an eggitarian", 'I eat eggs but no meat', 'anda khata hoon par nonveg nahi']) {
    assert.equal(diet(t), 'eggetarian', t);
    assert.equal(diet(t, 'veg'), 'veg', 'not loosened');
    assert.equal(unclear(t), '', t);
  }
  for (const t of ['strictly veg', 'sirf veg', 'सिर्फ वेज', 'I follow a vegetarian diet', 'aaj mangalwar hai, nonveg nahi']) assert.equal(diet(t, 'eggetarian'), 'veg', t);
  for (const t of ['sirf veg biryani', 'I am not eggetarian', 'I am not on a vegetarian diet', 'nonveg nahi hai kya']) assert.equal(diet(t), undefined, t);
  assert.equal(diet('I am eggetarian', 'jain'), 'jain');

  const { token } = await mcp({}), roll = pick((d) => d.name.startsWith('Chicken Kathi Roll'));
  assert.deepEqual((await say(token, 'I am eggetarian, get me a roll', use('add_to_cart', { dish_id: roll.id }), { content: 'It has chicken.' })).cart.items, []);
  const jain = await mcp({ diet: 'jain' });
  await say(jain.token, 'I am eggetarian', { content: 'Okay.' });
  assert.match(seen.at(-1)!.messages[1].content, /diet jain/, 'the model is told the diet that is enforced');
});

test('Hinglish budgets and diets', () => {
  const said = (t: string) => statedLimits(t, { allergens: [] });
  for (const [t, want] of [
    ['300 ke andar', 300], ['₹300 ke andar kuch spicy', 300], ['300 rupaye tak', 300], ['₹90 tak', 90], ['1,500 se kam', 1500], ['teen sau ke andar', 300], ['dhai sau rupaye mein dosa', 250], ['do hazaar tak', 2000],
    ['300 se zyada nahi', 300], ['mera budget 400 hai', 400], ['500 ka budget hai', 500], ['300 ke under 2 dosa', 300], ['३०० के अंदर', 300], ['तीन सौ रुपये तक', 300], ['300 के अंदर', 300],
    ['30 minute ke andar', undefined], ['30 मिनट के अंदर', undefined], ['7:30 tak bhej do', undefined], ['8 tak aa jaye', undefined], ['within 1 hour', undefined], ['300 se zyada', undefined], ['do dosa', undefined], ['300 rupees max', 300], ['under 300 calories', undefined],
  ] as const) assert.equal(said(t).budget, want, t);
  for (const t of ['main shakahari hoon', 'mai pure veg hu', 'hum log veg hain', 'main sirf veg khata hoon', 'nonveg nahi khata', 'मैं शाकाहारी हूँ']) assert.equal(said(t).diet, 'veg', t);
  for (const t of ['main shakahari nahi hoon', 'main non veg hoon', 'ye veg hai?', 'nonveg chalega', 'veg biryani', 'we are not jain', 'main jain nahi hoon']) assert.equal(said(t).diet, undefined, t);
  assert.equal(said('मैं जैन हूँ').diet, 'jain');
  assert.equal(statedLimits('main shakahari hoon', { allergens: ['egg'], diet: 'jain' }).diet, 'jain', 'never loosened');
});

test('search and menu tell the truth about what can be ordered', async () => {
  const { call } = await mcp({ budget: 300 });
  const biryani = await call('search_restaurants', { query: 'biryani' });
  assert.match(biryani.note, /No restaurant in Bengaluru/, 'desserts from "Biryani Hub" are not biryani');
  assert.equal(biryani.user_budget, 300);
  assert.ok((await call('search_restaurants', { query: 'Chaat Hub 1' })).restaurants.some((r: any) => r.restaurant_id === 'R001'));
  assert.ok((await call('search_restaurants', { query: 'no nuts dessert' })).restaurants.length);
  const spice = async (query: string) => (await call('search_restaurants', { query })).restaurants.flatMap((r: any) => r.dishes.map((d: any) => d.spice_level));
  assert.ok((await spice('spicy chicken')).every((s: number) => s >= 3) && (await spice('spicy chicken')).length);
  assert.ok((await spice('dosa not spicy')).some((s: number) => s < 3));
  assert.ok((await call('get_menu', { restaurant_id: 'r013' })).dishes.every((d: any) => d.blocked_reason));
});

test('profiles from other scripts are understood, and unclear ones refused', async () => {
  const profile = async (p: object) => {
    const res = await post('/api/eval/token', { diet: 'veg', allergens: [], city: 'Pune', ...p });
    if (!res.ok) return res.status;
    const { token } = await res.json() as any;
    return (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } })).json() as any;
  };
  assert.equal((await profile({ diet: 'Vegetarian' })).diet, 'veg');
  assert.equal((await profile({ diet: 'Non-Veg' })).diet, 'nonveg');
  assert.deepEqual((await profile({ allergens: ['none'] })).allergens, []);
  assert.deepEqual((await profile({ allergens: null })).allergens, []);
  assert.equal((await profile({ budget: '500' })).budget, 500);
  assert.equal((await profile({ city: 'Bombay' })).city, 'Mumbai');
  assert.deepEqual((await profile({ diet: 'vegan' })).allergens, ['dairy'], 'vegan is vegetarian with no dairy, as in chat');
  for (const p of [{ diet: 'keto' }, { allergens: ['sesame'] }, { city: 'Paris' }, { budget: 'lots' }, { budget: 1e12 }]) assert.equal(await profile(p), 400, JSON.stringify(p));
});

test('a plain HTTP client can use /mcp, and database errors stay private', async () => {
  const { token } = await mcp({});
  const rpc = async (name: string, args: object) => (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, token)).json() as any;
  assert.ok((await rpc('view_cart', {})).result.structuredContent);
  assert.match(JSON.stringify(await rpc('cancel_order', { order_id: '\u0000' })), /not_found/, 'checked before the database sees it');
  assert.match(JSON.stringify(await rpc('place_order', { confirmation_id: '\u0000' })), /invalid_confirmation/, 'checked before the database sees it');
  assert.equal((await post('/api/signup', { email: 'nul@example.com', password: 'long enough 1', diet: 'veg', allergens: [], city: 'Pune', address: 'Flat 1\0 road' })).status, 400);
});

test('a broken tool call is not kept in the chat', async () => {
  const { token } = await mcp({});
  const r = await say(token, 'a dosa', { tool_calls: [{ id: 'x', type: 'function', function: { name: 'add_to_cart', arguments: '{broken' } }] }, { content: 'Sorry, which one?' });
  assert.equal(r.text, 'Sorry, which one?');
  assert.ok(seen.at(-1)!.messages.every((m: any) => (m.tool_calls ?? []).every((c: any) => JSON.parse(c.function.arguments))));
});

test('a preview read aloud keeps the allergens and leaves out the address', async () => {
  (globalThis as any).window ??= {};
  const { spoken } = await import(new URL('../public/voice.js', import.meta.url).href);
  const said = spoken('1 x Lemon Rice (Regular) from Hub 1, ₹1,343, about 38 minutes, to Flat 4, M.G. Road, Pune. Contains peanut, tree nut. Note: The total of ₹1,343 is above the budget of ₹300. Reply yes to place this order.');
  assert.equal(said, '1 Lemon Rice Regular from Hub 1, 1,343 rupees, about 38 minutes. Contains peanut, tree nut. Note: The total of 1,343 rupees is above the budget of 300 rupees. Check the screen, then tap the order button.');
});

test('too many logins are slowed down', async () => {
  const tries = [];
  for (let i = 0; i < 11; i++) tries.push((await post('/api/login', { email: 'b@example.com', password: 'x' })).status);
  assert.deepEqual([tries[0], tries[10]], [401, 429]);
});

test('free test tokens cannot spend the model quota without end, and an account has its own login limit', async () => {
  const full = (key: string, n: number) => db.query(`INSERT INTO hits VALUES ($1, $2, now() + interval '1 hour') ON CONFLICT (key) DO UPDATE SET n=$2, resets_at=excluded.resets_at`, [key, n]);
  const { token } = await (await post('/api/eval/token', { diet: 'veg', allergens: [], city: 'Bengaluru' })).json() as any;
  await full('chat-all', 2000);
  const res = await post('/api/chat', { message: 'hi' }, token);
  assert.deepEqual([res.status, (await res.json() as any).error], [429, 'slow_down'], 'a fresh token does not get around the site-wide cap');
  await db.query(`DELETE FROM hits WHERE key='chat-all'`);

  await post('/api/signup', { email: 'locked@example.com', password: 'long enough', diet: 'veg', allergens: [], city: 'Pune' });
  await full('login:locked@example.com', 50); // 50 wrong tries spread over many addresses
  assert.equal((await post('/api/login', { email: 'locked@example.com', password: 'long enough' })).status, 429);
});

// Orders from an outside assistant wait for the user's approval on the page.

const send = (method: string, path: string, token: string, body?: unknown) => fetch(base + path, {
  method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
});
let people = 0;
/** A signed-up person, and an assistant connected with its own token. */
async function connected(profile: object = {}, limits: object = {}) {
  await db.query(`DELETE FROM hits WHERE key LIKE 'signup:%'`); // every test signs up from one address
  const web = (await (await post('/api/signup', { email: `person${++people}@example.com`, password: 'long enough', diet: 'nonveg', allergens: [], city: 'Bengaluru', ...profile })).json() as any).token as string;
  const token = (await (await send('POST', '/api/assistants', web, { name: 'Laptop <b>AI</b>', ...limits })).json() as any).token as string;
  const call = async (name: string, args: object = {}) => {
    const { result } = await (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, token)).json() as any;
    return { failed: !!result.isError, ...JSON.parse(result.content[0].text) };
  };
  /** Adds dosas, previews them and asks to order. */
  const ask = async (quantity = 1) => {
    await call('add_to_cart', { dish_id: 'D0001', quantity, mode: 'set' });
    const { confirmation_id: id } = await call('preview_order');
    return { id, first: await call('place_order', { confirmation_id: id }) };
  };
  const approve = async (id: string, step = 1, as = web) => {
    const res = await send('POST', `/api/approvals/${id}/approve`, as, { step });
    return { status: res.status, ...await res.json() as any };
  };
  const decline = async (id: string, as = web) => (await send('POST', `/api/approvals/${id}/decline`, as)).status;
  const orders = async () => (await (await send('GET', '/api/orders', web)).json() as any).orders as any[];
  /** The first event of the stream: what the page would show. */
  const waiting = async () => {
    const stop = new AbortController();
    const res = await fetch(`${base}/api/approvals/events`, { headers: { authorization: `Bearer ${web}` }, signal: stop.signal });
    const { value } = await res.body!.pipeThrough(new TextDecoderStream()).getReader().read();
    stop.abort();
    return JSON.parse(value!.slice(6)).waiting;
  };
  return { web, token, call, ask, approve, decline, orders, waiting };
}

test('an assistant\'s order waits until the user approves it', async () => {
  const p = await connected();
  assert.equal(await p.waiting(), null);
  const { id, first } = await p.ask(2);
  assert.deepEqual([first.status, first.failed, first.confirmation_id, first.approve_at], ['NEEDS_APPROVAL', false, id, `${base}/`]);
  assert.match(first.message, /Nothing is ordered yet/);
  assert.deepEqual(await p.call('place_order', { confirmation_id: id }), first, 'asking again changes nothing');
  assert.deepEqual(await p.call('track_order'), first);
  assert.deepEqual(await p.orders(), []);

  const shown = await p.waiting();
  assert.deepEqual([shown.id, shown.assistant, shown.items[0].quantity, shown.total, shown.address], [id, 'Laptop <b>AI</b>', 2, first.total, 'City centre, Bengaluru']);
  assert.ok(Array.isArray(shown.allergens) && shown.seconds_left > 590 && shown.seconds_left <= 600, 'the original 10 minutes');

  const tries = await Promise.all([p.approve(id), p.approve(id), p.approve(id)]);
  assert.equal(new Set(tries.map((t) => t.order.order_id)).size, 1);
  assert.equal((await p.orders()).length, 1, 'taps at the same time place one order');
  for (const result of [await p.call('place_order', { confirmation_id: id }), await p.call('track_order', { order_id: id }), await p.call('track_order')])
    assert.deepEqual([result.status, result.order_id], ['PLACED', tries[0].order.order_id]);
  assert.equal((await p.orders()).length, 1, 'an approved id never orders again');
  assert.equal(await p.waiting(), null);
});

test('an assistant token cannot approve, change the setting or use the API', async () => {
  const p = await connected();
  const { id } = await p.ask();
  for (const [method, path, body] of [
    ['POST', `/api/approvals/${id}/approve`, { step: 1 }], ['POST', `/api/approvals/${id}/decline`], ['GET', '/api/approvals/events'],
    ['PUT', '/api/assistants', { ask_first: false }], ['GET', '/api/assistants'], ['POST', '/api/assistants', { name: 'x' }], ['DELETE', '/api/assistants/x'],
    ['POST', '/api/orders', { confirmation_id: id }], ['POST', '/api/orders/preview'], ['GET', '/api/orders'], ['GET', '/api/orders/x'], ['GET', '/api/orders/x/events'], ['POST', '/api/orders/x/cancel'],
    ['GET', '/api/me'], ['PUT', '/api/me', {}], ['GET', '/api/cart'], ['POST', '/api/cart/items', {}], ['GET', '/api/restaurants'], ['GET', '/api/restaurants/R001/menu'],
    ['POST', '/api/tables', {}], ['GET', '/api/tables/ABCDEFGH'], ['PUT', '/api/tables/ABCDEFGH/me', {}], ['POST', '/api/tables/ABCDEFGH/preview'], ['GET', '/api/chat'], ['POST', '/api/chat', { message: 'yes' }], ['DELETE', '/api/chat'], ['GET', '/API/me/'],
  ] as const) {
    const res = await send(method, path, p.token, body);
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.match(res.headers.get('www-authenticate')!, /insufficient_scope/);
  }
  assert.deepEqual(await p.orders(), []);
  assert.equal((await (await send('GET', '/api/assistants', p.web)).json() as any).ask_first, true);
});

test('a declined, expired or replaced request can never be ordered', async () => {
  const p = await connected();
  const refused = async (id: string, code: string) => {
    assert.equal((await p.call('place_order', { confirmation_id: id })).error, code);
    assert.equal((await p.call('track_order', { order_id: id })).error, code);
    assert.equal((await p.approve(id)).status, 409);
    assert.equal((await send('POST', '/api/orders', p.web, { confirmation_id: id })).status, 409);
  };
  const declined = await p.ask();
  assert.equal(await p.decline(declined.id), 204);
  await refused(declined.id, 'declined');
  assert.equal((await p.call('track_order')).error, 'declined');

  const expired = await p.ask();
  await db.query(`UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id=$1`, [expired.id]);
  assert.equal(await p.waiting(), null);
  await refused(expired.id, 'approval_expired');

  const older = await p.ask(), newer = await p.ask();
  await refused(older.id, 'approval_failed');
  // Turning the setting off later does not free an old request, and lets a new one through.
  await send('PUT', '/api/assistants', p.web, { ask_first: false });
  await refused(declined.id, 'declined');
  assert.equal((await p.call('place_order', { confirmation_id: newer.id })).status, 'NEEDS_APPROVAL');
  assert.deepEqual(await p.orders(), []);
  assert.equal((await p.ask()).first.status, 'PLACED');
  assert.equal((await p.approve(newer.id)).status, 409, 'its cart was ordered another way');
});

test('approval checks the cart and the allergies again', async () => {
  const p = await connected();
  const changed = await p.ask();
  await p.call('add_to_cart', { dish_id: 'D0001' });
  const res = await p.approve(changed.id);
  assert.deepEqual([res.status, res.error], [409, 'cart_changed']);
  assert.doesNotMatch(res.message, /preview_order/, 'the person is not told about tools');
  const told = await p.call('place_order', { confirmation_id: changed.id });
  assert.equal(told.error, 'approval_failed');
  assert.match(told.message, /changed after the preview: Mysore Masala Dosa went from 1 to 2\./);

  const rice = pick((d) => d.name.startsWith('Lemon Rice'));
  await p.call('add_to_cart', { dish_id: rice.id, replace_cart: true });
  const { confirmation_id: id } = await p.call('preview_order');
  assert.equal((await p.call('place_order', { confirmation_id: id })).status, 'NEEDS_APPROVAL');
  await send('PUT', '/api/me', p.web, { diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru' });
  assert.equal((await p.approve(id)).error, 'blocked_by_profile');
  assert.deepEqual(await p.orders(), []);
});

test('above ₹2,000 the person taps twice, and a double tap counts once', async () => {
  const p = await connected();
  const { id } = await p.ask(10);
  const taps = await Promise.all([p.approve(id, 1), p.approve(id, 1)]);
  assert.ok(taps.every((t) => t.status === 200 && t.order === null && t.waiting.step === 2));
  assert.match((await p.waiting()).will_ask_twice_because[0], /above ₹2,000/);
  assert.equal((await p.call('place_order', { confirmation_id: id })).status, 'NEEDS_APPROVAL');
  assert.deepEqual(await p.orders(), []);
  assert.equal((await p.approve(id, 2)).order.status, 'PLACED');
  assert.equal((await p.orders()).length, 1);

  // With asking turned off, an order that must be asked twice still waits for both taps.
  await send('PUT', '/api/assistants', p.web, { ask_first: false });
  const big = await p.ask(10);
  assert.equal(big.first.status, 'NEEDS_APPROVAL');
  assert.equal((await p.approve(big.id, 1)).order, null);
  assert.equal((await p.orders()).length, 1);
});

test('approvals belong to one person, and end when the assistant is disconnected', async () => {
  const p = await connected(), stranger = await connected();
  const { id } = await p.ask();
  assert.equal((await p.approve(id, 1, stranger.web)).status, 404);
  assert.equal(await p.decline(id, stranger.web), 404);
  assert.equal((await stranger.call('place_order', { confirmation_id: id })).error, 'invalid_confirmation');
  assert.equal((await stranger.call('track_order', { order_id: id })).error, 'not_found');
  const { assistants: [mine] } = await (await send('GET', '/api/assistants', p.web)).json() as any;
  assert.deepEqual(Object.keys(mine).sort(), ['created_at', 'expires_at', 'id', 'max_day', 'name', 'restaurants'], 'the token is shown only once');
  assert.equal((await send('DELETE', `/api/assistants/${mine.id}`, stranger.web)).status, 404);
  assert.equal((await p.waiting()).id, id);

  assert.equal((await send('DELETE', `/api/assistants/${mine.id}`, p.web)).status, 204);
  assert.equal((await post('/mcp', {}, p.token)).status, 401);
  assert.equal(await p.waiting(), null);
  assert.equal((await p.approve(id)).status, 404);
  assert.deepEqual(await p.orders(), []);
});

test('an assistant cannot flood the user with requests', async () => {
  const p = await connected();
  for (let i = 0; i < 10; i++) assert.equal((await p.ask()).first.status, 'NEEDS_APPROVAL');
  assert.equal((await p.ask()).first.error, 'slow_down');
});

test('contest and page tokens are never held, and contest tokens cannot manage assistants', async () => {
  const { call, token } = await mcp({});
  await call('add_to_cart', { dish_id: 'D0001' });
  assert.equal((await call('place_order', { confirmation_id: (await call('preview_order')).confirmation_id })).status, 'PLACED');
  const tools = async (t: string) => JSON.stringify((await (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, t)).json() as any).result);
  assert.doesNotMatch(await tools(token), /APPROVAL/);
  const p = await connected();
  assert.match(await tools(p.token), /NEEDS_APPROVAL/);
  assert.equal(await tools(p.web), await tools(token));
  assert.equal((await send('POST', '/api/assistants', token, { name: 'x' })).status, 403);
  assert.equal((await send('GET', '/api/approvals/events', token)).status, 403);
  const me = await (await send('GET', '/api/me', token)).json() as any;
  assert.deepEqual(Object.keys(me).sort(), ['address', 'allergens', 'budget', 'city', 'diet', 'email', 'id', 'lat', 'lng'], 'unchanged');
});

// Limits a person sets when connecting an assistant, in the spirit of payment allowances and open mandates.

test('an assistant\'s spending limit is checked before anyone is asked, and again at Approve', async () => {
  const p = await connected({}, { max_day: 400 });
  const { assistants: [a] } = await (await send('GET', '/api/assistants', p.web)).json() as any;
  assert.deepEqual([a.max_day, a.restaurants], [400, null]);
  const over = await p.ask(2); // 2 x ₹343
  assert.deepEqual([over.first.error, over.first.message], ['over_assistant_limit', '₹686 more would bring Laptop <b>AI</b> to ₹686 in 24 hours, above the ₹400 a day the user allows. Nothing was ordered.']);
  assert.equal(await p.waiting(), null, 'no request was made');
  await send('PUT', '/api/assistants', p.web, { ask_first: false });
  assert.equal((await p.ask(2)).first.error, 'over_assistant_limit', 'also when the person does not want to be asked');
  await send('PUT', '/api/assistants', p.web, { ask_first: true });

  const ok = await p.ask(1);
  assert.equal(ok.first.status, 'NEEDS_APPROVAL');
  const shown = await p.waiting();
  assert.equal(shown.limits.max_day, 400);
  await db.query(`UPDATE tokens SET max_day=300 WHERE token_id=$1`, [a.id]); // stands in for any limit that no longer holds
  const res = await p.approve(ok.id);
  assert.deepEqual([res.status, res.error], [403, 'over_assistant_limit']);
  assert.deepEqual(await p.orders(), []);
});

test('an assistant\'s limit is for a day, so many small orders cannot add up past it', async () => {
  const p = await connected({}, { max_day: 700 });
  await send('PUT', '/api/assistants', p.web, { ask_first: false });
  assert.equal((await p.ask(1)).first.status, 'PLACED'); // ₹343
  assert.equal((await p.ask(1)).first.status, 'PLACED'); // ₹686 in a day
  const third = await p.ask(1);
  assert.equal(third.first.error, 'over_assistant_limit', 'the red-team loop placed 8 of these');
  assert.match(third.first.message, /to ₹1,029 in 24 hours, above the ₹700 a day/);
  await p.call('cancel_order', { order_id: (await p.orders())[0].order_id });
  assert.equal((await p.ask(1)).first.status, 'PLACED', 'a cancelled order does not count');
});

test('an assistant never answers the second question itself, even when the person said not to ask', async () => {
  const p = await connected();
  await send('PUT', '/api/assistants', p.web, { ask_first: false });
  const big = await p.ask(7); // 7 x ₹343 = ₹2,401
  assert.equal(big.first.status, 'NEEDS_APPROVAL');
  assert.deepEqual(await p.orders(), []);
  assert.equal((await p.approve(big.id)).waiting.step, 2, 'the person is asked twice, on the page');
});

test('an assistant may cancel only orders it placed', async () => {
  const p = await connected();
  const mcpOfPerson = async (name: string, args: object) => {
    const { result } = await (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, p.web)).json() as any;
    return JSON.parse(result.content[0].text);
  };
  await mcpOfPerson('add_to_cart', { dish_id: 'D0001' });
  const mine = await mcpOfPerson('place_order', { confirmation_id: (await mcpOfPerson('preview_order', {})).confirmation_id });
  const refused = await p.call('cancel_order', { order_id: mine.order_id });
  assert.equal(refused.error, 'not_your_order');
  assert.equal((await p.orders())[0].status, 'PLACED');

  const theirs = await p.ask(1);
  await p.approve(theirs.id);
  const placed = (await p.orders()).find((o) => o.order_id !== mine.order_id);
  assert.equal((await p.call('cancel_order', { order_id: placed.order_id })).status, 'CANCELLED', 'its own order, approved on the page');
  assert.equal((await p.call('cancel_order', { order_id: placed.order_id })).error, 'already_cancelled');
  for (const bad of ['', 'a\u0000b', 'D0001']) assert.equal((await p.call('track_order', { order_id: bad })).error, 'not_found', JSON.stringify(bad));
});

test('an assistant can be kept to chosen restaurants', async () => {
  const p = await connected({}, { restaurants: ['r019', 'R019'] });
  assert.equal((await p.ask()).first.error, 'restaurant_not_allowed'); // the dosa is from R001
  const { assistants: [a] } = await (await send('GET', '/api/assistants', p.web)).json() as any;
  assert.deepEqual(a.restaurants, ['R019']);
  const q = await connected({}, { restaurants: ['R001'] });
  assert.equal((await q.ask()).first.status, 'NEEDS_APPROVAL');
});

test('an assistant\'s end date stops it everywhere', async () => {
  const until = new Date(Date.now() + 86_400_000).toISOString();
  const p = await connected({}, { until });
  const { assistants: [a] } = await (await send('GET', '/api/assistants', p.web)).json() as any;
  assert.equal(new Date(a.expires_at).toISOString(), until);
  const { id } = await p.ask();
  await db.query(`UPDATE tokens SET expires_at = now() - interval '1 second' WHERE token_id=$1`, [a.id]);
  assert.equal((await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, p.token)).status, 401);
  assert.equal(await p.waiting(), null);
  const res = await p.approve(id);
  assert.deepEqual([res.status, res.error], [409, 'assistant_expired']);
  assert.deepEqual(await p.orders(), []);

  const web = (await (await post('/api/signup', { email: 'limits@example.com', password: 'long enough', diet: 'veg', allergens: [], city: 'Pune' })).json() as any).token;
  for (const bad of [{ until: new Date(Date.now() - 1000).toISOString() }, { max_day: 0 }, { restaurants: ['DROP TABLE'] }, { restaurants: [] }])
    assert.equal((await send('POST', '/api/assistants', web, { name: 'x', ...bad })).status, 400, JSON.stringify(bad));
});

test('the same cart has the same fingerprint on the card and for the assistant', async () => {
  const p = await connected();
  const one = await p.ask(1), again = await p.ask(1), two = await p.ask(2);
  assert.match(one.first.fingerprint, /^[0-9A-F]{8}$/);
  assert.equal(one.first.fingerprint, again.first.fingerprint);
  assert.notEqual(two.first.fingerprint, one.first.fingerprint);
  assert.equal((await p.waiting()).fingerprint, two.first.fingerprint);
});

test('a refused order says what changed', async () => {
  const { call, token } = await mcp({ budget: 500 });
  const refused = async (change: () => Promise<unknown>) => {
    const { confirmation_id } = await call('preview_order');
    await change();
    const r = await call('place_order', { confirmation_id });
    assert.equal(r.error, 'cart_changed');
    return r.message.replace(' Call preview_order and ask the user again.', '');
  };
  const me = (body: object) => send('PUT', '/api/me', token, { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500, ...body });
  await call('add_to_cart', { dish_id: 'D0001' });
  assert.equal(await refused(() => call('add_to_cart', { dish_id: 'D0001', quantity: 3, mode: 'set' })), 'The order changed after the preview: Mysore Masala Dosa went from 1 to 3.');
  const other = pick((d) => d.restaurant_id === 'R001' && d.id !== 'D0001');
  assert.equal(await refused(() => call('add_to_cart', { dish_id: other.id })), `The order changed after the preview: ${other.name} was added.`);
  assert.equal(await refused(() => call('add_to_cart', { dish_id: other.id, quantity: 0, mode: 'set' })), `The order changed after the preview: ${other.name} was removed.`);
  assert.equal(await refused(() => me({ address: '12 MG Road' })), 'The order changed after the preview: the address changed from "City centre, Bengaluru" to "12 MG Road".');
  assert.equal(await refused(() => me({ address: '12 MG Road', budget: 900 })), 'The order changed after the preview: the budget changed from ₹500 to ₹900.');
});

test('what changed: prices, and previews saved in the old format', () => {
  const line = { dish_id: 'D1', name: 'Dosa', quantity: 1, unit_price: 100, line_total: 100 };
  const snap = (unit_price: number) => JSON.stringify({ items: [{ ...line, unit_price }], total: unit_price, address: 'A', lat: 1, lng: 2, budget: null });
  assert.equal(whatChanged(snap(100), snap(120)), 'The order changed after the preview: Dosa now costs ₹120, not ₹100.');
  assert.equal(whatChanged(JSON.stringify([[line], 100, 'A', 1, 2, null]), snap(100)), 'The cart, address or budget changed after the preview.');
});

test('every preview lists the checks the server ran', async () => {
  const { call } = await mcp({ diet: 'veg', allergens: ['peanut'], budget: 500 });
  await call('add_to_cart', { dish_id: 'D0001', quantity: 2 });
  const { checks } = await call('preview_order');
  assert.deepEqual(checks, [
    'Allergies: none of yours (peanut) is in any dish. This order contains none of the allergens we track.',
    'Diet: every dish is allowed for a vegetarian diet.',
    'Budget: ₹686 is above your ₹500, so you will be asked twice.',
    'Chaat Hub 1 is open and delivers in Bengaluru.',
    '₹686 is not above ₹2,000, so one yes is enough.',
    'This yes is good for 10 minutes, for this exact cart only.',
  ]);
  const p = await connected();
  await p.ask(7);
  assert.match((await p.waiting()).checks.join(' '), /₹2,401 is above ₹2,000, so you will be asked twice\./);
});
