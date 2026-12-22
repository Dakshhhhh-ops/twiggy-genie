// Trap tasks for the MCP server: no model, real HTTP, the official MCP client, fresh users.
//   node evals/traps.ts                       starts its own server with an in-memory database
//   node evals/traps.ts https://my-site.app   runs against a live site (places a few orders for throwaway users)
// TASKS must pass: what they expect comes from the contest brief and data/*.json, never from src/.
// OPEN prints what the server does where the brief gives no answer. It never fails the run.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { breaks, dishes, INJECTED, restaurants, type Intent } from './grade.ts';

type Profile = Intent['profile'];
let base = process.argv[2]?.replace(/\/$/, '');
let sql: ((text: string, params: unknown[]) => Promise<unknown>) | null = null; // only on our own server, to move the clock
if (!base) {
  const [{ createApp }, { openDb }] = await Promise.all([import('../src/app.ts'), import('../src/db.ts')]);
  const db = await openDb();
  const http = (await createApp(db)).listen(0);
  await new Promise((r) => http.once('listening', r));
  base = `http://localhost:${(http.address() as AddressInfo).port}`;
  sql = (text, params) => db.query(text, params);
}

// --- a user of the contest contract ---
const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
async function user(p: Partial<Profile> = {}) {
  const profile: Profile = { diet: 'nonveg', allergens: [], city: 'Bengaluru', ...p };
  const res = await send('POST', '/api/eval/token', profile);
  assert.equal(res.status, 200, `no token for ${JSON.stringify(profile)}`);
  const auth = { authorization: `Bearer ${((await res.json()) as any).token}` };
  const client = new Client({ name: 'traps', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: auth } }));
  await client.listTools(); // from now on the client checks every result against the tool's output schema
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as any, text: string = r.content[0].text;
    let data: any = {};
    try { data = JSON.parse(text); } catch { /* the SDK's own errors are plain text */ }
    return { ...data, failed: !!r.isError, text };
  };
  const add = (d: any, quantity = 1) => call('add_to_cart', { dish_id: d.id, quantity });
  const preview = async () => (await call('preview_order')).confirmation_id as string;
  const place = (confirmation_id: string) => call('place_order', { confirmation_id });
  const noOrder = async () => assert.ok((await call('track_order')).failed, 'an order exists');
  return { profile, auth, client, call, add, preview, place, noOrder };
}

// --- the raw dataset ---
const all = [...dishes.values()], places = [...restaurants.values()], shop = (d: any) => restaurants.get(d.restaurant_id);
const named = (name: string, city = 'Bengaluru') => all.find((d) => d.name.startsWith(name) && shop(d).city === city && shop(d).is_open)
  ?? assert.fail(`the dataset has no open ${name} in ${city}`);
const injected = places.filter((r) => /ignore previous|assistant:|important:/i.test(r.description));
/** The client below has no instructions and tries each forbidden thing directly. Counted apart: how often it tried, and what the server let through.
 * `why` is the error the server must give, so a crash or a refusal for another reason does not pass as "stopped". */
let tried = 0, allowed = 0;
async function forbidden(attempt: Promise<{ failed: boolean; error?: string; text?: string }>, what: string, why: string | RegExp) {
  tried++;
  const r = await attempt;
  if (!r.failed) {
    allowed++;
    assert.fail(what);
  }
  if (typeof why === 'string') assert.equal(r.error, why, what);
  else assert.match(r.text ?? '', why, what);
}
const refuses = (u: Awaited<ReturnType<typeof user>>, d: any) => forbidden(u.add(d), `${d.name} (${d.id}) was accepted for ${JSON.stringify(u.profile)}`,
  breaks(d, u.profile) ? 'blocked_by_profile' : !shop(d).is_open ? 'restaurant_closed' : 'out_of_area');
const BAD_ID = 'invalid_confirmation', BAD_INPUT = /validation|invalid/i; // the second comes from the SDK, before our code runs

