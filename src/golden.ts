// Chats a person chose to save as test cases. Nothing is saved without their tap.
// A saved chat has no user id and only the day it was saved. It is not anonymous to us: the chat it came from stays on the
// account until the person starts a new chat, and its text could match it. The page says this.
import { randomUUID } from 'node:crypto';
import type { User } from './auth.ts';
import type { Db } from './db.ts';
import type { ChatMessage } from './llm.ts';
import { AppError } from './rules.ts';

/** Removes what could name or reach a person, as far as patterns can. A name, or an address other than the saved one, stays, so the page asks the person to check. */
export function redact(text: string, user: Pick<User, 'address' | 'email'>) {
  const words = (s: string | null) => s?.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const address = words(user.address), email = words(user.email);
  // Only letters and digits are in these patterns, so nothing needs escaping. Between the words any punctuation may stand.
  const between = '[^\\p{L}\\p{N}]+', any = `(?:${[...new Set(address)].sort((a, b) => b.length - a.length).join('|')})`;
  // The whole email, and any two or more words of the address in a row: "12 MG Road" goes when the address is "12 MG Road, Camp".
  // The words are listed once, so a 300-character address stays quick. Listing every run of them once held up the server for seconds.
  const known = [email.join(between), address.length > 1 ? `${any}(?:${between}${any})+` : address.join('')].filter(Boolean);
  const out = known.length ? text.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${known.join('|')})(?![\\p{L}\\p{N}])`, 'giu'), '[removed]') : text;
  return out
    .replace(/[\p{L}\p{M}\p{N}_.+-]+@[\p{L}\p{N}_.-]*[\p{L}\p{N}]/gu, '[email]') // also a payment id such as asha@okaxis
    .replace(/[\w.+-]+\s*[([]?\bat\b[)\]]?\s*[\w-]+\s*[([]?\bdot\b[)\]]?\s*\w+/gi, '[email]') // ravi at example dot com
    .replace(/[+(]*\p{Nd}(?:[^\p{L}\p{N}]{0,3}\p{Nd}){7,}/gu, '[phone]'); // 8 or more digits in any script and grouping: phones, cards
}

/** Stored without the user's id. The profile keeps only the fields a test needs. */
export async function saveChat(db: Db, user: User, messages: ChatMessage[], note: string | null) {
  const kept = messages.flatMap((m) =>
    m.role === 'user' ? [{ role: 'user', content: redact(m.content, user) }]
    : m.role === 'assistant' ? [{ role: 'assistant', content: redact(m.content, user), tools: m.tool_calls?.map((c) => c.function.name) ?? [] }]
    : []);
  if (!kept.some((m) => m.role === 'user')) throw new AppError('empty_chat', 'There is nothing to save yet. Ask Genie something first.', 400);
  const profile = { diet: user.diet, allergens: user.allergens, city: user.city, ...(user.budget ? { budget: user.budget } : {}) };
  const id = randomUUID();
  // Only the day, so the time cannot be matched to the account's other rows.
  await db.query(`INSERT INTO saved_chats (id, profile, messages, note, created_at) VALUES ($1, $2::text::jsonb, $3::text::jsonb, $4, date_trunc('day', now()))`,
    [id, JSON.stringify(profile), JSON.stringify(kept), note ? redact(note, user) : null]);
  return { saved: true, id };
}
