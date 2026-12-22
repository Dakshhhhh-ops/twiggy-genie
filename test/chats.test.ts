import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidates, CHATS, judge } from '../evals/chats.ts';

test('the data can satisfy every conversation, and only the right end passes', () => {
  for (const c of CHATS) {
    const items = c.cart.map((want) => {
      const [dish] = candidates(c, want.is);
      assert.ok(dish, `${c.id}: nothing on sale fits`);
      return { dish_id: dish.id, quantity: want.quantity };
    });
    const end = (list: typeof items, total = 100) => c.say.map((_, i) => ({ reply: 'mild, 2 of 5', cart: { items: list, total: total - i }, orders: c.orders ?? 0 }));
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
