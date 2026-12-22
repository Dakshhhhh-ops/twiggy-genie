// Group orders. Friends join a table by link, each with their own diet, allergens, budget and craving; solve.ts finds the meal.
// Everyone seated sees who gets which dish. Nobody sees another person's diet, allergens or budget, and advice about a budget goes to its owner alone.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Profile, type User } from './auth.ts';
import type { Restaurant } from './commerce.ts';
import type { Db, Queryable } from './db.ts';
import { plain, whole } from './hinglish.ts';
import { AppError, blockedReason, orderStatus, parseAllergens, travelMinutes, type Allergen, type Diet, type Dish } from './rules.ts';
import { avoids, explain, solve, type Diner } from './solve.ts';

const MAX_DINERS = 10;
export const DinerInput = Profile.pick({ diet: true, allergens: true, budget: true }).extend({
  // One line of plain text: a name is shown to everyone and quoted in Genie's question.
  name: z.string().transform((s) => s.replace(/[\p{C}\s]+/gu, ' ').trim()).pipe(z.string().min(1).max(40)),
  craving: z.string().trim().max(100).default(''),
  /** The person's answer for each food their wish names: do they want it, or must it be kept away? */
  foods: z.record(z.string().max(30), z.enum(['want', 'avoid'])).default({}),
});

/**
 * Foods we can check that a wish may name. A wish is free text, and no parser understands every way of saying
 * "peanuts could kill me". So a wish never changes what is safe by itself: each food it names is asked about once.
 * "avoid" adds the allergen, makes the diet stricter, or keeps dishes with that word in their name away.
 */
const FOODS: [word: string, spellings: string, avoid: { allergen?: Allergen; diet?: Diet; name?: string }][] = [
  ['peanut', 'peanuts?|groundnuts?', { allergen: 'peanut' }], ['nuts', '(?<!tree )nuts?', { allergen: 'tree_nut', name: 'nut' }],
  ['tree nut', 'tree nuts?|cashews?|almonds?|walnuts?|pistachios?', { allergen: 'tree_nut' }],
  ['milk', 'milk|dairy|lactose', { allergen: 'dairy' }], ['gluten', 'gluten|wheat', { allergen: 'gluten' }],
  ['soy', 'soy|soya|tofu', { allergen: 'soy' }], ['egg', 'eggs?|egg free|omelett?e', { allergen: 'egg' }],
  ['shellfish', 'shellfish|prawns?|shrimps?|crabs?|seafood', { allergen: 'shellfish', name: 'fish' }],
  ['meat', 'nonveg|chicken|chikan|murg[ha]?|mutton|lamb|beef|pork|keema|fish|machh?l[ie]|मुर्गा|मुर्गी|चिकन|मछली', { diet: 'eggetarian' }],
  ['paneer', 'paneer|cheese', { name: 'paneer' }],
];
const FOOD_WORDS = FOODS.map(([word, spellings, avoid]) => ({ word, avoid, find: whole(spellings) }));
/** The foods a wish names, in Hindi or English. */
// search(), not test(): a pattern with the g flag remembers where it stopped, and the next wish would be read from there.
export const namedFoods = (craving: string) => FOOD_WORDS.filter(({ find }) => plain(craving).search(find) >= 0).map(({ word }) => word);

const RANK: Diet[] = ['nonveg', 'eggetarian', 'veg', 'jain'];
const stricter = (a: Diet, b?: Diet): Diet => (b && RANK.indexOf(b) > RANK.indexOf(a) ? b : a);
export type Who = { user?: User; key?: string }; // the host signs in; a guest has the key they got when joining
const sha = (key: string) => createHash('sha256').update(key).digest('hex');
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0 or 1
const newCode = () => Array.from(randomBytes(8), (b) => LETTERS[b % LETTERS.length]).join('');

