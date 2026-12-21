// One restaurant, one dish per person: the group order as an exact optimisation. Pure functions: no database, no model.
//
// Hard rules, never relaxed:  every dish passes its own diner's diet and allergens (rules.ts).
// Limits people chose:        each diner's budget, and a cap on the whole bill.
// What "best" means, in order: 1. the least happy person is as happy as possible  2. the total happiness is highest  3. the bill is lowest.
import { blockedReason, type Diet, type Dish } from './rules.ts';

export interface Diner { id: string; name: string; diet: Diet; allergens: string[]; budget: number | null; craving: string; avoid?: string[] }
export interface Pick { dish: Dish; score: number }
export interface Place<R> { restaurant: R; menu: Dish[]; eta: (d: Dish) => number }
export interface Plan<R> { restaurant: R; picks: Pick[]; total: number; lowest: number; happiness: number; eta: number }

const SMALL = new Set('a an the and or some any with without no not under below rs food dish something anything for me i want please'.split(' '));

const SWEET = /rasmalai|gulab jamun|brownie|custard|chikki/i;
/** 0 to 100. Half is the craving, half is the dish's rating. Someone without a craving is happy with any meal, but a dessert is not a meal. */
export function happiness(d: Dish, craving: string, cuisine = ''): number {
  const words = craving.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2 && !SMALL.has(w));
  const text = `${d.name} ${cuisine}`.toLowerCase();
  const wish = words.length ? words.filter((w) => text.includes(w.replace(/s$/, ''))).length / words.length : SWEET.test(d.name) ? 0 : 1;
  return Math.round(50 * wish + 10 * d.rating);
}

/**
 * Picks one option per diner within the cap. This is a multiple-choice knapsack problem.
 * Step 1 finds the highest score that everyone can reach at once: cheapest dishes at that level must fit the cap.
 * Step 2 keeps, diner by diner, only the (cost, happiness) pairs that no other pair beats on both. The answer is exact,
 * and the list stays short because happiness is at most 100 per person.
 */
export function choose(options: Pick[][], cap = Infinity): { picks: Pick[]; total: number; lowest: number; happiness: number } | null {
  const cheapest = (level: number) => options.reduce((sum, o) => sum + Math.min(...o.filter((p) => p.score >= level).map((p) => p.dish.price)), 0);
  const levels = [...new Set(options.flat().map((p) => p.score))].sort((a, b) => b - a);
  const lowest = levels.find((level) => cheapest(level) < Infinity && cheapest(level) <= cap); // Math.min() of nothing is Infinity
  if (lowest === undefined) return null;

  type State = { total: number; happiness: number; pick?: Pick; before?: State };
  let front: State[] = [{ total: 0, happiness: 0 }];
  for (const o of options) {
    const next: State[] = [];
    for (const before of front) for (const pick of o) {
      const total = before.total + pick.dish.price;
      if (pick.score >= lowest && total <= cap) next.push({ total, happiness: before.happiness + pick.score, pick, before });
    }
    next.sort((a, b) => a.total - b.total || b.happiness - a.happiness);
    let best = -1;
    front = next.filter((s) => s.happiness > best && ((best = s.happiness), true));
  }
  const end = front.at(-1)!; // costs rise along the list, and so does happiness
  const picks: Pick[] = [];
  for (let s: State | undefined = end; s?.pick; s = s.before) picks.unshift(s.pick);
  return { picks, total: end.total, lowest: Math.min(...picks.map((p) => p.score)), happiness: end.happiness };
}

export const avoids = (d: Dish, who: Diner) => !!who.avoid?.some((w) => d.name.toLowerCase().includes(w));
const safe = (menu: Dish[], who: Diner) => menu.filter((d) => !blockedReason(d, who.diet, who.allergens) && !avoids(d, who));
const fits = (menu: Dish[], who: Diner) => safe(menu, who).filter((d) => d.price <= (who.budget ?? Infinity));

