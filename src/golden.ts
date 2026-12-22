// Chats a person chose to save as test cases. Nothing is saved without their tap.
// A saved chat has no user id and only the day it was saved. It is not anonymous to us: the chat it came from stays on the
// account until the person starts a new chat, and its text could match it. The page says this.
import { randomUUID } from 'node:crypto';
import type { User } from './auth.ts';
import type { Db } from './db.ts';
import type { ChatMessage } from './llm.ts';
import { AppError } from './rules.ts';

/** Text that could name or reach a person is replaced before it is stored. */
export function redact(text: string, user: Pick<User, 'address' | 'email'>) {
  let out = text;
  // Matched by its words, so "Flat 9, 12th Main" also catches "flat 9 12th main".
  for (const known of [user.address, user.email]) {
    const words = known?.match(/[\p{L}\p{N}]+/gu);
    if (words?.length) out = out.replace(new RegExp(words.join('[^\\p{L}\\p{N}]+'), 'giu') /* words are letters and digits only, so nothing needs escaping */, '[removed]');
  }
  return out
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]')
    .replace(/(?:\+?91[\s-]?)?\b\d{5}[\s-]?\d{5}\b/g, '[phone]');
}

/** Stored without the user's id, so a saved chat cannot be linked to an account. The profile keeps only the fields a test needs. */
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
