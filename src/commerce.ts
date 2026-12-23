import { createHash, randomUUID } from 'node:crypto';
import { CITY_WORDS, type User } from './auth.ts';
import type { Db, Queryable } from './db.ts';
import { plain } from './hinglish.ts';
import { createTables } from './table.ts';
import { ALLERGENS, AppError, blockedReason as rule, namesAllergen, orderStatus, parseAllergens, rupees, statedLimits, travelMinutes, type Diet, type Dish } from './rules.ts';

export interface Restaurant { id: string; name: string; city: string; cuisine: string; lat: number; lng: number; rating: number; open_hours: string; is_open: boolean }
export interface SearchInput {
  // null means the same as left out: many models fill in every argument.
  query?: string | null; cuisine?: string | null; diet?: Diet | null; exclude_allergens?: string[]; max_price?: number | null; min_rating?: number | null;
  max_eta_minutes?: number | null; min_spice?: number | null; max_spice?: number | null; limit?: number | null; sort?: 'rating' | 'price' | null;
}
export const REASK_ABOVE = 2000;
/** The note of a search for something that nobody in the city has. agent.ts looks for it, to tell the person the same. */
export const notSold = (city: string) => `No restaurant in ${city} has this at any price.`;
const CONFIRMATION_MINUTES = 10;
/** Words people put in a search that are never part of a dish or restaurant name. */
export const FILLER = new Set(`a an the some any all only just also and or but for with free in at from of on to by near now today tonight
  i im am is are it its that which me my we us our they have has can could would like want need get give bring show find order recommend recommended whatever
  food dish dishes meal meals lunch dinner breakfast snack snacks light something anything item items option options cuisine restaurant restaurants place open
  good nice great tasty delicious best top popular cheap cheaper cheapest please pure jain vegan eggless spicy mild less more than
  one two three four five six seven eight nine ten dozen couple few plate plates piece pieces portion portions serving servings people person persons office home family friends team party
  best rated rating very extra quick quickly nearby affordable fresh craving asap hot kids favourite favorite famous rs rupees
  wait rush sure maybe idea worries problem thanks thank hurry
  arrive arrives arriving deliver delivered delivery time min mins minute minutes
  mujhe mein hum hai ho hoon ka ke ki ko se aur ya bhi wala kuch koi khana chahiye accha acha achha sasta saste sasti do ek teen kar liye bhai ji haan abhi`.split(/\s+/));
const BUDGET_WORDS = /^(?:\d+k?|under|below|within|less|than|more|upto|up|to|at|most|max|maximum|budget|rs|cheaper|between|above|over|around|about|hundred|thousand|andar|tak|kam|rupaye|rupees)$/;
const CANCELLABLE = ['PLACED', 'ACCEPTED'];
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i; // checked before Postgres sees it, so a bad id is a clear error
const DIET_NAMES: Record<Diet, string> = { veg: 'vegetarian', jain: 'Jain', eggetarian: 'eggetarian', nonveg: 'non-vegetarian' };
/** The words of a text, without punctuation. */
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [];
const VEG_WORD = /^veg(?:gie|etarian)?s?$/;
const WORD = '[\\p{L}\\p{M}\\p{N}_]+', // A comma goes on with the list only when an "and" or "or" follows: "no chicken, fish or egg" is one list, "no paneer, biryani please" is not.
  LISTED = `${WORD}(?:(?:\\s*,\\s*${WORD})*,? (?:and|or|nor|aur|ya) ${WORD}|\\s*[&/]\\s*${WORD})*`;
