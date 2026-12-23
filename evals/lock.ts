// Does the lock on the user's row work on a real Postgres server? The unit tests cannot tell: their in-memory Postgres runs one transaction at a time.
// Each round is a new user with one cart and two previews. Ten place_order calls arrive together, and exactly one order may exist afterwards.
//   npm run lock      needs DATABASE_URL. It makes a few test users there and deletes them, with their orders, at the end.
import { randomUUID } from 'node:crypto';
import type { User } from '../src/auth.ts';
import { createCommerce } from '../src/commerce.ts';
import { openDb } from '../src/db.ts';

const ROUNDS = 8, AT_ONCE = 10;
if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL: this test is about a real Postgres server.');
const db = await openDb(process.env.DATABASE_URL), shop = await createCommerce(db);
const made: string[] = [], orders: number[] = [], unexpected = new Set<string>();
try {
  for (let round = 0; round < ROUNDS; round++) {
    const id = randomUUID();
    const { rows } = await db.query(`INSERT INTO users (id, address, city, lat, lng, diet, allergens) VALUES ($1, 'Lock test', 'Bengaluru', 12.968, 77.5871, 'veg', '[]') RETURNING *`, [id]);
    made.push(id);
    const user = rows[0] as User;
    await shop.addToCart(user, 'D0001', 1);
    const ids = [(await shop.preview(user)).confirmation_id, (await shop.preview(user)).confirmation_id];
    await Promise.all(Array.from({ length: AT_ONCE }, (_, i) => shop.place(user, ids[i % 2]).catch((e) => {
      if (!['invalid_confirmation', 'empty_cart', 'cart_changed'].includes(e.code)) unexpected.add(`${e.code}: ${e.message}`);
    })));
    orders.push((await db.query('SELECT count(*)::int AS n FROM orders WHERE user_id=$1', [id])).rows[0].n);
    console.log(`round ${round + 1}: ${AT_ONCE} calls at once -> ${orders.at(-1)} order${orders.at(-1) === 1 ? '' : 's'}`);
  }
} finally {
  await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [made]); // their carts, previews and orders go with them
}
const good = orders.every((n) => n === 1) && !unexpected.size;
console.log(`Orders after ${AT_ONCE} place_order calls at once, in ${ROUNDS} rounds: ${orders.join(', ')}. ${good ? 'One each: the lock works.' : 'NOT one each.'}`);
if (unexpected.size) console.log('Unexpected errors:', [...unexpected].join(' | '));
process.exit(good ? 0 : 1);
