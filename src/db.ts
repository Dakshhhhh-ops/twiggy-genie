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
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE, messages jsonb NOT NULL, limits jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS tables (
  code text PRIMARY KEY, host_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, cap int, version int NOT NULL DEFAULT 1,
  order_id uuid REFERENCES orders, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS diners (
  id uuid PRIMARY KEY, code text NOT NULL REFERENCES tables ON DELETE CASCADE, key_hash text, name text NOT NULL,
  diet text NOT NULL, allergens jsonb NOT NULL, budget int, craving text NOT NULL, avoid jsonb NOT NULL DEFAULT '[]', foods jsonb NOT NULL DEFAULT '{}', joined_at timestamptz NOT NULL DEFAULT now());
-- Chats a person chose to save as test cases. No user id and only the day. That is not anonymous: see golden.ts.
CREATE TABLE IF NOT EXISTS saved_chats (
  id uuid PRIMARY KEY, profile jsonb NOT NULL, messages jsonb NOT NULL, note text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS hits (key text PRIMARY KEY, n int NOT NULL, resets_at timestamptz NOT NULL);
-- An assistant's limits, set by the person who connected it. Added later, so older databases get them here.
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS max_day int, ADD COLUMN IF NOT EXISTS restaurants jsonb;
-- The assistant that placed an order, so its spending in a day adds up and it can cancel only its own orders.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS token_id uuid;
-- The question the next chat message may answer: an order or a food. It replaces "pending", which held only a confirmation id.
ALTER TABLE chats ADD COLUMN IF NOT EXISTS waiting jsonb;
-- Goes up with every saved turn, so of two messages sent together the slower one cannot overwrite the other.
ALTER TABLE chats ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS orders_by_user ON orders (user_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS approvals_by_user ON approvals (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS confirmations_by_user ON confirmations (user_id);
CREATE INDEX IF NOT EXISTS orders_by_token ON orders (token_id) WHERE token_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS diners_by_table ON diners (code);
CREATE INDEX IF NOT EXISTS tables_by_host ON tables (host_id);
CREATE INDEX IF NOT EXISTS tokens_by_user ON tokens (user_id);
CREATE INDEX IF NOT EXISTS approvals_by_token ON approvals (token_id);
CREATE INDEX IF NOT EXISTS approvals_by_confirmation ON approvals (confirmation_id);
-- Old rows are cleared at each start: rate-limit counters a day after they ran out, and previews a day after they expired unless an approval points at them.
DELETE FROM hits WHERE resets_at < now() - interval '1 day';
DELETE FROM confirmations c WHERE expires_at < now() - interval '1 day' AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.confirmation_id = c.id);`;

/** Postgres when a URL is given, otherwise an in-process Postgres (PGlite) for development and tests. */
export async function openDb(url?: string): Promise<Db> {
  let db: Db;
  if (url) {
    // Time limits, so a database that hangs fails a request in seconds and does not hold it until the platform gives up.
    // query_timeout is kept by this client. statement_timeout would be sent to the server at connect, and a connection pooler may refuse that.
    const pool = new pg.Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 10_000, query_timeout: 15_000 });
    pool.on('error', (e) => console.warn(`Idle database connection lost: ${e.message}`)); // the pool reconnects by itself
    db = {
      query: (t, p) => pool.query(t, p),
      async tx(fn) {
        const c = await pool.connect();
        // A connection that drops while we hold it emits "error". With no listener, Node would stop the whole server.
        const lost = () => {};
        c.on('error', lost);
        let broken = false;
        try {
          await c.query('BEGIN');
          const out = await fn(c);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK').catch(() => { broken = true; }); // the first error is the one to report
          throw e;
        } finally {
          c.removeListener('error', lost);
          c.release(broken); // a broken connection is thrown away, not reused
        }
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