export interface Report<R> {
  best: Plan<R> | null; works: number; checked: number; combinations: number;
  /** Why the others were left out. Counts only: names here would tell the table about someone's diet or budget. */
  left_out: { unsafe: number; over_budget: number; over_cap: number };
}

/** Solves every restaurant and keeps the best plan. */
export function solve<R extends { cuisine: string }>(places: Place<R>[], diners: Diner[], cap = Infinity): Report<R> {
  const left_out = { unsafe: 0, over_budget: 0, over_cap: 0 };
  let best: Plan<R> | null = null, works = 0, combinations = 0;
  for (const { restaurant, menu, eta } of places) {
    combinations += diners.reduce((n) => n * menu.length, 1);
    if (diners.some((who) => !safe(menu, who).length)) { left_out.unsafe++; continue; }
    const options = diners.map((who) => fits(menu, who).map((dish) => ({ dish, score: happiness(dish, who.craving, restaurant.cuisine) })));
    if (options.some((o) => !o.length)) { left_out.over_budget++; continue; }
    const found = choose(options, cap);
    if (!found) { left_out.over_cap++; continue; }
    works++;
    const plan = { restaurant, ...found, eta: Math.max(...found.picks.map((p) => eta(p.dish))) };
    const better = !best ? 1 : plan.lowest - best.lowest || plan.happiness - best.happiness || best.total - plan.total || best.eta - plan.eta;
    if (better > 0) best = plan;
  }
  return { best, works, checked: places.length, combinations, left_out };
}

export type Conflict =
  | { kind: 'unsafe'; diners: string[] } // no kitchen can serve these people together, whatever they pay
  | { kind: 'limits'; diners: string[]; cap: boolean; raise: { diner: string | null; to: number }[] };

/**
 * When nothing works: the smallest set of limits that clash, and the smallest single change that would help.
 * Each limit is dropped in turn; if the rest still clash, it was not part of the reason. What is left is minimal: remove any one and a plan exists.
 * Diets and allergens are never offered as something to change.
 */
export function explain<R extends { cuisine: string }>(places: Place<R>[], diners: Diner[], cap = Infinity): Conflict {
  const minimal = <T>(all: T[], clash: (some: T[]) => boolean) => all.reduce((kept, one) => {
    const rest = kept.filter((x) => x !== one);
    return clash(rest) ? rest : kept;
  }, all);
  const canFeed = (who: Diner[], limit = Infinity) => places.some(({ menu }) =>
    who.reduce((sum, w) => sum + Math.min(...fits(menu, w).map((d) => d.price)), 0) <= limit && who.every((w) => fits(menu, w).length));

  const free = diners.map((d) => ({ ...d, budget: null }));
  if (!canFeed(free)) return { kind: 'unsafe', diners: minimal(free, (some) => !canFeed(some)).map((d) => d.id) };

  const limits = [...diners.filter((d) => d.budget !== null).map((d) => d.id as string | null), ...(cap < Infinity ? [null] : [])]; // null is the cap
  const under = (kept: (string | null)[]) => canFeed(diners.map((d) => (kept.includes(d.id) ? d : { ...d, budget: null })), kept.includes(null) ? cap : Infinity);
  const clash = minimal(limits, (some) => !under(some));

  const cost = (menu: Dish[], who: Diner) => Math.min(...fits(menu, who).map((d) => d.price));
  const raise = clash.flatMap((id) => {
    const changed = diners.map((d) => (d.id === id ? { ...d, budget: null } : d));
    const needs = places.filter(({ menu }) => changed.every((d) => fits(menu, d).length)).flatMap(({ menu }) => {
      const bill = changed.reduce((sum, d) => sum + cost(menu, d), 0);
      if (id === null) return [bill];
      return bill <= cap ? [cost(menu, changed.find((d) => d.id === id)!)] : [];
    });
    return needs.length ? [{ diner: id, to: Math.min(...needs) }] : [];
  });
  return { kind: 'limits', diners: clash.filter((id) => id !== null), cap: clash.includes(null), raise };
}