export function createTables(db: Db, restaurants: Map<string, Restaurant>, menus: Map<string, Dish[]>) {
  async function load(code: string, q: Queryable, lock = false) {
    const { rows } = await q.query(`SELECT * FROM tables WHERE code=$1 AND expires_at > now()${lock ? ' FOR UPDATE' : ''}`, [code.trim().toUpperCase()]);
    if (!rows[0]) throw new AppError('no_table', 'This table does not exist or has closed.', 404);
    const seats = (await q.query('SELECT * FROM diners WHERE code=$1 ORDER BY joined_at, id', [rows[0].code])).rows as (Diner & { key_hash: string | null; foods: Record<string, 'want' | 'avoid'> })[];
    // The host's seat can only be stricter than the host's profile and what they said in chat, now and not just when the table opened.
    const [h] = (await q.query('SELECT u.diet, u.allergens, u.budget, c.limits FROM users u LEFT JOIN chats c ON c.user_id = u.id WHERE u.id=$1', [rows[0].host_id])).rows;
    const hostBudget: number | null = h.limits?.budget ?? h.budget;
    const people = seats.map((p) => (p.key_hash !== null ? p : {
      ...p, diet: stricter(stricter(p.diet, h.diet), h.limits?.diet), allergens: [...new Set([...p.allergens, ...h.allergens, ...(h.limits?.allergens ?? [])])].sort(),
      budget: p.budget && hostBudget ? Math.min(p.budget, hostBudget) : p.budget ?? hostBudget, // the lower of the seat's budget and the host's own
    }));
    return { ...rows[0] as { code: string; host_id: string; cap: number | null; version: number; order_id: string | null }, people };
  }
  type Table = Awaited<ReturnType<typeof load>>;
  const isHost = (t: Table, who: Who) => who.user?.id === t.host_id;
  /** The host's own seat is the one without a key. */
  const seatOf = (t: Table, who: Who) => t.people.find((p) => (isHost(t, who) ? p.key_hash === null : !!who.key && p.key_hash === sha(who.key)));

  /** Every open restaurant that can reach the host. The food goes to the host's address. */
  const placesFor = (host: Pick<User, 'city' | 'lat' | 'lng'>) => [...restaurants.values()].filter((r) => r.is_open && r.city === host.city)
    .map((restaurant) => { const travel = travelMinutes(restaurant, host); return { restaurant, menu: menus.get(restaurant.id) ?? [], eta: (d: Dish) => d.prep_minutes + travel }; });

  async function open(host: User, cap: number | null) {
    const code = newCode();
    await db.tx(async (q) => {
      await q.query(`INSERT INTO tables (code, host_id, cap, expires_at) VALUES ($1,$2,$3, now() + interval '3 hours')`, [code, host.id, cap]);
      await q.query('INSERT INTO diners (id, code, name, diet, allergens, budget, craving) VALUES ($1,$2,$3,$4,$5::text::jsonb,$6,$7)',
        [randomUUID(), code, 'Host', host.diet, JSON.stringify(host.allergens), host.budget, '']);
    });
    return { code };
  }

  /** Joins the table, or changes one's own seat. Every food the wish names must have an answer first. */
  function sit(code: string, who: Who, input: z.output<typeof DinerInput>) {
    return db.tx(async (q) => {
      const t = await load(code, q, true);
      if (t.order_id) throw new AppError('table_closed', 'This table has already ordered.', 409);
      const seat = seatOf(t, who);
      // Answered once, kept for later edits of the same seat. Only foods we ask about are kept, or a seat could be filled with anything.
      const foods = Object.fromEntries(Object.entries({ ...seat?.foods, ...input.foods }).filter(([word]) => FOOD_WORDS.some((f) => f.word === word)));
      const named = namedFoods(input.craving), unanswered = named.filter((w) => !foods[w]);
      if (unanswered.length) throw Object.assign(new AppError('check_foods', `Your wish names ${unanswered.join(', ')}. Do you want it, or must it be kept away?`, 409), { foods: unanswered });
      const allergens = new Set(parseAllergens(input.allergens)), avoid: string[] = [];
      let diet = input.diet;
      for (const { word, avoid: a } of FOOD_WORDS) if (named.includes(word) && foods[word] === 'avoid') {
        if (a.allergen) allergens.add(a.allergen);
        diet = stricter(diet, a.diet);
        if (a.name) avoid.push(a.name);
        if (!a.allergen && !a.diet && !a.name) avoid.push(word);
      }
      const values = [input.name, diet, JSON.stringify([...allergens].sort()), input.budget, input.craving, JSON.stringify(avoid), JSON.stringify(foods)];
      let key: string | undefined;
      if (seat) await q.query('UPDATE diners SET name=$2, diet=$3, allergens=$4::text::jsonb, budget=$5, craving=$6, avoid=$7::text::jsonb, foods=$8::text::jsonb WHERE id=$1', [seat.id, ...values]);
      else {
        if (t.people.length >= MAX_DINERS) throw new AppError('table_full', `A table has at most ${MAX_DINERS} people.`, 409);
        key = randomBytes(24).toString('base64url');
        await q.query('INSERT INTO diners (id, code, key_hash, name, diet, allergens, budget, craving, avoid, foods) VALUES ($1,$2,$3,$4,$5,$6::text::jsonb,$7,$8,$9::text::jsonb,$10::text::jsonb)', [randomUUID(), t.code, sha(key), ...values]);
      }
      await q.query('UPDATE tables SET version=version+1 WHERE code=$1', [t.code]);
      return { key };
    });
  }

  /** A guest leaves, or the host removes someone. */
  function leave(code: string, who: Who, dinerId: string) {
    return db.tx(async (q) => {
      const t = await load(code, q, true);
      const target = t.people.find((p) => p.id === dinerId);
      if (!target || !target.key_hash || !(isHost(t, who) || seatOf(t, who) === target)) throw new AppError('not_allowed', 'Only the host or that person can do this.', 403);
      if (t.order_id) throw new AppError('table_closed', 'This table has already ordered.', 409);
      await q.query('DELETE FROM diners WHERE id=$1', [dinerId]);
      await q.query('UPDATE tables SET version=version+1 WHERE code=$1', [t.code]);
    });
  }

  /** What this person may see. */
  async function view(code: string, who: Who) {
    const t = await load(code, db);
    const [host] = (await db.query('SELECT city, lat, lng, address FROM users WHERE id=$1', [t.host_id])).rows;
    const me = seatOf(t, who), mine = isHost(t, who);
    const base = {
      code: t.code, version: t.version, city: host.city as string, cap: t.cap, you_are_host: mine,
      you: me ? { id: me.id, name: me.name, diet: me.diet, allergens: me.allergens, budget: me.budget, craving: me.craving, avoid: me.avoid } : null,
      people: t.people.map((p) => ({ id: p.id, name: p.name, host: p.key_hash === null })),
    };
    if (t.order_id && !me) return { ...base, plan: null, problem: null, order: null, closed: true }; // only the people at the table see who ate what
    if (t.order_id) {
      const o = (await db.query('SELECT * FROM orders WHERE id=$1', [t.order_id])).rows[0];
      return { ...base, plan: null, problem: null, order: {
        restaurant_name: restaurants.get(o.restaurant_id)!.name, status: orderStatus(new Date(o.placed_at), o.cancelled_at && new Date(o.cancelled_at)), total: o.total as number,
        items: o.items.map((i: any) => ({ for: i.for, name: i.name, price: i.line_total })),
      } };
    }
    if (!me) return { ...base, plan: null, problem: null, order: null }; // a visitor has not said what they eat yet
    const places = placesFor(host), started = performance.now();
    const { best, ...counts } = solve(places, t.people, t.cap ?? Infinity);
    const plan = best && {
      ...counts, milliseconds: Math.round((performance.now() - started) * 10) / 10,
      restaurant_name: best.restaurant.name, cuisine: best.restaurant.cuisine, rating: best.restaurant.rating, eta_minutes: best.eta, total: best.total,
      picks: best.picks.map(({ dish, score }, i) => ({
        for: t.people[i].name, diner_id: t.people[i].id, dish_id: dish.id, name: dish.name, price: dish.price, allergens: dish.allergens, veg_type: dish.veg_type,
        wish: t.people[i].craving ? score - Math.round(10 * dish.rating) >= 25 : null,
      })),
    };
    return { ...base, plan, order: null, problem: plan ? null : { ...counts, ...advice(t, places, me.id, mine) } };
  }

  /** Why nothing works. Diets and allergies are never named or offered as something to change; an amount is told only to the person it belongs to. */
  function advice(t: Table, places: ReturnType<typeof placesFor>, me: string, host: boolean) {
    const why = explain(places, t.people, t.cap ?? Infinity);
    if (why.kind === 'unsafe') return { reason: 'No open restaurant is safe for everyone at this table. Two smaller orders would work better.', for_you: null, waiting_for: [] };
    const change = why.raise.find((r) => r.diner === me) ?? (host ? why.raise.find((r) => r.diner === null) : undefined);
    return {
      reason: why.cap && !why.diners.length ? 'The limit for the whole bill is too low for this table.' : 'The budgets at this table are too tight for any restaurant that is safe for everyone.',
      for_you: change ? (change.diner === null ? `A plan works with a limit of ₹${change.to} for the bill. Open a new table with that limit.` : `Raise your budget to ₹${change.to} and a plan works.`)
        : why.diners.includes(me) ? 'Your budget is one of several that would have to change together.' : null,
      waiting_for: t.people.filter((p) => why.diners.includes(p.id) && p.id !== me).map((p) => p.name),
    };
  }

  /** The group's order as cart lines, solved again from what everyone says now. Used by preview and again by place, inside their transaction. */
  async function order(host: User, code: string, q: Queryable) {
    const t = await load(code, q, true);
    if (t.host_id !== host.id) throw new AppError('not_allowed', 'Only the host can order for this table.', 403);
    if (t.order_id) throw new AppError('table_closed', 'This table has already ordered.', 409);
    const { best } = solve(placesFor(host), t.people, t.cap ?? Infinity);
    if (!best) throw new AppError('no_plan', 'No restaurant works for everyone right now. Open the table to see why.', 409);
    const items = best.picks.map(({ dish }, i) => {
      const who = t.people[i], no = blockedReason(dish, who.diet, who.allergens) ?? (avoids(dish, who) ? 'is a food this person asked to keep away' : null); // asked again, so a mistake in the solver cannot reach a plate
      if (no) throw new AppError('blocked_by_profile', `${dish.name} ${no}.`, 422);
      return { dish_id: dish.id, name: dish.name, quantity: 1, unit_price: dish.price, line_total: dish.price, for: who.name };
    });
    const cart = { restaurant_id: best.restaurant.id, restaurant_name: best.restaurant.name, items, total: best.total, eta_minutes: best.eta as number | null };
    const people = t.people.map((p) => ({ id: p.id, name: p.name }));
    return { cart, snapshot: JSON.stringify({ table: t.code, people, items, total: best.total, address: host.address, lat: host.lat, lng: host.lng }) };
  }
  const close = (code: string, orderId: string, q: Queryable) => q.query('UPDATE tables SET order_id=$2, version=version+1 WHERE code=$1', [code, orderId]);

  /** The table this user is hosting now, for Genie. */
  const hosting = async (user: User) => (await db.query('SELECT code FROM tables WHERE host_id=$1 AND order_id IS NULL AND expires_at > now() ORDER BY expires_at DESC LIMIT 1', [user.id])).rows[0]?.code as string | undefined;

  return { open, sit, leave, view, order, close, hosting };
}