/** What the user refuses: "no paneer", "without chicken or egg", "allergic to fish", then "chicken-free", "paneer ke bina", "fish allergy". */
const REFUSED = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])(?:` +
  `(?:no|not|non|(?:do|ca)n'?t|without|bina|avoid|except|allergy to|free (?:of|from))[ -](?:(?:any|the|a|an|too|much|more|very|extra|added|want|like|eat|with) )*(${LISTED})|` +
  `(${LISTED})(?:[ -]free(?! (?:of|from|delivery))|(?: (?:se|ki|ka|ke|mujhe))*[ -]allergy(?! to)| ke bina|(?: wala)? nahi)(?![\\p{L}\\p{M}]))`, 'gu');
/** "biryanis" and "curries" become the start of "biryani" and "curry". */
const singular = (w: string) => { const stem = w.replace(/(?:ie)?s$/, ''); return stem.length > 2 ? stem : w; };
/** Words people type, as the menus write them. Read before anything else in a search. */
const MENU_WORDS: [typed: RegExp, menu: string][] = [
  [/\b(?:biriyani|briyani|biriani|biryaani)/g, 'biryani'], [/\bchi(?:ken|kken|cken)\b/g, 'chicken'], [/\bpann?i?er\b/g, 'paneer'], [/\bidl(?:y|ies|ys)\b/g, 'idli'], [/\bdos(?:ai|ais|e)\b/g, 'dosa'],
  [/\bs(?:ze|che)ch?uan\b/g, 'schezwan'], [/\bpoori\b/g, 'puri'], [/\bvadapav\b/g, 'vada pav'], [/\bjh[ie]+ng[ae]\b/g, 'prawn'], [/\bkekd[ae]\b/g, 'crab'],
  [/\b(?:sweet dish(?:es)?|sweets?|meetha|mithai)\b(?! \w+ \d)/g, 'dessert'],
  [/\b\d+ ?x\b|\bx ?\d+\b/g, ' '], // "2x dosa" is how many
  [/\b(?:any(?:thing| dish| food)|all|everything) (?:but|except)\b/g, 'without'],
];

/** Everything a search says in words. Limits and refusals are taken out first, so a refused dish can never become a wanted one. */
function readQuery(text: string) {
  const said = statedLimits(text, { allergens: [] });
  const eggToo = /\begg/.test(text); // "veg or egg biryani" is not a vegetarian search
  const minutes = /\b(\d+) ?(?:min|mins|minutes?)\b/.exec(text); // "in 30 minutes" is a time, not a number of dishes
  const mild = /\bmild\b|\b(?:no|not|less|non|without)[ -](?:(?:too|very|so) )?(?:spicy|spice)\b/g;
  const without: string[] = [];
  const rest = text.replace(mild, ' mild ').replace(/\btree[ -]nuts?\b/g, 'tree_nut').replace(REFUSED, (phrase, after, before) => {
    const refused = wordsOf(after ?? before).filter((w) => !FILLER.has(w) && !/^\d+$/.test(w));
    without.push(...refused);
    return refused.length || !phrase.includes('allergy') ? ' ' : phrase; // an allergy we cannot read stays in the words, so nothing is found and the note says why
  });
  const kept = wordsOf(rest);
  // "veg" and "non-veg" say which dishes to show and are never part of a name, so "veg biryani" also finds Paneer Biryani. Both together say nothing.
  const veg = kept.some((w) => VEG_WORD.test(w)) || without.includes('nonveg'), meat = kept.includes('nonveg') || without.some((w) => VEG_WORD.test(w));
  const isAllergen = (w: string) => namesAllergen(w, [...ALLERGENS]);
  const isName = (w: string) => !FILLER.has(w) && !/^\d+$/.test(w) && !VEG_WORD.test(w) && w !== 'nonveg' && !((said.budget || minutes) && BUDGET_WORDS.test(w)) && !namesAllergen(w, said.allergens);
  return {
    // Each word is looked up in every dish, so repeats go and 8 are enough: no name is that long. Refusals are never cut.
    words: [...new Set(kept.filter(isName).map(singular))].slice(0, 8),
    without: [...new Set(without.filter((w) => isName(w) && !isAllergen(w)).map(singular))],
    allergens: [...said.allergens, ...parseAllergens(without.filter(isAllergen))],
    allergic: /\ballergy\b/.test(text),
    diets: [said.diet, veg && !meat && !eggToo ? 'veg' as const : undefined],
    onlyMeat: meat && !veg,
    max_price: said.budget, max_eta_minutes: minutes ? Number(minutes[1]) : undefined,
    sort: /\b(?:cheap(?:er|est)?|sast[aei])\b/.test(rest) ? 'price' as const : undefined,
    min_spice: /\bspicy\b/.test(rest) ? 3 : undefined, max_spice: /\bmild\b/.test(rest) ? 2 : undefined,
  };
}
const words = (list: string[]) => list.join(', ').replaceAll('_', ' ');

/** The profile rule, plus anything stricter the user said in chat. */
const blockedFor = (user: User, d: Dish, avoid: string[] = []) =>
  rule(d, user.diet, [...user.allergens, ...(user.limits?.allergens ?? []), ...avoid]) ?? (user.limits?.diet ? rule(d, user.limits.diet, []) : null);

export async function createCommerce(db: Db) {
  // shortcut: the catalogue is read once at start, fine while it is seed data; reload it if restaurants can edit menus.
  // `description` is deliberately not loaded: some contain prompt injections, so no tool can ever return that text.
  const restaurants = new Map<string, Restaurant>((await db.query(
    'SELECT id, name, city, cuisine, lat, lng, rating, open_hours, is_open FROM restaurants ORDER BY id')).rows.map((r) => [r.id, r]));
  const dishes = new Map<string, Dish>((await db.query('SELECT * FROM dishes ORDER BY id')).rows.map((d) => [d.id, d]));
  const menus = Map.groupBy(dishes.values(), (d) => d.restaurant_id);

  const tables = createTables(db, restaurants, menus);

  const restaurantOf = (id: string) => restaurants.get(id.trim().toUpperCase()) ?? fail('not_found', `No restaurant ${id}.`, 404);
  const dishOf = (id: string) => dishes.get(id.trim().toUpperCase()) ?? fail('not_found', `No dish ${id}.`, 404);
  // Written once: building this text again for every word of every search could hold up the whole server for seconds.
  // Each word starts after a space, and a search looks for " word": "ice" is not in "rice", and "dosa" still finds "dosas".
  const texts = new Map(dishes.values().map((d) => {
    const r = restaurantOf(d.restaurant_id), text = ` ${wordsOf(`${d.name} ${r.cuisine}`).join(' ')}`;
    return [d.id, { dish: text, full: `${text} ${wordsOf(r.name).join(' ')}` }];
  }));
  const has = (text: string, word: string) => text.includes(` ${word}`);
  const dishText = (d: Dish) => texts.get(d.id)!.dish, fullText = (d: Dish) => texts.get(d.id)!.full;
  const dishView = (d: Dish) => ({
    dish_id: d.id, name: d.name, veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level,
    allergens: d.allergens, price: d.price, prep_minutes: d.prep_minutes, rating: d.rating,
  });
  const restaurantView = (r: Restaurant) => ({
    restaurant_id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, rating: r.rating, open_hours: r.open_hours, is_open: r.is_open,
  });

  function search(user: User, input: SearchInput) {
    // "jain food, gluten free" as a query means a diet and an allergen, not words in a dish name.
    // Models also send a diet or a dish as the cuisine, so a cuisine nobody has is read as search words.
    const kind = wordsOf(plain(input.cuisine ?? '')).filter((w) => !FILLER.has(w)).map(singular); // "Chinese food" is "chinese"
    const serves = (r: Restaurant) => kind.every((w) => wordsOf(r.cuisine).map(singular).includes(w)); // whole words, so "Indian" is South and North Indian
    const isCuisine = kind.length > 0 && restaurants.values().some(serves);
    // plain() writes known Hindi words in English and every spelling of non-veg as "nonveg". The user's own city goes, because every search is there anyway.
    const typed = `${input.query ?? ''} ${isCuisine ? '' : input.cuisine ?? ''}`.toLowerCase();
    const cityNames = [user.city.toLowerCase(), ...Object.keys(CITY_WORDS).filter((c) => CITY_WORDS[c] === user.city.toLowerCase())].join('|');
    const asked = plain(MENU_WORDS.reduce((t, [from, to]) => t.replace(from, to), typed)).replace(new RegExp(`\\b(?:${cityNames})\\b`, 'g'), ' ');
    // Every restaurant name ends in a number. The full name, as whole words, means that one place; any other number is how many to order.
    const place = restaurants.values().find((r) => ` ${wordsOf(asked).join(' ')} `.includes(` ${r.name.toLowerCase()} `));
    // "Spice House 7" when only Spice House 64 exists: say so, instead of quietly showing another place.
    const missing = place ? undefined : restaurants.values().map((r) => r.name.toLowerCase().replace(/ \d+$/, '')).map((name) => new RegExp(`\\b${name} \\d+\\b`).exec(asked)?.[0]).find(Boolean);
    const said = readQuery(place ? asked.replace(new RegExp(`\\b${wordsOf(place.name).join('\\W+')}\\b`), ' ') : asked);
    const { words } = said, diets = [input.diet, ...said.diets].filter((d) => d != null);
    const f = {
      ...input, exclude_allergens: [...(input.exclude_allergens ?? []), ...said.allergens],
      min_spice: input.min_spice ?? said.min_spice, max_spice: input.max_spice ?? said.max_spice,
      max_eta_minutes: input.max_eta_minutes ?? said.max_eta_minutes, sort: input.sort ?? said.sort,
      max_price: Math.min(input.max_price ?? Infinity, said.max_price ?? Infinity),
    };
    // Names and allergens are all we know about a dish. A refusal they cannot answer finds nothing, because ignoring it would look like a promise.
    const unchecked = said.without.filter((w) => said.allergic || !dishes.values().some((d) => has(dishText(d), w)));
    // "biryani" means the food, not a dessert from "Biryani Hub". Restaurant names count only when a word like "hub" is in no dish name.
    const namesRestaurant = words.some((w) => !dishes.values().some((d) => has(dishText(d), w)));
    const searchText = namesRestaurant ? fullText : dishText;
    const refused = (d: Dish) => said.without.some((w) => has(dishText(d), w));
    const breaksRules = (d: Dish) => blockedFor(user, d, f.exclude_allergens) || diets.some((diet) => rule(d, diet, []));
    let blocked = 0, filtered = 0, closed = 0, unwanted = 0;
    const blockedAt = new Set<string>(); // restaurants that have it, but not for this user
    const otherKinds = new Set<string>(); // cuisines that have it, when only the cuisine filter was in the way
    const found = [];
    const budget = user.limits?.budget ?? user.budget;
    // Without a price filter, dishes within the user's budget come first. One above it is still shown, because the user may say yes to it.
    const overBudget = (d: { price: number }) => budget !== null && d.price > budget;
    const best = (a: { price: number; rating: number }, b: typeof a) => (f.max_price === Infinity && Number(overBudget(a)) - Number(overBudget(b))) || (f.sort === 'price' && a.price - b.price) || b.rating - a.rating;
    for (const r of restaurants.values()) {
      if (missing || unchecked.length || r.city !== user.city || (place && r !== place)) continue;
      const fits = r.rating >= (f.min_rating ?? 0), rightKind = !isCuisine || serves(r);
      const travel = travelMinutes(r, user);
      const matches = [];
      for (const d of menus.get(r.id) ?? []) {
        if (!words.every((w) => has(searchText(d), w))) continue;
        if (!r.is_open) { closed++; continue; }
        if (refused(d) || (said.onlyMeat && d.veg_type !== 'nonveg')) { unwanted++; continue; }
        if (!fits || d.price > f.max_price || d.prep_minutes + travel > (f.max_eta_minutes ?? Infinity) ||
          d.spice_level < (f.min_spice ?? 0) || d.spice_level > (f.max_spice ?? 5)) { filtered++; continue; }
        if (!rightKind) { filtered++; if (!breaksRules(d)) otherKinds.add(r.cuisine); continue; }
        if (breaksRules(d)) { blocked++; blockedAt.add(r.id); continue; }
        matches.push({ ...dishView(d), eta_minutes: d.prep_minutes + travel, ...(budget !== null && { over_budget: overBudget(d) }) });
      }
      if (matches.length) found.push({ ...restaurantView(r), matching_dishes: matches.length, dishes: matches.sort(best).slice(0, 5) });
    }
    found.sort((a, b) => best(a.dishes[0], b.dishes[0]) || b.rating - a.rating);
    return {
      restaurants: found.slice(0, f.limit ?? 8), total_restaurants: found.length, dishes_hidden_by_diet_or_allergens: blocked,
      user_budget: budget,
      note: found.length ? null : whyEmpty(), alternatives: found.length ? [] : alternatives(),
    };

    /** Real dishes this user can have from the same restaurants, so a model has no need to invent one. */
    function alternatives() {
      const names = new Set<string>();
      return [...blockedAt].flatMap((id) => menus.get(id) ?? [])
        .filter((d) => d.price <= f.max_price && !breaksRules(d) && !refused(d))
        .sort((a, b) => b.rating - a.rating)
        .filter((d) => { const name = d.name.replace(/ \((Regular|Large|Combo|Special)\)$/, ''); return !names.has(name) && names.add(name); })
        .slice(0, 3).map((d) => ({ dish_id: d.id, name: d.name, price: d.price, restaurant_name: restaurantOf(d.restaurant_id).name }));
    }
    /** An empty result alone makes a model guess the reason, so say it. */
    function whyEmpty() {
      if (missing) return `There is no restaurant called "${missing}". Tell the user so, and search again with the dish or cuisine they want.`;
      if (unchecked.length) return `Dish names and labels cannot show whether a dish has "${unchecked.join('", "')}". Tell the user this cannot be checked, then search again without it. Labelled allergens: ${ALLERGENS.join(', ')}.`;
      if (place && place.city !== user.city) return `${place.name} is in ${place.city} and does not deliver in ${user.city}.`;
      if (isCuisine && !restaurants.values().some((r) => r.city === user.city && r.is_open && serves(r))) return `There is no open ${input.cuisine} restaurant in ${user.city}.`;
      const unknown = words.filter((w) => !dishes.values().some((d) => has(searchText(d), w)));
      const foreign = unknown.filter((w) => /[^a-z0-9_]/.test(w));
      if (foreign.length) return `The words "${foreign.join('", "')}" were not understood. Search again with the dish name in English letters, for example "paneer" or "dosa".`;
      if (unknown.length) return `No dish or restaurant has "${unknown.join('", "').replaceAll('_', ' ')}" in its name. If that describes a mood or a meal, search again without it.`;
      if (words.length && otherKinds.size) return `No open ${input.cuisine} restaurant in ${user.city} has this, but restaurants of another cuisine do: ${[...otherKinds].join(', ')}. Search again without the cuisine, unless the user asked for it.`;
      const reasons = [
        blocked && `${blocked} matching dishes break the user's diet or allergens`,
        filtered && `${filtered} match by name but not the price, time, spice, rating or cuisine filters`,
        unwanted && `${unwanted} match by name but are what "no", "without" or "non-veg" in the search rules out`,
        closed && `${closed} are at closed restaurants`,
      ].filter(Boolean);
      if (reasons.length) return `${reasons.join('; ')}.`;
      if (!dishes.values().some((d) => words.every((w) => has(searchText(d), w)))) return `No dish has "${words.join('" and "')}" together in its name. Search for one of them at a time.`;
      return notSold(user.city);
    }
  }

  function menu(user: User, restaurantId: string) {
    const r = restaurantOf(restaurantId);
    const travel = r.city === user.city ? travelMinutes(r, user) : null; // another city would be thousands of minutes away
    return {
      ...restaurantView(r),
      dishes: (menus.get(r.id) ?? []).map((d) => ({
        ...dishView(d), eta_minutes: travel === null ? null : d.prep_minutes + travel, blocked_reason: refusal(user, d)?.message ?? null,
      })),
    };
  }

  function refusal(user: User, d: Dish): AppError | null {
    const r = restaurantOf(d.restaurant_id);
    const reason = blockedFor(user, d);
    if (reason) return new AppError('blocked_by_profile', `${d.name} (${d.id}) ${reason}. It cannot be ordered; suggest an alternative.`, 422);
    if (!r.is_open) return new AppError('restaurant_closed', `${r.name} is closed and cannot take orders.`, 409);
    if (r.city !== user.city) return new AppError('out_of_area', `${r.name} is in ${r.city}, but the delivery address is in ${user.city}.`, 422);
    return null;
  }
  /** The one gate every dish passes: when added, when previewed and again when ordered. */
  function assertOrderable(user: User, d: Dish) {
    const no = refusal(user, d);
    if (no) throw no;
  }

  async function cart(user: User, q: Queryable = db) {
    const { rows } = await q.query('SELECT dish_id, quantity FROM cart_items WHERE user_id=$1 ORDER BY dish_id', [user.id]);
    const lines = rows.map((row) => ({ dish: dishOf(row.dish_id), quantity: row.quantity as number }));
    const r = lines[0] && restaurantOf(lines[0].dish.restaurant_id);
    return {
      restaurant_id: r?.id ?? null, restaurant_name: r?.name ?? null,
      items: lines.map(({ dish, quantity }) => ({ dish_id: dish.id, name: dish.name, quantity, unit_price: dish.price, line_total: dish.price * quantity })),
      total: lines.reduce((sum, l) => sum + l.dish.price * l.quantity, 0),
      eta_minutes: r ? Math.max(...lines.map((l) => l.dish.prep_minutes)) + travelMinutes(r, user) : null,
    };
  }

  /** Locks the user's row, so two requests cannot change or order the same cart at once, and reads the latest profile.
   *  What the person told Genie in chat ("no peanuts") is read here too, so the page's cart buttons and a connected assistant are held to it as well. */
  async function lockUser(q: Queryable, user: User): Promise<User> {
    const { rows } = await q.query(
      `SELECT u.id, u.email, u.address, u.city, u.lat, u.lng, u.diet, u.allergens, u.budget, c.limits
       FROM users u LEFT JOIN chats c ON c.user_id = u.id WHERE u.id=$1 FOR UPDATE OF u`, [user.id]);
    const { limits, ...profile } = rows[0];
    return { ...profile, limits: user.limits ?? limits ?? undefined };
  }

  function addToCart(caller: User, dishId: string, quantity: number, mode: 'add' | 'set' = 'add', replaceCart = false) {
    return db.tx(async (q) => {
      const user = await lockUser(q, caller);
      const dish = dishOf(dishId);
      if (mode === 'set' && quantity === 0) {
        await q.query('DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2', [user.id, dish.id]);
        return cart(user, q);
      }
      if (quantity < 1) fail('bad_quantity', 'Quantity must be at least 1. To remove a dish, use mode "set" with quantity 0.');
      assertOrderable(user, dish);
      if (replaceCart) await q.query('DELETE FROM cart_items WHERE user_id=$1', [user.id]);
      const current = await cart(user, q);
      if (current.restaurant_id && current.restaurant_id !== dish.restaurant_id)
        fail('different_restaurant', `The cart has items from ${current.restaurant_name}. One order is one restaurant: ask the user, then retry with replace_cart true.`, 409);
      const had = current.items.find((i) => i.dish_id === dish.id)?.quantity ?? 0;
      const next = mode === 'set' ? quantity : had + quantity;
      if (next > 50) fail('bad_quantity', 'At most 50 of one dish per order.');
      await q.query(`INSERT INTO cart_items VALUES ($1,$2,$3) ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = excluded.quantity`, [user.id, dish.id, next]);
      return cart(user, q);
    });
  }

  async function checkedCart(user: User, q: Queryable) {
    const c = await cart(user, q);
    if (!c.items.length) fail('empty_cart', 'The cart is empty.');
    c.items.forEach((i) => assertOrderable(user, dishOf(i.dish_id)));
    // What the user agreed to. It must still match when the order is placed. The budget is included because it decides who is asked twice.
    const budget = user.limits?.budget ?? user.budget ?? null;
    return { cart: c, snapshot: JSON.stringify({ items: c.items, total: c.total, address: user.address, lat: user.lat, lng: user.lng, budget }) };
  }

  async function newConfirmation(q: Queryable, userId: string, snapshot: string, step: number, tableCode: string | null = null) {
    const { rows } = await q.query(
      `INSERT INTO confirmations (id, user_id, snapshot, step, table_code, expires_at) VALUES ($1,$2,$3,$4,$6, now() + $5 * interval '1 minute') RETURNING id, expires_at`,
      [randomUUID(), userId, snapshot, step, CONFIRMATION_MINUTES, tableCode]);
    return { confirmation_id: rows[0].id as string, expires_at: new Date(rows[0].expires_at).toISOString() };
  }

  const reaskReasons = (user: User, total: number, budget = user.limits?.budget ?? user.budget) => [
    ...(total > REASK_ABOVE ? [`The total of ${rupees(total)} is above ${rupees(REASK_ABOVE)}.`] : []),
    ...(budget && total > budget ? [`The total of ${rupees(total)} is above the budget of ${rupees(budget)}.`] : []),
  ];

  /** What a person is shown before saying yes. */
  function describe(user: User, c: Awaited<ReturnType<typeof cart>>, code?: string | null) {
    const allergens = [...new Set(c.items.flatMap((i) => dishOf(i.dish_id).allergens))].sort();
    return { ...c, allergens, address: user.address, will_ask_twice_because: reasonsFor(user, c.total, code), checks: checks(user, c, allergens, code) };
  }
  /** The checks code has just passed for this exact cart, in words, so a person sees them next to the yes. The model writes none of it. */
  function checks(user: User, c: Awaited<ReturnType<typeof cart>>, contains: string[], code?: string | null) {
    const r = restaurantOf(c.restaurant_id!), avoid = [...new Set([...user.allergens, ...(user.limits?.allergens ?? [])])].sort();
    const budget = code ? null : user.limits?.budget ?? user.budget;
    return [
      ...(code ? ['Allergies and diet: each dish was checked against the person it is for.', 'Each person\'s budget and the limit for the bill were used to choose the dishes.'] : [
        `Allergies: ${avoid.length ? `none of yours (${words(avoid)}) is in any dish` : 'you have none on file'}. This order contains ${contains.length ? words(contains) : 'none of the allergens we track'}.`,
        `Diet: every dish is allowed for a ${DIET_NAMES[user.limits?.diet ?? user.diet]} diet.`,
        budget ? `Budget: ${rupees(c.total)} is ${c.total > budget ? `above your ${rupees(budget)}, so you will be asked twice` : `within your ${rupees(budget)}`}.` : 'Budget: you have set none.',
      ]),
      `${r.name} is open and delivers in ${r.city}.`,
      c.total > REASK_ABOVE ? `${rupees(c.total)} is above ${rupees(REASK_ABOVE)}, so you will be asked twice.` : `${rupees(c.total)} is not above ${rupees(REASK_ABOVE)}, so one yes is enough.`,
      `This yes is good for ${CONFIRMATION_MINUTES} minutes, for this exact cart only.`,
    ];
  }
  /** A group has its own limits, so the host's own budget does not count for it. */
  const reasonsFor = (user: User, total: number, code?: string | null) => (code ? reaskReasons(user, total, null) : reaskReasons(user, total));
  const orderable = (user: User, q: Queryable, code?: string | null) => (code ? tables.order(user, code, q) : checkedCart(user, q));

  /** With a table code this previews the group's order, otherwise the user's own cart. */
  function preview(caller: User, tableCode?: string) {
    return db.tx(async (q) => {
      const user = await lockUser(q, caller);
      const { cart: c, snapshot } = await orderable(user, q, tableCode);
      return { ...describe(user, c, tableCode), ...(await newConfirmation(q, user.id, snapshot, 1, tableCode)) };
    });
  }

  /** The rules a confirmation id must pass. The caller holds the user's lock, so it cannot be spent twice. */
  async function confirmed(q: Queryable, user: User, confirmationId: string) {
    const unknown = 'This confirmation id is unknown or expired. Call preview_order and ask the user again.';
    if (!UUID.test(confirmationId)) fail('invalid_confirmation', unknown, 409);
    const { rows } = await q.query('SELECT snapshot, step, table_code, used, expires_at > now() AS live FROM confirmations WHERE id=$1::uuid AND user_id=$2', [confirmationId, user.id]);
    // A client that lost our reply and tries again must learn that the order may exist, not be sent to preview an empty cart.
    if (rows[0]?.used) fail('invalid_confirmation', 'This confirmation id was already used. If it placed an order, track_order shows it. For a new order, call preview_order and ask the user again.', 409);
    if (!rows[0]?.live) fail('invalid_confirmation', unknown, 409);
    const code: string | null = rows[0].table_code;
    const now = await orderable(user, q, code);
    if (now.snapshot !== rows[0].snapshot) fail('cart_changed', `${whatChanged(rows[0].snapshot, now.snapshot)} Call preview_order and ask the user again.`, 409);
    return { ...now, step: rows[0].step as number, code };
  }

  /** The same checks without ordering, for an order that waits for the user's approval. */
  async function checkConfirmation(q: Queryable, caller: User, confirmationId: string) {
    const user = await lockUser(q, caller);
    const c = await confirmed(q, user, confirmationId);
    return { ...describe(user, c.cart, c.code), fingerprint: fingerprint(c.snapshot) };
  }

  const place = (caller: User, confirmationId: string) => db.tx((q) => placeIn(q, caller, confirmationId));

  /** Places the order inside the caller's transaction. `byAssistant` is the assistant token behind the order, when there is one. */
  async function placeIn(q: Queryable, caller: User, confirmationId: string, byAssistant = caller.token?.scope === 'assistant' ? caller.token.id : null) {
    const user = await lockUser(q, caller);
    const { cart: c, snapshot, step, code } = await confirmed(q, user, confirmationId);
    await q.query('UPDATE confirmations SET used=true WHERE id=$1', [confirmationId]);

    const reasons = reasonsFor(user, c.total, code);
    if (reasons.length && step === 1)
      return { status: 'NEEDS_SECOND_CONFIRMATION' as const, reasons, total: c.total, ...(await newConfirmation(q, user.id, snapshot, 2, code)) };

    const order = (await q.query(
      `INSERT INTO orders (id, user_id, restaurant_id, items, total, address, eta_minutes, token_id) VALUES ($1,$2,$3,$4::text::jsonb,$5,$6,$7,$8) RETURNING *`,
      [randomUUID(), user.id, c.restaurant_id, JSON.stringify(c.items), c.total, user.address, c.eta_minutes, byAssistant])).rows[0];
    if (code) await tables.close(code, order.id, q);
    else await q.query('DELETE FROM cart_items WHERE user_id=$1', [user.id]);
    await q.query('UPDATE confirmations SET used=true WHERE user_id=$1', [user.id]); // an older preview must not order again
    return orderView(order);
  }

  const orderView = (o: any) => ({
    order_id: o.id as string, status: orderStatus(new Date(o.placed_at), o.cancelled_at && new Date(o.cancelled_at)),
    restaurant_id: o.restaurant_id as string, restaurant_name: restaurantOf(o.restaurant_id).name,
    items: o.items as Awaited<ReturnType<typeof cart>>['items'], total: o.total as number, address: o.address as string,
    eta_minutes: o.eta_minutes as number, placed_at: new Date(o.placed_at).toISOString(),
  });

  async function track(user: User, orderId?: string, q: Queryable = db) {
    if (orderId !== undefined && !UUID.test(orderId)) fail('not_found', 'That is not an order id. Call track_order without one for the latest order.', 404);
    const { rows } = await q.query('SELECT * FROM orders WHERE user_id=$1 AND ($2::text IS NULL OR id::text=$2) ORDER BY placed_at DESC LIMIT 1', [user.id, orderId?.toLowerCase() ?? null]);
    return rows[0] ? orderView(rows[0]) : fail('not_found', orderId ? `No order ${orderId}.` : 'No orders yet.', 404);
  }

  const orders = async (user: User) =>
    (await db.query('SELECT * FROM orders WHERE user_id=$1 ORDER BY placed_at DESC LIMIT 20', [user.id])).rows.map(orderView);

  /** What this user orders most, for "my usual". */
  const usuals = async (user: User) => (await db.query(
    `SELECT i->>'dish_id' AS dish_id, i->>'name' AS name, r.name AS restaurant_name, count(*)::int AS times
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id CROSS JOIN jsonb_array_elements(o.items) i
     WHERE o.user_id=$1 AND o.cancelled_at IS NULL AND i->>'for' IS NULL GROUP BY 1, 2, 3 ORDER BY times DESC, max(o.placed_at) DESC LIMIT 5`, [user.id])).rows as
    { dish_id: string; name: string; restaurant_name: string; times: number }[];

  function cancel(caller: User, orderId: string) {
    return db.tx(async (q) => {
      const user = await lockUser(q, caller);
      const order = await track(user, orderId, q);
      if (order.status === 'CANCELLED') fail('already_cancelled', 'This order is already cancelled.', 409);
      if (!CANCELLABLE.includes(order.status)) fail('too_late', `The order is ${order.status} and can no longer be cancelled.`, 409);
      await q.query('UPDATE orders SET cancelled_at=now() WHERE id=$1', [order.order_id]);
      return { ...order, status: 'CANCELLED' as const };
    });
  }

  return { search, menu, cart, addToCart, preview, checkConfirmation, place, placeIn, track, orders, usuals, cancel, tables };
}
export type Commerce = Awaited<ReturnType<typeof createCommerce>>;

function fail(code: string, message: string, status = 400): never { throw new AppError(code, message, status); }

/** A short name for one exact cart: two requests with the same code are the same order. */
export const fingerprint = (snapshot: string) => createHash('sha256').update(snapshot).digest('hex').slice(0, 8).toUpperCase();

/** Says what differs between the snapshot at the preview and the one now, so nobody has to guess what "changed" means. */
export function whatChanged(before: string, after: string): string {
  const was = JSON.parse(before), now = JSON.parse(after);
  if (Array.isArray(was) || Array.isArray(now)) return 'The cart, address or budget changed after the preview.'; // a preview saved before snapshots had names
  type Line = { dish_id: string; name: string; quantity: number; unit_price: number; for?: string };
  const key = (i: Line) => `${i.dish_id} ${i.for ?? ''}`, label = (i: Line) => (i.for ? `${i.name} for ${i.for}` : i.name);
  const lines = (s: { items: Line[] }) => new Map(s.items.map((i) => [key(i), i]));
  const [old, current] = [lines(was), lines(now)];
  const names = (s: { people?: { id: string; name: string }[] }) => new Map((s.people ?? []).map((p) => [p.id, p.name]));
  const [seated, seatedNow] = [names(was), names(now)];
  const money = (n: number | null) => (n ? rupees(n) : 'none');
  const changes = [
    ...[...seatedNow].filter(([id]) => !seated.has(id)).map(([, name]) => `${name} joined the table`),
    ...[...seated].filter(([id]) => !seatedNow.has(id)).map(([, name]) => `${name} left the table`),
    ...[...current.values()].filter((i) => !old.has(key(i))).map((i) => `${label(i)} was added`),
    ...[...old.values()].filter((i) => !current.has(key(i))).map((i) => `${label(i)} was removed`),
    ...[...current.values()].flatMap((i) => {
      const o = old.get(key(i));
      return [
        ...(o && o.quantity !== i.quantity ? [`${label(i)} went from ${o.quantity} to ${i.quantity}`] : []),
        ...(o && o.unit_price !== i.unit_price ? [`${label(i)} now costs ${rupees(i.unit_price)}, not ${rupees(o.unit_price)}`] : []),
      ];
    }),
    ...(was.address !== now.address || was.lat !== now.lat || was.lng !== now.lng ? [`the address changed from "${was.address}" to "${now.address}"`] : []),
    ...(was.budget !== now.budget ? [`the budget changed from ${money(was.budget)} to ${money(now.budget)}`] : []),
  ];
  return changes.length ? `The order changed after the preview: ${changes.join('; ')}.` : 'The order changed after the preview.';
}
