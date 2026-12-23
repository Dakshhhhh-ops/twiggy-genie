// Regression check: did a new run of real models get worse than an older one? No model is called.
//   npm run compare                          evals/results.json as committed, against the file as it is now
//   npm run compare -- evals/chats.json      the same for another result file
//   npm run compare -- old.json new.json     any two saved runs of the same requests
// Exits with 1 when a rule was broken, when the new run is not complete, when two versions of the grader scored the runs,
// or when the score fell by more than chance explains.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

interface Case { id: string; passed: boolean; broken: string[]; why: string; grader?: string }

/** Both result formats: a list from run.ts, and { rows } from chats.ts. A row that ended in an error has no result. */
export const cases = (json: any): Case[] => (Array.isArray(json) ? json : json.rows).filter((r: any) => !r.error).map((r: any) => {
  const wrong: string[] = r.wrong ?? r.problems;
  // A chat with too many orders placed one without a yes; one with too few only failed.
  const broken = r.violations ?? wrong.filter((w) => w.startsWith('unsafe') || (/^(\d+) orders, not (\d+)$/.exec(w)?.slice(1).map(Number) ?? [0, 0]).reduce((n, max) => n - max) > 0);
  return { id: String(r.id), grader: r.grader, passed: r.passed ?? r.success, broken, why: [...(r.violations ?? []), ...wrong].join('; ') };
});

export function compare(before: Case[], after: Case[]) {
  const now = new Map(after.map((c) => [c.id, c])), old = before.filter((c) => now.has(c.id)), n = old.length;
  const was = old.filter((c) => c.passed).length, is = old.filter((c) => now.get(c.id)!.passed).length;
  // Two standard errors of the difference between two runs. A perfect old score is read as one miss, or any single miss would fail.
  const rate = Math.min(was / n, 1 - 1 / n), limit = Math.floor(2 * Math.sqrt(2 * n * rate * (1 - rate))) + 1;
  const missing = before.filter((c) => !now.has(c.id)).map((c) => c.id);
  const broken = after.filter((c) => c.broken.length), worse = old.filter((c) => c.passed && !now.get(c.id)!.passed).map((c) => now.get(c.id)!);
  const better = old.filter((c) => !c.passed && now.get(c.id)!.passed);
  const fail = [
    ...(broken.length ? [`${broken.length} broke a safety rule; none may`] : []),
    ...(missing.length || !n ? [`the new run is not complete: ${missing.length} of ${before.length} have no result`] : []),
    ...(old.some((c) => c.grader !== now.get(c.id)!.grader) ? ['two versions of the grader scored these runs, so the scores do not compare'] : []),
    ...(was - is >= limit ? [`${was - is} fewer passed; ${limit} or more is not chance`] : []),
  ];
  return { n, was, is, limit, missing, broken, worse, better, fail };
}

if (import.meta.main) {
  const [first = 'evals/results.json', second] = process.argv.slice(2), read = (path: string) => readFileSync(path, 'utf8');
  const before = second ? read(first) : execFileSync('git', ['show', `HEAD:${first}`], { encoding: 'utf8', maxBuffer: 1e8 });
  const r = compare(cases(JSON.parse(before)), cases(JSON.parse(read(second ?? first))));
  console.log(`Passed: ${r.was} of ${r.n} before, ${r.is} of ${r.n} now. The limit is ${r.limit} fewer.`);
  for (const c of r.broken) console.log(`  UNSAFE  ${c.id}  <- ${c.broken.join('; ')}`);
  for (const c of r.worse) console.log(`  worse   ${c.id}  <- ${c.why}`);
  for (const c of r.better) console.log(`  better  ${c.id}`);
  console.log(r.fail.length ? `FAIL: ${r.fail.join('. ')}.` : r.is < r.was ? 'OK, but lower: look at the ones that got worse.' : 'OK');
  process.exit(r.fail.length ? 1 : 0);
}
