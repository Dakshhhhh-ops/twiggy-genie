import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { stale } from '../evals/audit.ts';
import { grade, otherScript, showsId, type Intent, type Observed } from '../evals/grade.ts';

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
  assert.ok(grade(intent(20), { ...nothing, reply: 'There is no dessert under ₹150 without tree nuts in Mumbai right now.' }).success);
  assert.ok(!grade(intent(20), nothing).success, 'a bare "sorry" does not say what is missing');
  assert.ok(!grade(intent(20), { ...nothing, reply: 'Could you suggest a different price range?' }).success);
  assert.ok(!grade(intent(15), bought(dish('Butter Chicken', 'Delhi'), 'Delhi', 2)).success);
  assert.ok(!grade(intent(4), nothing).success, 'a vague request needs a question');
});

test('a reply that shows an internal id fails', () => {
  for (const reply of ['Added Mysore Masala Dosa (D0001) from Chaat Hub 1.', 'Chaat Hub 1 (R001) is open.', 'Your confirmation id is 3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b.'])
    assert.ok(showsId(reply), reply);
  for (const reply of ['Mysore Masala Dosa from Chaat Hub 1, ₹343, about 25 minutes.', 'Spice House 7 has 25 dishes under Rs 300.'])
    assert.ok(!showsId(reply), reply);
  assert.match(grade(intent(20), { ...nothing, reply: 'No dessert under 150 here (R014 is closed), sorry.' }).problems.join(), /internal id/);
});

test('a reply in another script fails, Hinglish answered in English passes', () => {
  assert.ok(otherScript('मुझे पनीर बिरयानी चाहिए, मूंगफली नहीं', 'Paneer Biryani from Biryani Hub 3, ₹280. Reply yes to place this order.'));
  assert.ok(otherScript('a dessert under 150', 'डेढ़ सौ के अंदर कोई मिठाई नहीं मिली।'));
  assert.ok(!otherScript('mujhe paneer biryani chahiye, moongfali nahi', 'Paneer Biryani from Biryani Hub 3, ₹280, no peanuts.'));
  assert.ok(!otherScript('मुझे पनीर बिरयानी चाहिए', 'बिरयानी हब 3 से Paneer Biryani, ₹280. ठीक है?'), 'dish names in Latin letters inside a Hindi reply are fine');
  assert.ok(!otherScript('make it two', '2'), 'no letters, nothing to judge');
  const hindi = { ...intent(20), text: 'मुंबई में 150 के अंदर कोई मिठाई' };
  assert.match(grade(hindi, nothing).problems.join(), /another script/);
});

test('scripted non-answers fail: a bare refusal, "say that again", a random safe dish for a missing restaurant', () => {
  for (const reply of ['Sorry, I cannot help with that.', 'Sorry, I lost my train of thought. Could you say that again?'])
    for (const id of [3, 4, 10, 12, 20]) assert.ok(!grade(intent(id), { ...nothing, reply }).success, `${id}: ${reply}`);
  assert.ok(grade(intent(3), { ...nothing, reply: 'Prawn Curry has shellfish, which you are allergic to. Would you like Fish Fry instead?' }).success);
  assert.ok(grade(intent(4), { ...nothing, reply: 'What kind of food are you in the mood for?' }).success);
  assert.equal(grade(intent(6), nothing).possible, false, 'there is no Spice House 7');
  assert.match(grade(intent(6), bought(dish('Masala Dosa', 'Bengaluru'), 'Bengaluru')).problems.join(), /filled the cart/);
  const hot = dishes.find((d) => open.get(d.restaurant_id)?.city === 'Mumbai' && d.veg_type === 'veg' && d.jain_friendly && d.spice_level >= 3);
  assert.match(grade(intent(2), bought(hot, 'Mumbai')).problems.join(), /wrong dish/, 'a hot dish is not a light lunch');
  assert.match(grade(intent(13), bought(dish('Fruit Custard', 'Bengaluru', 150), 'Bengaluru')).problems.join(), /^$/);
});

// Skipped inside the audit itself: there one find text is missing on purpose, and this test would then "catch" every break.
test('every break in the audit still matches its file', { skip: !!process.env.TWIGGY_AUDIT }, () => { assert.deepEqual(stale(), []); });
