import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Db } from './db.ts';
import { AppError, CITIES, DIETS, parseAllergens, travelMinutes, type Diet, type Limits } from './rules.ts';

const kdf = promisify(scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** web: a person on our page. assistant: /mcp only. eval: the contest's test tokens, which may do both and are never held for approval. */
export type Scope = 'web' | 'assistant' | 'eval';
export interface User {
  id: string; email: string | null; address: string; city: string; lat: number; lng: number;
  diet: Diet; allergens: string[]; budget: number | null;
  token?: { id: string; scope: Scope; name: string | null } & AssistantLimits; // the token this request came with
  limits?: Limits; // stated in the current chat, on top of the profile
}
/** What the person allowed when connecting an assistant. Null means no limit beyond the profile's. */
export interface AssistantLimits { max_day: number | null; restaurants: string[] | null; expires_at: string }
const COLS = 'id, email, address, city, lat, lng, diet, allergens, budget';

// Profiles also come from other people's scripts, so common spellings are accepted. Anything unclear is still an error.
const DIET_WORDS: Record<string, Diet> = { vegetarian: 'veg', pureveg: 'veg', nonvegetarian: 'nonveg', egg: 'eggetarian', eggitarian: 'eggetarian', omnivore: 'nonveg', any: 'nonveg' };
const diet = z.preprocess((v) => {
  const word = String(v).toLowerCase().replace(/[^a-z]/g, '');
  return Object.hasOwn(DIET_WORDS, word) ? DIET_WORDS[word] : word;
}, z.enum(DIETS));
const allergens = z.array(z.string()).nullish().transform((list) => (list ?? []).filter((a) => !/^\s*(none|no|nil)?\s*$/i.test(a)));
/** A number, or text that is a number. No budget, empty text, or 0, means none is set. Anything else, such as true or a list, is an error. */
const budget = z.preprocess((v) => (typeof v === 'string' ? (v.trim() === '' ? null : Number(v)) : v), z.number().nonnegative().max(1_000_000).nullish())
  .transform((n) => Math.floor(n ?? 0) || null);

export const CITY_WORDS: Record<string, string> = { bangalore: 'bengaluru', bombay: 'mumbai', madras: 'chennai', 'new delhi': 'delhi' };
const city = z.string().transform((s, ctx) => {
  const word = s.split(',')[0].trim().toLowerCase();
  const wanted = Object.hasOwn(CITY_WORDS, word) ? CITY_WORDS[word] : word;
  const hit = Object.keys(CITIES).find((c) => c.toLowerCase() === wanted);
  if (!hit) { ctx.addIssue({ code: 'custom', message: `Twiggy delivers in ${Object.keys(CITIES).join(', ')}` }); return z.NEVER; }
  return hit;
});
export const Profile = z.object({
  diet, allergens, city, budget,
  address: z.string().trim().min(3).max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
/** Two things a caller may send that the data has no label for, turned into what the labels can check before anything is validated.
 *  "vegan" becomes vegetarian with no dairy, as in chat. Every key that looks like "allergens" is read, and one name may come without a list. */
function asLabelled(body: unknown) {
  if (!body || typeof body !== 'object') return body;
  const sent = body as Record<string, unknown>, keys = Object.keys(sent).filter((k) => /al+erg/i.test(k));
  const rest = Object.fromEntries(Object.entries(sent).filter(([k]) => !keys.includes(k)));
  const lists = keys.map((k) => sent[k]).map((v) => (typeof v === 'string' ? v.split(',') : v)).filter((v) => v != null);
  const list = lists.every(Array.isArray) ? lists.flat() : lists.find((v) => !Array.isArray(v)); // anything else is refused below
  const vegan = String(rest.diet).toLowerCase().replace(/[^a-z]/g, '') === 'vegan';
  if (!vegan) return { ...rest, allergens: list };
  return { ...rest, diet: 'veg', allergens: Array.isArray(list) ? [...list, 'dairy'] : list };
}
export const ProfileInput = z.preprocess(asLabelled, Profile);
export const SignupInput = z.preprocess(asLabelled, Profile.extend({ email: z.email().max(254).toLowerCase(), password: z.string().min(8).max(200) }));
export const AssistantInput = z.object({
  name: z.string().trim().min(1).max(40),
  max_day: z.number().int().positive().max(100_000).nullish(),
  until: z.iso.datetime().nullish().refine((t) => !t || new Date(t) > new Date(), 'The end date must be in the future.'),
  restaurants: z.array(z.string().trim().toUpperCase().regex(/^R\d{3}$/)).min(1).max(20).nullish(),
});
export const LoginInput = z.object({ email: z.email().max(254).toLowerCase(), password: z.string().max(200) });

/** Without coordinates, the address is taken to be the city centre. A point far outside the city would make every delivery time nonsense. */
function profileValues(p: z.output<typeof ProfileInput>) {
  if ((p.lat === undefined) !== (p.lng === undefined)) throw new AppError('bad_request', 'Send both lat and lng, or neither.');
  const [lat, lng] = p.lat !== undefined && p.lng !== undefined ? [p.lat, p.lng] : CITIES[p.city];
  const [centreLat, centreLng] = CITIES[p.city];
  if (travelMinutes({ lat: centreLat, lng: centreLng }, { lat, lng }) > 240) throw new AppError('bad_request', `These coordinates are not in ${p.city}.`);
  return [p.address ?? `City centre, ${p.city}`, p.city, lat, lng, p.diet, JSON.stringify(parseAllergens(p.allergens)), p.budget];
}

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await kdf(password, salt, 64)).toString('hex')}`;
}

export async function createUser(db: Db, profile: z.output<typeof ProfileInput>, login?: { email: string; password: string }): Promise<string> {
  const id = randomUUID();
  const { rows } = await db.query(
    `INSERT INTO users (id, email, password_hash, address, city, lat, lng, diet, allergens, budget)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text::jsonb,$10) ON CONFLICT (email) DO NOTHING RETURNING id`,
    [id, login?.email ?? null, login ? await hashPassword(login.password) : null, ...profileValues(profile)]);
  if (!rows.length) throw new AppError('email_taken', 'An account with this email already exists.', 409);
  return issueToken(db, id, login ? 'web' : 'eval');
}

export async function updateProfile(db: Db, userId: string, profile: z.output<typeof ProfileInput>) {
  await db.query('UPDATE users SET address=$2, city=$3, lat=$4, lng=$5, diet=$6, allergens=$7::text::jsonb, budget=$8 WHERE id=$1',
    [userId, ...profileValues(profile)]);
}

export async function login(db: Db, email: string, password: string): Promise<string> {
  const { rows } = await db.query('SELECT id, password_hash FROM users WHERE email=$1', [email]);
  const [salt, want] = (rows[0]?.password_hash ?? `none:${'0'.repeat(128)}`).split(':');
  const ok = timingSafeEqual(await kdf(password, salt, 64), Buffer.from(want, 'hex'));
  if (!ok || !rows[0]) throw new AppError('bad_login', 'Wrong email or password.', 401);
  return issueToken(db, rows[0].id, 'web');
}

/** Only the token's hash is stored, so a leaked database does not leak usable tokens. An assistant may be given an earlier end. */
async function issueToken(db: Db, userId: string, scope: Scope, a?: z.output<typeof AssistantInput>): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query(`INSERT INTO tokens (hash, user_id, expires_at, scope, name, max_day, restaurants)
     VALUES ($1, $2, LEAST(now() + interval '60 days', $5::timestamptz), $3, $4, $6, $7::text::jsonb)`,
    [sha(token), userId, scope, a?.name ?? null, a?.until ?? null, a?.max_day ?? null, a?.restaurants ? JSON.stringify([...new Set(a.restaurants)]) : null]);
  return token;
}

export const connectAssistant = (db: Db, userId: string, assistant: z.output<typeof AssistantInput>) => issueToken(db, userId, 'assistant', assistant);

export async function assistants(db: Db, userId: string) {
  const [setting, list] = await Promise.all([
    db.query('SELECT ask_first FROM users WHERE id=$1', [userId]),
    db.query(`SELECT token_id AS id, name, created_at, max_day, restaurants, expires_at FROM tokens WHERE user_id=$1 AND scope='assistant' AND expires_at > now() ORDER BY created_at`, [userId]),
  ]);
  return { ask_first: setting.rows[0].ask_first as boolean, assistants: list.rows };
}

/** Its approval requests go with it (ON DELETE CASCADE), so a revoked assistant leaves nothing to approve. */
export async function revokeAssistant(db: Db, userId: string, tokenId: string) {
  const { rows } = await db.query(`DELETE FROM tokens WHERE user_id=$1 AND scope='assistant' AND token_id::text=$2 RETURNING token_id`, [userId, tokenId]);
  if (!rows[0]) throw new AppError('not_found', 'No such assistant.', 404);
}

export async function userFromHeader(db: Db, header: string | undefined): Promise<User> {
  const token = /^Bearer (\S+)$/i.exec(header ?? '')?.[1];
  const { rows } = token
    ? await db.query(`SELECT ${COLS}, json_build_object('id', token_id, 'scope', scope, 'name', name, 'max_day', max_day, 'restaurants', restaurants, 'expires_at', expires_at) AS token
       FROM tokens JOIN users ON users.id = user_id WHERE hash=$1 AND expires_at > now()`, [sha(token)])
    : { rows: [] };
  if (!rows[0]) throw new AppError('unauthorized', 'Send a valid token as "Authorization: Bearer <token>".', 401);
  return rows[0];
}
