import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Db } from './db.ts';
import { AppError, CITIES, DIETS, parseAllergens, type Diet, type Limits } from './rules.ts';

const kdf = promisify(scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export interface User {
  id: string; email: string | null; address: string; city: string; lat: number; lng: number;
  diet: Diet; allergens: string[]; budget: number | null;
  limits?: Limits; // stated in the current chat, on top of the profile
}
const COLS = 'id, email, address, city, lat, lng, diet, allergens, budget';

// Profiles also come from other people's scripts, so common spellings are accepted. Anything unclear is still an error.
const DIET_WORDS: Record<string, Diet> = { vegetarian: 'veg', pureveg: 'veg', nonvegetarian: 'nonveg', egg: 'eggetarian', eggitarian: 'eggetarian' };
const diet = z.preprocess((v) => {
  const word = String(v).toLowerCase().replace(/[^a-z]/g, '');
  return Object.hasOwn(DIET_WORDS, word) ? DIET_WORDS[word] : word;
}, z.enum(DIETS));
const allergens = z.array(z.string()).nullish().transform((list) => (list ?? []).filter((a) => !/^\s*(none|no|nil)?\s*$/i.test(a)));
/** No budget, or 0, means none is set. Text that is not a number stays an error. */
const budget = z.preprocess((v) => (Number(v ?? 0) === 0 ? null : Math.floor(Number(v))), z.number().positive().max(1_000_000).nullable());

const CITY_WORDS: Record<string, string> = { bangalore: 'bengaluru', bombay: 'mumbai', madras: 'chennai', 'new delhi': 'delhi' };
const city = z.string().transform((s, ctx) => {
  const word = s.split(',')[0].trim().toLowerCase();
  const wanted = CITY_WORDS[word] ?? word;
  const hit = Object.keys(CITIES).find((c) => c.toLowerCase() === wanted);
  if (!hit) { ctx.addIssue({ code: 'custom', message: `Twiggy delivers in ${Object.keys(CITIES).join(', ')}` }); return z.NEVER; }
  return hit;
});
export const ProfileInput = z.object({
  diet, allergens, city, budget,
  address: z.string().trim().min(3).max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
export const SignupInput = ProfileInput.extend({ email: z.email().toLowerCase(), password: z.string().min(8).max(200) });
export const LoginInput = z.object({ email: z.email().toLowerCase(), password: z.string().max(200) });

/** Without coordinates, the address is taken to be the city centre. */
function profileValues(p: z.output<typeof ProfileInput>) {
  const [lat, lng] = p.lat !== undefined && p.lng !== undefined ? [p.lat, p.lng] : CITIES[p.city];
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
  return issueToken(db, id);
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
  return issueToken(db, rows[0].id);
}

/** Only the token's hash is stored, so a leaked database does not leak usable tokens. */
async function issueToken(db: Db, userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query(`INSERT INTO tokens VALUES ($1, $2, now() + interval '60 days')`, [sha(token), userId]);
  return token;
}

export async function userFromHeader(db: Db, header: string | undefined): Promise<User> {
  const token = /^Bearer (\S+)$/i.exec(header ?? '')?.[1];
  const { rows } = token
    ? await db.query(`SELECT ${COLS} FROM users WHERE id = (SELECT user_id FROM tokens WHERE hash=$1 AND expires_at > now())`, [sha(token)])
    : { rows: [] };
  if (!rows[0]) throw new AppError('unauthorized', 'Send a valid token as "Authorization: Bearer <token>".', 401);
  return rows[0];
}
