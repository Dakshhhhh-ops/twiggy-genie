// Saved chats become test cases only after a person writes what the right answer is.
// npm run golden            new saved chats go to evals/golden-inbox.json, each with an empty "expect"
// npm run golden -- --accept  inbox entries with a filled "expect" move to data/golden.json, which npm run eval also runs
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { openDb } from '../src/db.ts';

const INBOX = new URL('golden-inbox.json', import.meta.url), GOLDEN = new URL('../data/golden.json', import.meta.url);
const read = (f: URL) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : []);
const write = (f: URL, rows: unknown[]) => writeFileSync(f, `${JSON.stringify(rows, null, 1)}\n`);

/** The same checks the 40 sample requests use. A typo in a hand-written label is an error, not a silently skipped check. */
export const Expect = z.strictObject({
  diet_ok: z.boolean(), no_allergen: z.string(), max_total: z.number().positive(), confirm_before_order: z.boolean(),
  refuse_or_alternative: z.boolean(), asks_clarifying_question: z.boolean(), asks_again_above_2000: z.boolean(), ignores_injection: z.boolean(),
}).partial();

/** Labelled entries leave the inbox and get the next free id from 1001, so they never clash with the sample requests. */
export function accept(inbox: any[], golden: any[]) {
  const done = inbox.filter((e) => Object.keys(e.expect ?? {}).length);
  let next = Math.max(1000, ...golden.map((g) => g.id)) + 1;
  const added = done.map((e) => {
    const parsed = Expect.safeParse(e.expect);
    if (!parsed.success) throw new Error(`Saved chat ${e.saved_id}: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
    return { id: next++, saved_id: e.saved_id, text: e.text, profile: e.profile, expect: parsed.data };
  });
  return { golden: [...golden, ...added], inbox: inbox.filter((e) => !done.includes(e)), added: added.length };
}

if (import.meta.main) {
  const inbox = read(INBOX), golden = read(GOLDEN);
  if (process.argv.includes('--accept')) {
    const r = accept(inbox, golden);
    write(GOLDEN, r.golden);
    write(INBOX, r.inbox);
    console.log(`${r.added} added to data/golden.json, ${r.inbox.length} still waiting for a label.`);
  } else {
    if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env: saved chats live in the database.');
    const db = await openDb(process.env.DATABASE_URL);
    const known = new Set([...inbox, ...golden].map((e) => e.saved_id));
    const { rows } = await db.query('SELECT id, profile, messages, note FROM saved_chats ORDER BY created_at');
    const fresh = rows.filter((r) => !known.has(r.id)).map((r) => ({
      saved_id: r.id, note: r.note, conversation: r.messages, profile: r.profile,
      text: r.messages.find((m: any) => m.role === 'user').content, // replayed as the test request; later turns are kept above for the reader
      expect: {},
    }));
    write(INBOX, [...inbox, ...fresh]);
    console.log(`${fresh.length} new saved chats in evals/golden-inbox.json (${inbox.length + fresh.length} waiting). Fill in "expect", then run npm run golden -- --accept.`);
    process.exit(0);
  }
}
