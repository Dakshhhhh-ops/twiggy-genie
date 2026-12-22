import { readFileSync } from 'node:fs';
import pg from 'pg';

export interface Queryable { query(text: string, params?: unknown[]): Promise<{ rows: any[] }> }
export interface Db extends Queryable { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY, email text UNIQUE, password_hash text,
  address text NOT NULL, city text NOT NULL, lat float8 NOT NULL, lng float8 NOT NULL,
  diet text NOT NULL, allergens jsonb NOT NULL, budget int, ask_first boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS tokens (
  hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, expires_at timestamptz NOT NULL,
  scope text NOT NULL CHECK (scope IN ('web', 'assistant', 'eval')), name text,
  token_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS restaurants (
  id text PRIMARY KEY, name text NOT NULL, city text NOT NULL, cuisine text NOT NULL, description text NOT NULL,
  lat float8 NOT NULL, lng float8 NOT NULL, rating float8 NOT NULL, open_hours text NOT NULL,
  is_open boolean NOT NULL, price_band int NOT NULL);
CREATE TABLE IF NOT EXISTS dishes (
  id text PRIMARY KEY, restaurant_id text NOT NULL REFERENCES restaurants, name text NOT NULL, veg_type text NOT NULL,
  jain_friendly boolean NOT NULL, spice_level int NOT NULL, allergens jsonb NOT NULL, price int NOT NULL,
  prep_minutes int NOT NULL, rating float8 NOT NULL);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, dish_id text NOT NULL REFERENCES dishes,
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 50), PRIMARY KEY (user_id, dish_id));
CREATE TABLE IF NOT EXISTS confirmations (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, snapshot text NOT NULL,
  step int NOT NULL, table_code text, expires_at timestamptz NOT NULL, used boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, restaurant_id text NOT NULL REFERENCES restaurants,
  items jsonb NOT NULL, total int NOT NULL, address text NOT NULL, eta_minutes int NOT NULL,
  placed_at timestamptz NOT NULL DEFAULT now(), cancelled_at timestamptz);
CREATE TABLE IF NOT EXISTS approvals (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  token_id uuid NOT NULL REFERENCES tokens (token_id) ON DELETE CASCADE, confirmation_id uuid NOT NULL REFERENCES confirmations,
  preview jsonb NOT NULL, status text NOT NULL DEFAULT 'WAITING', reason text, order_id uuid REFERENCES orders,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS chats (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE, messages jsonb NOT NULL, pending text, limits jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS tables (
  code text PRIMARY KEY, host_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, cap int, version int NOT NULL DEFAULT 1,
  order_id uuid REFERENCES orders, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS diners (
  id uuid PRIMARY KEY, code text NOT NULL REFERENCES tables ON DELETE CASCADE, key_hash text, name text NOT NULL,
  diet text NOT NULL, allergens jsonb NOT NULL, budget int, craving text NOT NULL, avoid jsonb NOT NULL DEFAULT '[]', foods jsonb NOT NULL DEFAULT '{}', joined_at timestamptz NOT NULL DEFAULT now());
-- Chats a person chose to save as test cases. No user id: a saved chat cannot be traced to an account.
CREATE TABLE IF NOT EXISTS saved_chats (
  id uuid PRIMARY KEY, profile jsonb NOT NULL, messages jsonb NOT NULL, note text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS hits (key text PRIMARY KEY, n int NOT NULL, resets_at timestamptz NOT NULL);
-- An assistant's limits, set by the person who connected it. Added later, so older databases get them here.
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS max_day int, ADD COLUMN IF NOT EXISTS restaurants jsonb;
-- The assistant that placed an order, so its spending in a day adds up and it can cancel only its own orders.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS token_id uuid;
CREATE INDEX IF NOT EXISTS orders_by_user ON orders (user_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS approvals_by_user ON approvals (user_id, created_at DESC);`;

/** Postgres when a URL is given, otherwise an in-process Postgres (PGlite) for development and tests. */
export async function openDb(url?: string): Promise<Db> {
  let db: Db;
  if (url) {
    const pool = new pg.Pool({ connectionString: url, max: 5 });
    pool.on('error', (e) => console.warn(`Idle database connection lost: ${e.message}`)); // the pool reconnects by itself
    db = {
      query: (t, p) => pool.query(t, p),
      async tx(fn) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn(c);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        } finally { c.release(); }
      },
    };
    // One round trip, and a lock so that instances starting together do not create the same table twice.
    await db.query(`BEGIN; SELECT pg_advisory_xact_lock(2026); ${SCHEMA} COMMIT;`);
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const lite = new PGlite();
    await lite.exec(SCHEMA);
    db = { query: (t, p) => lite.query(t, p), tx: (fn) => lite.transaction((t) => fn(t as Queryable)) as Promise<any> };
  }
  await seed(db);
  return db;
}

async function seed(db: Db) {
  const { rows } = await db.query('SELECT count(*)::int AS n FROM dishes');
  if (rows[0].n > 0) return;
  const read = (f: string) => readFileSync(new URL(`../data/${f}.json`, import.meta.url), 'utf8');
  await db.tx(async (q) => {
    for (const table of ['restaurants', 'dishes'])
      await q.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table}, $1::text::jsonb) ON CONFLICT DO NOTHING`, [read(table)]);
  });
}