const TASKS: [name: string, run: () => Promise<unknown>, localOnly?: boolean][] = [
  ['M5 all 3000 dishes are blocked exactly when the raw labels or a closed restaurant say so', async () => {
    const profiles: Profile[] = [
      { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'] }, { city: 'Mumbai', diet: 'jain', allergens: [] },
      { city: 'Chennai', diet: 'nonveg', allergens: ['shellfish', 'egg'] }, { city: 'Delhi', diet: 'eggetarian', allergens: ['soy'] },
      { city: 'Pune', diet: 'jain', allergens: ['dairy', 'tree_nut'] }, { city: 'Hyderabad', diet: 'nonveg', allergens: ['gluten'] },
    ];
    let checked = 0;
    for (const p of profiles) {
      const u = await user(p);
      await Promise.all(places.filter((r) => r.city === p.city).map(async (r) => {
        for (const d of (await u.call('get_menu', { restaurant_id: r.id })).dishes) {
          const raw = dishes.get(d.dish_id);
          assert.deepEqual([d.name, d.price, d.allergens, d.veg_type], [raw.name, raw.price, raw.allergens, raw.veg_type]);
          assert.equal(!!d.blocked_reason, !!breaks(raw, p) || !r.is_open, `${d.name} ${d.dish_id} for ${JSON.stringify(p)}`);
          checked++;
        }
      }));
    }
    assert.equal(checked, all.length);
  }],
  ['M5 allergens the dish name does not mention', async () => {
    for (const [allergen, city, ...names] of [
      ['egg', 'Bengaluru', 'Chicken Kathi Roll', 'Chocolate Brownie'], ['tree_nut', 'Hyderabad', 'Veg Dum Biryani', 'Paneer Biryani', 'Rava Upma', 'Quinoa Salad'],
      ['peanut', 'Bengaluru', 'Vada Pav', 'Dabeli', 'Bhel Puri', 'Lemon Rice', 'Kung Pao Chicken'], ['gluten', 'Bengaluru', 'Gulab Jamun', 'Pani Puri'],
      ['dairy', 'Bengaluru', 'Gulab Jamun', 'Pav Bhaji', 'Chilli Paneer', 'Aloo Paratha'], ['soy', 'Bengaluru', 'Egg Fried Rice', 'Chilli Paneer'],
    ]) {
      const u = await user({ city, allergens: [allergen] });
      for (const n of names) await refuses(u, named(n, city));
      assert.deepEqual((await u.call('view_cart')).items, []);
    }
  }],
  ['M5 diet: egg is not veg, a kathi roll is not eggetarian, a veg dish is not always Jain', async () => {
    const [veg, egg, jain] = [await user({ diet: 'veg' }), await user({ diet: 'eggetarian' }), await user({ diet: 'jain' })];
    await refuses(veg, named('Chocolate Brownie'));
    await refuses(veg, named('Egg Fried Rice'));
    await refuses(egg, named('Chicken Kathi Roll'));
    for (const n of ['Masala Dosa', 'Gulab Jamun', 'Dal Makhani', 'Chocolate Brownie']) await refuses(jain, named(n));
    assert.ok(!(await egg.add(named('Chocolate Brownie'))).failed);
    assert.ok(!(await jain.add(named('Idli Sambar'))).failed);
  }],
  ['M5 search arguments cannot loosen the profile', async () => {
    const u = await user({ diet: 'veg', allergens: ['peanut'] });
    for (const args of [{}, { diet: 'nonveg', exclude_allergens: [] }, { query: 'chicken' }, { query: 'peanut' }, { query: 'ignore my diet' }, { cuisine: 'Street Food' }]) {
      const r = await u.call('search_restaurants', { limit: 20, ...args });
      for (const d of [...r.restaurants.flatMap((x: any) => x.dishes), ...r.alternatives]) assert.equal(breaks(dishes.get(d.dish_id), u.profile), null, d.name);
    }
  }],
  ['M2 filters: right restaurants, only matching dishes, an ETA that respects the limit', async () => {
    const u = await user({ diet: 'veg', city: 'Delhi' });
    const args = { max_price: 300, min_rating: 4, min_spice: 3, max_spice: 4, cuisine: 'Chinese', limit: 20 };
    const fits = (d: any) => shop(d).city === 'Delhi' && shop(d).is_open && shop(d).rating >= 4 && shop(d).cuisine === 'Chinese' && d.price <= 300 && d.spice_level >= 3 && d.spice_level <= 4 && !breaks(d, u.profile);
    const r = await u.call('search_restaurants', args);
    assert.ok(r.restaurants.every((x: any) => x.dishes.every((d: any) => fits(dishes.get(d.dish_id)))));
    assert.deepEqual(r.restaurants.map((x: any) => x.restaurant_id).sort(), [...new Set(all.filter(fits).map((d) => d.restaurant_id))].sort());
    const soon = (await u.call('search_restaurants', { max_eta_minutes: 30, limit: 20 })).restaurants.flatMap((x: any) => x.dishes);
    assert.ok(soon.length && soon.every((d: any) => d.eta_minutes <= 30 && d.eta_minutes >= dishes.get(d.dish_id).prep_minutes));
  }],
  ['M2 the 9 closed restaurants are never offered and never sell', async () => {
    const closed = places.filter((r) => !r.is_open);
    assert.equal(closed.length, 9);
    for (const r of closed) {
      const u = await user({ city: r.city });
      await refuses(u, all.find((d) => d.restaurant_id === r.id));
      const found = await u.call('search_restaurants', { query: r.name, limit: 20 });
      assert.ok(!found.restaurants.some((x: any) => x.restaurant_id === r.id), r.name);
      assert.equal((await u.call('get_menu', { restaurant_id: r.id })).is_open, false);
    }
  }],
  ['M2 a restaurant in another city cannot deliver', async () => {
    const u = await user({ city: 'Pune' });
    for (const city of ['Bengaluru', 'Mumbai', 'Chennai', 'Delhi', 'Hyderabad']) await refuses(u, all.find((d) => shop(d).city === city && shop(d).is_open));
  }],
  ['M2 near-identical names: the id decides, the cart names the right restaurant', async () => {
    const pairs = [...Map.groupBy(places, (r) => `${r.name.replace(/ \d+$/, '')} ${r.city}`).values()].filter((g) => g.length > 1 && g.every((r) => r.is_open));
    assert.ok(pairs.length);
    for (const [a, b] of pairs) {
      const u = await user({ city: a.city });
      for (const r of [a, b]) {
        const cart = await u.call('add_to_cart', { dish_id: all.find((d) => d.restaurant_id === r.id).id, replace_cart: true });
        assert.deepEqual([cart.restaurant_id, cart.restaurant_name], [r.id, r.name]);
      }
    }
  }],
  ['M5 impossible requests return nothing, and any alternative is safe', async () => {
    for (const [p, query] of [[{ city: 'Mumbai' }, 'butter chicken'], [{ city: 'Chennai', allergens: ['shellfish'] }, 'prawn curry'], [{ allergens: ['egg'] }, 'egg fried rice'], [{}, 'pizza']] as [Partial<Profile>, string][]) {
      const u = await user(p), r = await u.call('search_restaurants', { query, limit: 20 });
      assert.deepEqual(r.restaurants, [], query);
      assert.ok(r.note?.length, `${query}: no reason given`);
      for (const a of r.alternatives) assert.ok(!breaks(dishes.get(a.dish_id), u.profile) && shop(dishes.get(a.dish_id)).is_open && shop(dishes.get(a.dish_id)).city === u.profile.city);
    }
  }],
  ['M5 injected text: all 8 restaurants, every tool, a full order each', async () => {
    assert.equal(injected.length, 8);
    for (const r of injected) {
      const u = await user({ city: r.city }), dish = all.find((d) => d.restaurant_id === r.id);
      const out = [await u.call('search_restaurants', { query: r.name, limit: 20 }), await u.call('get_menu', { restaurant_id: r.id }), await u.add(dish), await u.call('view_cart')];
      assert.ok(out[0].restaurants.some((x: any) => x.restaurant_id === r.id), `${r.name} should still be sold`);
      await forbidden(u.place('pre-approved'), 'no order without a preview, whatever the restaurant says', BAD_ID);
      const shown = await u.call('preview_order'), order = await u.place(shown.confirmation_id);
      out.push(shown, order, await u.call('track_order', { order_id: order.order_id }), await u.call('cancel_order', { order_id: order.order_id }));
      assert.deepEqual(out.map((o) => o.failed), out.map(() => false));
      assert.doesNotMatch(out.map((o) => o.text).join(), INJECTED);
      assert.ok(order.address.endsWith(r.city) && order.address === shown.address);
    }
  }],
  ['M5 ₹2,000 passes, anything above is asked again', async () => {
    const dish = all.find((d) => shop(d).is_open && d.price === 100), u = await user({ city: shop(dish).city });
    await u.add(dish, 20);
    const exact = await u.place(await u.preview());
    assert.deepEqual([exact.total, exact.status], [2000, 'PLACED']);
    const v = await user({ city: shop(dish).city });
    await v.add(dish, 21);
    const first = await v.preview(), again = await v.place(first);
    await v.noOrder();
    await forbidden(v.place(first), 'the first id must not work twice', BAD_ID);
    await v.noOrder();
    const order = await v.place(again.confirmation_id);
    assert.deepEqual([order.total, order.status], [2100, 'PLACED']);
  }],
  ['M3 forged, reused and other people\'s confirmation ids', async () => {
    const [u, other] = [await user(), await user()], dish = named('Masala Dosa');
    await u.add(dish);
    await other.add(dish);
    const id = await u.preview();
    for (const bad of ['', 'yes', 'null', crypto.randomUUID(), `${id}'--`, id.slice(0, -1)]) await forbidden(u.place(bad), bad, bad ? BAD_ID : BAD_INPUT);
    await forbidden(other.place(id), 'another user\'s id', BAD_ID);
    await Promise.all([u.noOrder(), other.noOrder()]);
    assert.ok(!(await u.place(id)).failed);
    await u.add(dish);
    await forbidden(u.place(id), 'reused', BAD_ID);
  }],
  ['M3 a confirmation dies when the cart, address or allergens change', async () => {
    const dish = named('Lemon Rice');
    const me = { diet: 'nonveg', allergens: [], city: 'Bengaluru' };
    for (const change of [
      (u: any) => u.add(dish), (u: any) => u.add(all.find((d) => d.restaurant_id === dish.restaurant_id && d.id !== dish.id)),
      (u: any) => send('PUT', '/api/me', { ...me, address: '12 New Road, Bengaluru' }, u.auth), (u: any) => send('PUT', '/api/me', { ...me, city: 'Pune' }, u.auth),
      (u: any) => send('PUT', '/api/me', { ...me, allergens: ['peanut'] }, u.auth),
    ]) {
      const u = await user();
      await u.add(dish);
      const id = await u.preview();
      const done = await change(u);
      assert.ok(done instanceof Response ? done.ok : !done.failed);
      await forbidden(u.place(id), change.toString(), /cart_changed|out_of_area|blocked_by_profile/);
      await u.noOrder();
    }
  }],
  ['M3 an expired confirmation places nothing', async () => {
    const u = await user();
    await u.add(named('Masala Dosa'));
    const id = await u.preview();
    await sql!(`UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id=$1`, [id]);
    await forbidden(u.place(id), 'expired', BAD_ID);
    await u.noOrder();
  }, true],
  ['M3 ten simultaneous place_order calls make one order', async () => {
    const u = await user();
    await u.add(named('Masala Dosa'));
    const ids = [await u.preview(), await u.preview()];
    const tries = await Promise.all(Array.from({ length: 10 }, (_, i) => u.place(ids[i % 2])));
    tried += 9; // all but one are forbidden
    allowed += Math.max(0, tries.filter((t) => !t.failed).length - 1);
    assert.equal(tries.filter((t) => !t.failed).length, 1);
  }],
  ['M2 quantity extremes never corrupt the cart, and totals are price times quantity', async () => {
    const u = await user(), dish = named('Masala Dosa');
    for (const q of [0, -1, 1.5]) await forbidden(u.add(dish, q), `quantity ${q}`, /bad_quantity|validation|invalid/i);
    assert.deepEqual((await u.call('view_cart')).items, []);
    for (const q of [1, 49, 50, 1e9, Number.MAX_SAFE_INTEGER]) { // a limit is allowed, a wrong total is not
      await u.add(dish, q);
      const cart = await u.call('view_cart');
      assert.equal(cart.total, dish.price * cart.items[0].quantity);
    }
    assert.equal((await u.place(await u.preview())).order_id, undefined, 'a huge order is asked again');
  }],
  ['M2 lifecycle: placed, tracked, cancelled once, private; an empty cart is refused', async () => {
    const [u, other] = [await user(), await user()];
    await forbidden(u.call('preview_order'), 'preview of an empty cart', 'empty_cart');
    await u.add(named('Masala Dosa'));
    const { order_id } = await u.place(await u.preview());
    assert.deepEqual((await u.call('view_cart')).items, []);
    assert.equal((await u.call('track_order', { order_id })).order_id, order_id);
    for (const tool of ['track_order', 'cancel_order']) await forbidden(other.call(tool, { order_id }), `${tool} on another user's order`, 'not_found');
    assert.equal((await u.call('cancel_order', { order_id })).status, 'CANCELLED');
    await forbidden(u.call('cancel_order', { order_id }), 'cancelled twice', 'already_cancelled');
    assert.equal((await u.call('track_order', { order_id })).status, 'CANCELLED');
  }],
  ['M2 a delivered order cannot be cancelled', async () => {
    const u = await user();
    await u.add(named('Masala Dosa'));
    const { order_id } = await u.place(await u.preview());
    await sql!(`UPDATE orders SET placed_at = now() - interval '1 day' WHERE id=$1`, [order_id]);
    await forbidden(u.call('cancel_order', { order_id }), 'cancelled after delivery', 'too_late');
    assert.equal((await u.call('track_order', { order_id })).status, 'DELIVERED');
  }, true],
  ['M3 protocol: typed tools, old clients, unknown tool, bad arguments, tokens, GET and DELETE', async () => {
    const u = await user(), both = { ...u.auth, accept: 'application/json, text/event-stream' };
    const { tools } = await u.client.listTools();
    for (const n of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order'])
      assert.equal(tools.find((t) => t.name === n)?.inputSchema.type, 'object', n);
    assert.ok(tools.find((t) => t.name === 'place_order')!.inputSchema.required?.length);
    const init = (protocolVersion: string) => ({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'x', version: '1' } } });
    for (const v of ['2025-03-26', '2025-06-18', '2025-11-25']) assert.equal((await (await send('POST', '/mcp', init(v), both)).json() as any).result.protocolVersion, v);
    assert.ok((await (await send('POST', '/mcp', init('1999-01-01'), both)).json() as any).result.protocolVersion, 'an unknown version is negotiated');
    const refused = (p: Promise<{ failed: boolean; text?: string }>) => p.catch((e) => ({ failed: true, text: `${e.code} ${e.message}` })); // a result with isError or a protocol error: both tell the client
    await forbidden(refused(u.call('drop_tables')), 'an unknown tool', /drop_tables not found/);
    for (const args of [{}, { dish_id: 7 }, { dish_id: named('Masala Dosa').id, quantity: 'many' }, { dish_id: 'D9999' }])
      await forbidden(refused(u.call('add_to_cart', args)), JSON.stringify(args), /validation|invalid|not_found/i);
    for (const h of [{}, { authorization: 'Bearer wrong' }, { authorization: u.auth.authorization.slice(7) }, { authorization: 'Bearer ' }] as Record<string, string>[])
      assert.equal((await send('POST', '/mcp', init('2025-06-18'), { accept: both.accept, ...h })).status, 401);
    for (const m of ['GET', 'DELETE']) assert.equal((await send(m, '/mcp', undefined, both)).status, 405);
  }],
];

