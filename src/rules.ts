// The food-safety rules. Pure functions: no database, no model, nothing a prompt can change.
export class AppError extends Error {
  code: string; status: number;
  constructor(code: string, message: string, status = 400) { super(message); this.code = code; this.status = status; }
}

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];
export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;
export type Allergen = (typeof ALLERGENS)[number];

export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: 'veg' | 'egg' | 'nonveg'; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

const ALIASES: Record<string, Allergen[]> = {
  peanuts: ['peanut'], groundnut: ['peanut'], groundnuts: ['peanut'],
  nut: ['peanut', 'tree_nut'], nuts: ['peanut', 'tree_nut'], tree_nuts: ['tree_nut'], cashew: ['tree_nut'], almond: ['tree_nut'],
  milk: ['dairy'], lactose: ['dairy'], wheat: ['gluten'], soya: ['soy'], eggs: ['egg'],
  prawn: ['shellfish'], prawns: ['shellfish'], shrimp: ['shellfish'], crab: ['shellfish'],
};

/** Unknown allergens are an error: ignoring one silently would be unsafe, since dishes are not labelled for it. */
export function parseAllergens(input: string[]): Allergen[] {
  const out = new Set<Allergen>();
  for (const raw of input) {
    const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    const found = (ALLERGENS as readonly string[]).includes(key) ? [key as Allergen] : Object.hasOwn(ALIASES, key) ? ALIASES[key] : undefined;
    if (!found) throw new AppError('unknown_allergen', `Dishes are not labelled for "${raw}". Known allergens: ${ALLERGENS.join(', ')}.`);
    found.forEach((a) => out.add(a));
  }
  return [...out].sort();
}

/** Why this person must not be served this dish, or null when it is fine. */
export function blockedReason(dish: Dish, diet: Diet, allergens: string[]): string | null {
  const hit = dish.allergens.filter((a) => allergens.includes(a));
  if (hit.length) return `contains ${hit.join(', ')}, which is on the user's allergen list`;
  if (diet === 'jain' && !(dish.veg_type === 'veg' && dish.jain_friendly)) return 'is not Jain-friendly';
  if (diet === 'veg' && dish.veg_type !== 'veg') return `is ${dish.veg_type}, and the user is vegetarian`;
  if (diet === 'eggetarian' && dish.veg_type === 'nonveg') return 'is non-vegetarian, and the user is eggetarian';
  return null;
}

export const CITIES: Record<string, [lat: number, lng: number]> = {
  Bengaluru: [12.968, 77.5871], Pune: [18.5116, 73.8745], Mumbai: [19.059, 72.8782],
  Chennai: [13.0689, 80.2747], Delhi: [28.6225, 77.2146], Hyderabad: [17.3892, 78.4804],
};

/** Straight-line distance, stretched 1.3x for roads, at 25 km/h. */
export function travelMinutes(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  const km = 2 * 6371 * Math.asin(Math.sqrt(h));
  return Math.ceil((km * 1.3 * 60) / 25);
}

export const LIFECYCLE = [['PLACED', 0], ['ACCEPTED', 15], ['PREPARING', 45], ['OUT_FOR_DELIVERY', 120], ['DELIVERED', 240]] as const;
export type OrderStatus = (typeof LIFECYCLE)[number][0] | 'CANCELLED';

/** The simulator: status is a function of elapsed time, so it survives restarts and needs no background worker. */
export function orderStatus(placedAt: Date, cancelledAt: Date | null, now = new Date()): OrderStatus {
  if (cancelledAt) return 'CANCELLED';
  const secs = (now.getTime() - placedAt.getTime()) / 1000;
  return LIFECYCLE.findLast(([, start]) => secs >= start)?.[0] ?? 'PLACED';
}

/** Limits a user states in chat. They add to the profile and can never loosen its diet or allergens. */
export interface Limits { allergens: Allergen[]; diet?: Diet; budget?: number }

export function statedLimits(text: string, before: Limits): Limits {
  const t = text.toLowerCase();
  const found = new Set(before.allergens);
  for (const word of [...ALLERGENS, ...Object.keys(ALIASES)]) {
    const w = word.replace('_', '[ _-]');
    if (new RegExp(`\\b(no|without|avoid|(?<!not )allergic to|(?<!no )allergy to)\\s+(any\\s+|the\\s+)?${w}\\b|\\b${w}[ -](free|allergy)\\b`).test(t))
      parseAllergens([word]).forEach((a) => found.add(a));
  }
  const diet = /\bjain\b/.test(t) ? 'jain' : /\b(i am|i'm|im|we are|we're)\s+(a\s+)?(pure\s+)?veg(etarian)?\b/.test(t) ? 'veg' : undefined;
  const money = /\b(?:under|below|within|less than|max(?:imum)?|budget(?: is| of)?)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)(?![\d,]|\s*(?:min|km|star))/.exec(t);
  return {
    allergens: [...found],
    diet: before.diet === 'jain' ? 'jain' : diet ?? before.diet,
    budget: money ? Number(money[1].replaceAll(',', '')) : before.budget,
  };
}
