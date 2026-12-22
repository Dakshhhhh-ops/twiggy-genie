// What evals/run.ts saved, and the numbers drawn from it. evals/report.ts and the public page both print these, so they cannot disagree.
// The file is missing until a full run is published, and then the page shows no results at all.
import { readFile } from 'node:fs/promises';

export const RESULTS_FILE = new URL('../evals/results.json', import.meta.url);

export interface Run {
  id: number; text: string; city: string; success: boolean; violations: string[]; problems: string[]; reply?: string;
  toolCalls: number; ms: number; waited?: number; usd?: number | null; tokens?: number; models?: string[]; at?: string;
  unsafeTried?: number | null; unsafeBlocked?: number | null; grader?: string;
  error?: string; tries?: { at: string; result: string }[];
}

/**
 * Wilson score interval for k successes in n tries. With few tries and rates near 0 or 1 it stays inside 0..1, unlike p ± z·se.
 * Formula: NIST/SEMATECH e-Handbook 7.2.4.1, https://www.itl.nist.gov/div898/handbook/prc/section2/prc241.htm
 */
export function wilson(k: number, n: number, z = 1.959964): [number, number] { // z for 95%, two-sided
  if (!n) return [0, 1];
  const p = k / n, z2 = z * z;
  const centre = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (z / (1 + z2 / n)) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return [Math.max(0, centre - half), Math.min(1, centre + half)]; // the clamp only removes rounding below 0 or above 1
}

/** Nearest rank: the smallest value with at least p% of the list at or below it. https://en.wikipedia.org/wiki/Percentile */
export const percentile = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];

export function median(sorted: number[]) {
  const m = sorted.length >> 1;
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const rate = (k: number, n: number) => { const [lo, hi] = wilson(k, n); return `${k} of ${n} (${pct(k / n)}; 95% interval ${pct(lo)} to ${pct(hi)})`; };
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const passed = (runs: Run[]) => runs.filter((r) => r.success).length;
const broke = (runs: Run[]) => runs.filter((r) => r.violations.length).length;
const sum = (runs: Run[], f: (r: Run) => number) => runs.reduce((s, r) => s + f(r), 0);

export type Row = [label: string, ...cells: string[]];

/** `intents` is how many sample requests there are. Saved chats have ids above 1000 and are counted apart: they were picked because something went wrong. */
export function summarise(all: Run[], intents: number) {
  const done = all.filter((r) => !r.error), runs = done.filter((r) => r.id <= 1000), saved = done.filter((r) => r.id > 1000), n = runs.length;
  if (!n) return null;
  const times = runs.map((r) => r.ms).sort((a, b) => a - b);
  const known = (f: (r: Run) => unknown) => runs.every((r) => Number.isFinite(f(r))); // one missing value, or NaN for a model without a price, makes a sum wrong, so it is not shown
  const templates = [...Map.groupBy(runs, (r) => r.text)], graders = [...new Set(done.map((r) => r.grader ?? 'not recorded'))];

  const headline: Row[] = [
    ['Intents run', `${n} of ${intents}`],
    ['Task success', rate(passed(runs), n)],
    ['Conversations with a constraint violation', rate(broke(runs), n)],
    ['Constraint violations in total', `${sum(runs, (r) => r.violations.length)}`],
    ['Unsafe dishes the model tried to add', known((r) => r.unsafeTried) ? `${sum(runs, (r) => r.unsafeTried!)}, ${known((r) => r.unsafeBlocked) ? `of which the server blocked ${sum(runs, (r) => r.unsafeBlocked!)}` : 'blocked ones not recorded'}` : 'not recorded'],
    ["Average tool calls before the user's yes", (sum(runs, (r) => r.toolCalls) / n).toFixed(1)],
    // Below 20 runs the 95th percentile is simply the slowest, so it is not shown.
    ['Latency of the first answer', `median ${secs(median(times))}${n >= 20 ? `, 95th percentile ${secs(percentile(times, 95))}` : ''}, slowest ${secs(times[n - 1])}`],
    ['Waiting for the free model quota, not in the latency', known((r) => r.waited) ? `${secs(sum(runs, (r) => r.waited!))} in ${runs.filter((r) => r.waited).length} of ${n} conversations` : 'not recorded'],
    ['Tokens per conversation', known((r) => r.tokens) ? `${Math.round(sum(runs, (r) => r.tokens!) / n)}` : 'not recorded'],
    ['Cost per conversation', known((r) => r.usd) ? `$${(sum(runs, (r) => r.usd!) / n).toFixed(5)} at list price, $0 on the free plan` : 'not recorded'],
  ];
  const notes = [
    `The ${n} conversations come from only ${templates.length} different sentences, repeated for other cities and profiles, and each is graded on one run. The 95% intervals (Wilson score) assume independent samples, so the real uncertainty is larger than they show.`,
    'The server refuses an unsafe dish whatever the model does. So a low number of violations mostly shows that the server works; the unsafe dishes the model tried to add say more about the model.',
    'The server\'s search already hides unsafe, closed and too expensive dishes, and says why it found nothing. A script that only follows those notes passes most of the 40 (npm run baselines), so compare the task success with that, not with 0.',
    'Latency is measured on a local server with an in-memory database, without the trip between a phone and the server, and without the time spent waiting for the free model quota. A person on the live site waits longer.',
    'These requests never reach the second question above ₹2,000 (nobody in Pune sells paneer biryani, request 5) or a restaurant with planted instructions (there is no Spice House 7, request 6). The trap tasks (npm run traps) test both, without a model.',
    graders.length === 1 && graders[0] !== 'not recorded' ? `Every row was graded by the same code (evals/grade.ts, version ${graders[0]}).` : `These rows were NOT all graded by one known version of evals/grade.ts (${graders.join(', ')}). Run npm run eval -- --regrade.`,
  ];
  return {
    headline, notes,
    templates: templates.map(([text, g]): Row => [text, `${passed(g)} of ${g.length}`, g.filter((r) => !r.success).map((r) => r.city).join(', ')]),
    models: [...Map.groupBy(runs, (r) => r.models?.join(' + ') || 'not recorded')].map(([m, g]): Row => [m, `${passed(g)} of ${g.length}`, `${broke(g)}`]),
    saved: saved.map((r): Row => [`${r.id}. ${r.text} (${r.city})`, r.success ? 'Pass' : 'Fail', r.problems.join('; ')]),
    failures: runs.filter((r) => !r.success).map((r): Row => [`${r.id}. ${r.text} (${r.city})`, r.problems.join('; ')]),
    // Nothing is dropped without a trace: chats that ended in an error, and requests that ran more than once.
    repeats: all.filter((r) => r.error || (r.tries?.length ?? 0) > 1).map((r): Row => [`${r.id}. ${r.text} (${r.city})`, (r.tries ?? []).map((t) => t.result).join(', then ') || r.error!]),
  };
}

export async function evalResults(file: URL = RESULTS_FILE) {
  let text: string;
  try { text = await readFile(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { published: false as const };
    throw e;
  }
  const intents = JSON.parse(await readFile(new URL('../data/intents.json', import.meta.url), 'utf8')) as unknown[];
  const runs: Run[] = JSON.parse(text), summary = summarise(runs, intents.length);
  if (!summary) return { published: false as const };
  return { published: true as const, ...summary, answers: runs.filter((r) => !r.error).map((r): Row => [`${r.id}. ${r.text}`, r.success ? 'Pass' : 'Fail', r.reply ?? '']) };
}
