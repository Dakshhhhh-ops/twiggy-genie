// Chats a person chose to save as test cases. Nothing is saved without their tap, and nothing saved can be traced back to them.
import { randomUUID } from 'node:crypto';
import type { User } from './auth.ts';
import type { Db } from './db.ts';
import type { ChatMessage } from './llm.ts';
import { AppError } from './rules.ts';

/** Text that could name or reach a person is replaced before it is stored. */
export function redact(text: string, user: Pick<User, 'address' | 'email'>) {
  let out = text;
  for (const known of [user.address, user.email]) if (known) out = out.split(known).join('[removed]');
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
  await db.query('INSERT INTO saved_chats (id, profile, messages, note) VALUES ($1, $2::text::jsonb, $3::text::jsonb, $4)',
    [id, JSON.stringify(profile), JSON.stringify(kept), note ? redact(note, user) : null]);
  return { saved: true, id };
}
