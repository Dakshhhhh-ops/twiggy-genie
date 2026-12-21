import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { blockedReason, DIETS, type Dish } from '../src/rules.ts';
import { choose, explain, happiness, solve, type Diner, type Pick } from '../src/solve.ts';

const read = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}.json`, import.meta.url), 'utf8'));
const dishes: Dish[] = read('dishes');
const places = read('restaurants').filter((r: any) => r.is_open && r.city === 'Bengaluru')
  .map((restaurant: any) => ({ restaurant, menu: dishes.filter((d) => d.restaurant_id === restaurant.id), eta: (d: Dish) => d.prep_minutes }));
const diner = (id: string, d: Partial<Diner> = {}): Diner => ({ id, name: id, diet: 'nonveg', allergens: [], budget: null, craving: '', ...d });

let seed = 7; // the same "random" cases every run
const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
const one = <T>(list: readonly T[]) => list[random(list.length)];

/** Every combination, one by one. Too slow for the app, but nobody can doubt it. */
function bruteForce(options: Pick[][], cap: number) {
  let best: { lowest: number; happiness: number; total: number } | null = null;
  const walk = (i: number, picks: Pick[]) => {
    if (i < options.length) return options[i].forEach((p) => walk(i + 1, [...picks, p]));
    const now = { lowest: Math.min(...picks.map((p) => p.score)), happiness: picks.reduce((s, p) => s + p.score, 0), total: picks.reduce((s, p) => s + p.dish.price, 0) };
    if (now.total <= cap && (!best || (now.lowest - best.lowest || now.happiness - best.happiness || best.total - now.total) > 0)) best = now;
  };
  walk(0, []);
  return best;
}

test('the solver matches brute force on 400 random tables', () => {
  let impossible = 0;
  for (let i = 0; i < 400; i++) {
    const options = Array.from({ length: 1 + random(4) }, () => Array.from({ length: 1 + random(6) }, () => ({ dish: { price: 50 + random(400) } as Dish, score: random(101) })));
    const cap = 100 + random(1200);
    const mine = choose(options, cap), truth = bruteForce(options, cap);
    if (!truth) { impossible++; assert.equal(mine, null); continue; }
    assert.deepEqual({ lowest: mine!.lowest, happiness: mine!.happiness, total: mine!.total }, truth, `case ${i}`);
    assert.equal(mine!.picks.length, options.length);
  }
  assert.ok(impossible > 20 && impossible < 300, `${impossible} impossible cases, so both outcomes are tested`);
});

test('real menus: every dish is safe for its own person, and an empty answer is really empty', () => {
  let solved = 0, none = 0;
  for (let i = 0; i < 150; i++) {
    const table = Array.from({ length: 2 + random(5) }, (_, n) => diner(`p${n}`, {
      diet: one(DIETS), allergens: random(3) ? [] : [one(['peanut', 'dairy', 'gluten', 'soy', 'egg'])], budget: random(2) ? 90 + random(300) : null, craving: one(['', 'dosa', 'chicken', 'paneer', 'biryani']),
    }));
    const cap = random(2) ? 200 + random(1500) : Infinity;
    const { best } = solve<any>(places, table, cap);
    if (best) {
      solved++;
      best.picks.forEach((p, n) => {
        assert.equal(blockedReason(p.dish, table[n].diet, table[n].allergens), null);
        assert.ok(p.dish.price <= (table[n].budget ?? Infinity) && p.dish.restaurant_id === best.restaurant.id);
      });
      assert.ok(best.total <= cap);
      continue;
    }
    none++;
    const why = explain<any>(places, table, cap);
    if (why.kind === 'unsafe') {
      const clash = table.filter((d) => why.diners.includes(d.id)).map((d) => ({ ...d, budget: null }));
      assert.equal(solve<any>(places, clash).best, null);
      for (const d of clash) if (clash.length > 1) assert.ok(solve<any>(places, clash.filter((x) => x !== d)).best, 'minimal: without any one of them there is a plan');
      continue;
    }
    const relaxed = (without: string | null) => solve<any>(places, table.map((d) => (why.diners.includes(d.id) && d.id !== without ? d : { ...d, budget: null })), why.cap && without !== null ? cap : Infinity).best;
    assert.equal(relaxed('nobody'), null, 'these limits alone already clash');
    for (const id of why.diners) assert.ok(relaxed(id), 'minimal: dropping any one budget helps');
    if (why.cap) assert.ok(relaxed(null), 'minimal: dropping the cap helps');
    for (const { diner: id, to } of why.raise) {
      const at = (n: number) => solve<any>(places, table.map((d) => (d.id === id ? { ...d, budget: n } : d)), id === null ? n : cap).best;
      assert.ok(at(to), 'the suggested change works'); assert.equal(at(to - 1), null, 'and one rupee less does not');
    }
  }
  assert.ok(solved > 40 && none > 10, `${solved} solved, ${none} impossible`);
});

test('the least happy person counts before the total', () => {
  const p = (price: number, score: number) => ({ dish: { price } as Dish, score });
  assert.equal(choose([[p(300, 100), p(100, 60)], [p(100, 20), p(300, 60)]], 400)!.lowest, 60, 'not 100 and 20');
  assert.ok(happiness(dishes.find((d) => d.name.startsWith('Masala Dosa'))!, 'dosa') > happiness(dishes.find((d) => d.name.startsWith('Idli'))!, 'dosa'));
});

test('ten people are solved in well under a second', () => {
  const start = performance.now();
  const { best, combinations } = solve<any>(places, Array.from({ length: 10 }, (_, n) => diner(`p${n}`, { craving: one(['', 'dosa', 'chicken']) })), 4000);
  assert.ok(best && combinations > 1e12);
  assert.ok(performance.now() - start < 800, `${performance.now() - start} ms`);
});
