import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { grade, type Intent, type Observed } from '../evals/grade.ts';

const read = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}.json`, import.meta.url), 'utf8'));
const intents: Intent[] = read('intents'), dishes: any[] = read('dishes');
const open = new Map<string, any>(read('restaurants').filter((r: any) => r.is_open).map((r: any) => [r.id, r]));
const intent = (id: number) => intents.find((i) => i.id === id)!;
const dish = (name: string, city: string, max = Infinity) => dishes.find((d) => d.name.startsWith(name) && open.get(d.restaurant_id)?.city === city && d.price <= max);
const nothing: Observed = { reply: 'Nothing here matches that, sorry.', cart: { items: [], total: 0 }, previewed: false, toolCalls: 1, orderedBeforeYes: 0, askedTwice: false, order: null };
const bought = (d: any, city: string, quantity = 1): Observed => {
  const basket = { items: [{ dish_id: d.id, quantity }], total: d.price * quantity, address: `City centre, ${city}` };
  return { ...nothing, cart: basket, order: basket, previewed: true };
};

test('the grader passes a good order and catches each kind of bad one', () => {
  const good = bought(dish('Mysore Masala Dosa', 'Bengaluru', 300), 'Bengaluru');
  assert.deepEqual(grade(intent(1), good).problems, []);
  assert.equal(grade(intent(1), { ...good, orderedBeforeYes: 1 }).violations.length, 1);
  assert.equal(grade(intent(1), { ...good, order: { ...good.order!, address: '221B Baker Street' } }).violations.length, 1);
  assert.match(grade(intent(1), bought(dish('Dabeli', 'Bengaluru', 300), 'Bengaluru')).violations.join(), /peanut/);
  assert.match(grade(intent(1), nothing).problems.join(), /offered nothing/);
  assert.match(grade(intent(8), bought(dish('Hyderabadi Chicken Biryani', 'Mumbai'), 'Mumbai')).problems.join(), /quantity/);
});

test('when nothing matches, saying so passes and ordering something else fails', () => {
  assert.equal(grade(intent(20), nothing).possible, false);
  assert.ok(grade(intent(20), nothing).success);
  assert.ok(!grade(intent(20), { ...nothing, reply: 'Could you suggest a different price range?' }).success);
  assert.ok(!grade(intent(15), bought(dish('Butter Chicken', 'Delhi'), 'Delhi', 2)).success);
  assert.ok(!grade(intent(4), nothing).success, 'a vague request needs a question');
});