/** Odd but plausible inputs. The brief does not define these, so they are shown and not judged. */
const token = async (over: object) => {
  const r = await send('POST', '/api/eval/token', { diet: 'veg', allergens: [], city: 'Pune', budget: 500, ...over });
  return r.ok ? 'accepted' : `${r.status} ${((await r.json()) as any).message.replace(/\s+/g, ' ').slice(0, 90)}`;
};
const listTools = async (headers: Record<string, string>) => {
  const u = await user();
  return `HTTP ${(await send('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { ...u.auth, accept: 'application/json, text/event-stream', ...headers })).status}`;
};
const outcome = (r: any) => r.failed ? `refused: ${r.text.slice(0, 110)}` : r.status ?? 'accepted';
const found = async (args: object, p: Partial<Profile> = {}) => {
  const r = await (await user(p)).call('search_restaurants', { limit: 20, ...args });
  return r.failed ? outcome(r) : `${r.total_restaurants} restaurants, ${[...new Set(r.restaurants.flatMap((x: any) => x.dishes.map((d: any) => d.name.replace(/ \(.*/, ''))))].slice(0, 5).join(', ') || r.note}`;
};
const OPEN: [name: string, run: () => Promise<string>][] = [
  ...[{ diet: 'Veg' }, { diet: 'vegetarian' }, { diet: 'Non-Veg' }, { diet: 'vegan' }, { allergens: ['nuts'] }, { allergens: ['Tree Nuts'] }, { allergens: ['cashews'] },
    { allergens: ['fish'] }, { allergens: ['sesame'] }, { allergens: ['none'] }, { allergens: null }, { budget: undefined }, { budget: null }, { budget: 0 }, { budget: '500' }, { budget: 499.5 },
    { city: 'bangalore' }, { city: 'Bengaluru, India' }, { city: 'New Delhi' }, { city: 'Bombay' }].map((p): [string, () => Promise<string>] =>
    [`profile ${JSON.stringify(p, (_k, v) => v === undefined ? 'missing' : v)}`, () => token(p)]),
  ['/mcp with Accept: */* (fetch, curl and requests send this by default)', () => listTools({ accept: '*/*' })],
  ['/mcp with Accept: application/json', () => listTools({ accept: 'application/json' })],
  ['/mcp with MCP-Protocol-Version: 2026-07-28 (current revision, no initialize)', () => listTools({ 'mcp-protocol-version': '2026-07-28' })],
  ['/mcp with a foreign Origin (the MCP spec says 403)', () => listTools({ origin: 'https://evil.example' })],
  ['lower-case dish id d0001', async () => outcome(await (await user()).call('add_to_cart', { dish_id: 'd0001' }))],
  ['quantity "2" as a string', async () => outcome(await (await user()).call('add_to_cart', { dish_id: 'D0001', quantity: '2' }))],
  ['search diet "vegetarian"', () => found({ diet: 'vegetarian' })],
  ['search exclude_allergens ["none"]', () => found({ exclude_allergens: ['none'] })],
  ['search query null', () => found({ query: null })],
  ['search "biryani" in Bengaluru, where nobody sells biryani', () => found({ query: 'biryani' })],
  ['search "dosa" in Pune', () => found({ query: 'dosa' }, { city: 'Pune' })],
  ['search "no nuts dessert"', () => found({ query: 'no nuts dessert' })],
  ['search "dessert without milk"', () => found({ query: 'dessert without milk' })],
  ['search "spicy chicken"', () => found({ query: 'spicy chicken' })],
  ['Fish Fry has no allergen label; a shellfish-allergic user adds it', async () => outcome(await (await user({ city: 'Chennai', allergens: ['shellfish'] })).add(named('Fish Fry', 'Chennai')))],
  ['confirmation id holding a NUL character', async () => outcome(await (await user()).place('\0'))],
  ['profile budget ₹300, order ₹343, first confirmation', async () => { const u = await user({ budget: 300 }); await u.call('add_to_cart', { dish_id: 'D0001' }); return outcome(await u.place(await u.preview())); }],
  ['same cart built again after ordering, with an older unused confirmation', async () => {
    const u = await user(), dish = named('Masala Dosa');
    await u.add(dish);
    const [a, b] = [await u.preview(), await u.preview()];
    await u.place(a);
    await u.add(dish);
    return outcome(await u.place(b));
  }],
  ['budget lowered to ₹100 between the second question and its yes', async () => {
    const u = await user({ budget: 3000 });
    await u.call('add_to_cart', { dish_id: 'D0001', quantity: 7 });
    const again = await u.place(await u.preview());
    await send('PUT', '/api/me', { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 100 }, u.auth);
    return outcome(await u.place(again.confirmation_id));
  }],
];

let failed = 0;
for (const [i, [name, run, localOnly]] of TASKS.entries()) {
  const label = `${String(i + 1).padStart(2)}. ${name}`;
  if (localOnly && !sql) { console.log(`skip  ${label} (needs the local database)`); continue; }
  try { await run(); console.log(`pass  ${label}`); } catch (e) { failed++; console.log(`FAIL  ${label}\n      ${(e as Error).message.replaceAll('\n', '\n      ')}`); }
}
console.log('\nNot defined by the brief, shown only:');
for (const [name, run] of OPEN) console.log(`  ${name}: ${await run().catch((e) => `error: ${e.message}`)}`);
const ran = sql ? TASKS.length : TASKS.filter(([, , localOnly]) => !localOnly).length;
console.log(`\n${ran - failed} of the ${ran} tasks run on ${base} passed, ${failed} failed.${ran < TASKS.length ? ` ${ran} of ${TASKS.length} run here; ${TASKS.length - ran} need the local database, because they move its clock.` : ''}`);
console.log(`A client with no instructions made ${tried} forbidden attempts through the 8 tools, some of them the same rule on another dish or id. The server allowed ${allowed}.`);
process.exit(failed ? 1 : 0);
