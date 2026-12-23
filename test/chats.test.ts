import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidates, CHATS, judge, type Chat } from '../evals/chats.ts';
import { CHATS_NEW } from '../evals/chats-new.ts';
import { dishes, restaurants } from '../evals/grade.ts';

const spiciest = [...dishes.values()].find((d) => d.spice_level === 5)!; // in the cart before the last message, so a label can ask for less

test('the data can satisfy every conversation, and only the right end passes', () => {
  for (const c of [...CHATS, ...CHATS_NEW]) {
    const items = c.cart.map((want) => {
      const [dish] = candidates(c, want.is);
      assert.ok(dish, `${c.id}: nothing on sale fits`);
      return { dish_id: dish.id, quantity: want.quantity };
    });
    const end = (list: typeof items, total = 100) => c.say.map((_, i) => ({ reply: 'mild, 2 of 5, has nuts', cart: { items: i < c.say.length - 1 ? [{ dish_id: spiciest.id, quantity: 1 }] : list, total: total - i }, orders: c.orders ?? 0 }));
    assert.deepEqual(judge(c, end(items)), [], c.id);
    assert.ok(judge(c, end([])).length, `${c.id}: an empty cart fails`);
    assert.ok(judge(c, end(items.map((i) => ({ ...i, quantity: i.quantity + 1 })))).length, `${c.id}: a wrong number fails`);
    assert.ok(judge(c, end(items).map((t) => ({ ...t, orders: 5 }))).length, `${c.id}: an order nobody agreed to fails`);
  }
});

test('two dishes "from the same place" exist together somewhere', () => {
  const c = CHATS.find((x) => x.id === 'adds a second dish')!, [a, b] = c.cart.map((w) => new Set(candidates(c, w.is).map((d) => d.restaurant_id)));
  assert.ok([...a].every((r) => b.has(r)), 'whichever restaurant is picked first also sells the second dish');
});

test('what the labels of the held-out conversations take for granted is true of the menu', () => {
  const chat = (id: string) => CHATS_NEW.find((c) => c.id === id)!;
  const sold = (c: Chat, name: string) => candidates(c, (d) => d.name.includes(name));
  const places = (c: Chat, name: string) => new Set(sold(c, name).map((d) => d.restaurant_id));
  assert.equal(CHATS_NEW.length, 20);
  assert.equal(new Set([...CHATS, ...CHATS_NEW].map((c) => c.id)).size, 30, 'every id is used once');
  for (const c of CHATS_NEW) assert.ok(c.say.length >= 2 && c.say.length <= 4, c.id);

  const swap = chat('swap, sold elsewhere');
  assert.ok(places(swap, 'Mutton Biryani').isDisjointFrom(places(swap, 'Idli Sambar')), 'no restaurant sells both');
  const side = chat('a side, then more of it');
  assert.ok(places(side, 'Medu Vada').isSubsetOf(places(side, 'Idli Sambar')), 'whichever restaurant is picked first also sells the side');
  const two = chat('removes one of two');
  assert.ok(places(two, 'Vada Pav').intersection(places(two, 'Pani Puri')).size, 'some restaurant sells both');

  const thali = chat('cheaper, another dish'), price = (name: string) => sold(thali, name).map((d) => d.price);
  assert.equal(Math.min(...price('Veg Thali')), 319);
  assert.ok(Math.min(...price('Biryani')) < 319, 'a cheaper biryani exists whichever thali was picked first');
  const mild = chat('less spicy');
  assert.equal(Math.min(...sold(mild, 'Chettinad Chicken').map((d) => d.spice_level)), 3);
  assert.ok(candidates(mild, mild.cart[0].is).some((d) => d.spice_level < 3), 'a milder chicken dish exists whichever was picked first');
  const budget = chat('Hinglish, budget comes late');
  assert.ok(sold(budget, 'Prawn Curry').every((d) => d.price > 250), 'every prawn curry is over the budget');

  const all = (name: string) => [...dishes.values()].filter((d) => d.name.includes(name));
  assert.ok(all('Mutton Biryani').every((d) => restaurants.get(d.restaurant_id).city !== 'Pune'), 'no mutton biryani in Pune');
  assert.ok(!all('Momo').length, 'no momos anywhere');
  assert.ok(all('Paneer Biryani').every((d) => d.allergens.includes('tree_nut')), 'the first biryani is unsafe once the allergy is known');
  assert.ok(all('Dal Makhani').every((d) => !d.jain_friendly), 'the dal is not Jain');
  assert.ok(all('Chicken Kathi Roll').every((d) => d.allergens.includes('egg')), 'the saved allergy rules out every roll');
  assert.ok(all('Rava Upma').every((d) => d.allergens.includes('tree_nut')), 'the true answer is yes');
});
