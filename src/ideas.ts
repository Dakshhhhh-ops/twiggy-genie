// "What should I eat?" by local time and weather. A table and a search: no model decides anything here.
import type { User } from './auth.ts';
import type { Commerce } from './commerce.ts';
import { plain } from './hinglish.ts';
import { CITIES } from './rules.ts';

type Meal = 'breakfast' | 'lunch' | 'snack' | 'dinner' | 'late-night snack';
type Sky = 'raining' | 'hot' | 'cold';
/** The network and the clock, so tests can replace both. */
export interface World { fetch: typeof fetch; now: () => Date }

const DAY: [from: number, meal: Meal][] = [[5, 'breakfast'], [11, 'lunch'], [16, 'snack'], [19, 'dinner'], [23, 'late-night snack']];
/** Every city we serve is on India time. Before 5 in the morning it is still last night. */
export function mealAt(now: Date): Meal {
  const hour = Number(now.toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23' }));
  return DAY.findLast(([from]) => hour >= from)?.[1] ?? 'late-night snack';
}

const B = 'breakfast', L = 'lunch', S = 'snack', D = 'dinner', N = 'late-night snack';
/** Dish, the meals it suits, and the weather that moves it to the top. Only names from data/dishes.json. */
const TABLE: [dish: string, meals: Meal[], skies: Sky[]][] = [
  ['Masala dosa', [B, S, D], ['raining']], ['Idli sambar', [B, D, N], ['raining', 'cold']], ['Rava upma', [B], ['cold']],
  ['Aloo paratha', [B, D], ['cold', 'raining']], ['Medu vada', [B, S], ['raining']],
  ['Pav bhaji', [S, D, N], ['raining', 'cold']], ['Vada pav', [S, N], ['raining']], ['Pani puri', [S], []],
  ['Bhel puri', [S], ['hot']], ['Sprouts chaat', [L, S], ['hot']], ['Chicken kathi roll', [S, N], ['raining']],
  ['Quinoa salad', [L, D], ['hot']], ['Paneer tikka salad', [L], ['hot']], ['Grilled chicken bowl', [L, D], ['hot']],
  ['Lemon rice', [L], ['hot']], ['Chole bhature', [L], ['cold']], ['Veg dum biryani', [L, D], []],
  ['Chicken biryani', [L, D], []], ['Rogan josh', [D], ['cold', 'raining']], ['Kadai paneer', [L, D], []],
  ['Dal makhani', [D], ['cold', 'raining']], ['Jeera rice', [L, D], []], ['Millet khichdi', [D, N], ['raining', 'cold']],
  ['Veg hakka noodles', [D, N], []], ['Egg fried rice', [L, N], []], ['Fruit custard', [N], ['hot']], ['Gulab jamun', [N], ['cold']],
];

/** Asking for advice, which is a different thing from a wish with no clue ("something nice"). */
export const wantsIdeas = (text: string) =>
  /\bwhat (?:should|shall|can|to) (?:i |we )?(?:eat|have|order|get)\b|\bsuggest\b|\b(?:any|some) suggestions?\b|\b(?:you|u) recommend\b|\brecommend (?:me(?:in)?|something|some|a)\b|\brecommendations?\b|\bsurprise me(?:in)?\b|\bkya (?:khana|kha\w*|order|mang\w*)\b/.test(plain(text));

const FRESH = 30 * 60_000, RETRY = 60_000;

export function createIdeas(shop: Commerce, world: World) {
  // shortcut: each server instance keeps its own copy, at most 288 calls a day each; share it in Postgres if there are many instances.
  const cache = new Map<string, { until: number; sky: Promise<Sky | null | undefined> }>();

  /** The weather worth mentioning, null for an ordinary day, undefined when it is not known. Sends only a fixed city centre. */
  function skyOver(city: string) {
    const now = world.now().getTime(), known = cache.get(city);
    if (known && known.until > now) return known.sky;
    const entry = { until: now + FRESH, sky: ask(city).catch(() => { entry.until = now + RETRY; return undefined; }) };
    cache.set(city, entry); // stored before it arrives, so people coming together share one call
    return entry.sky;
  }
  async function ask(city: string): Promise<Sky | null> {
    const [latitude, longitude] = CITIES[city];
    const res = await world.fetch(`https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current=apparent_temperature,weather_code`,
      { signal: AbortSignal.timeout(1500) });
    const { weather_code: code, apparent_temperature: feels } = ((await res.json()) as any).current;
    if (typeof code !== 'number' || typeof feels !== 'number') throw new Error('no weather in the answer');
    // WMO codes: 51 to 67 drizzle and rain, 80 to 82 showers, 95 and up thunderstorms.
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95) return 'raining';
    return feels >= 34 ? 'hot' : feels <= 16 ? 'cold' : null;
  }

  return async function ideas(user: User) {
    const meal = mealAt(world.now()), sky = await skyOver(user.city);
    const score = ([, meals, skies]: (typeof TABLE)[number]) => (meals.includes(meal) ? 2 : 0) + (sky && skies.includes(sky) ? 1 : 0);
    const max_price = user.limits?.budget ?? user.budget ?? undefined;
    const dishes = TABLE.toSorted((a, b) => score(b) - score(a)).map(([dish]) => dish)
      .values().filter((query) => shop.search(user, { query, max_price, limit: 1 }).total_restaurants > 0) // someone open sells it, and this user may have it
      .take(4).toArray();
    const why = sky ? `${sky[0].toUpperCase()}${sky.slice(1)} in ${user.city}, ${meal} time` : `${meal[0].toUpperCase()}${meal.slice(1)} time in ${user.city}`;
    return { why, dishes, weather_used: !!sky };
  };
}
