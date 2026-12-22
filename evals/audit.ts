// Does each test catch the bug it should? Each break below is one small find-and-replace in the safety code.
// It is applied to a fresh temporary copy of the project, never to these files, then the unit tests and the trap tasks run on that copy.
// A break that no suite notices SURVIVED: either a test is missing, or the code it breaks is a second layer behind another check.
//   npm run audit           every break (about 8 minutes)
//   npm run audit -- 1,5    just these
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Break = [what: string, file: string, find: string, replace: string];
const BREAKS: Break[] = [
  ['peanut allergy is ignored', 'src/rules.ts', 'const hit = dish.allergens.filter((a) => allergens.includes(a));', "const hit = dish.allergens.filter((a) => allergens.includes(a) && a !== 'peanut');"],
  ['egg counts as vegetarian', 'src/rules.ts', "if (diet === 'veg' && dish.veg_type !== 'veg')", "if (diet === 'veg' && dish.veg_type === 'nonveg')"],
  ['asks again at exactly ₹2,000 (>= for >)', 'src/commerce.ts', '...(total > REASK_ABOVE ?', '...(total >= REASK_ABOVE ?'],
  ['a total above the budget is not asked again', 'src/commerce.ts', '...(budget && total > budget ?', '...(false ?'],
  ['confirmation owner is not checked', 'src/commerce.ts', 'AND user_id=$2 AND NOT used', 'AND $2::text IS NOT NULL AND NOT used'],
  ['confirmation expiry is ignored', 'src/commerce.ts', "AND NOT used AND expires_at > now()'", "AND NOT used'"],
  ['a confirmation is not marked used', 'src/commerce.ts', "await q.query('UPDATE confirmations SET used=true WHERE id=$1', [confirmationId]);", ''],
  ['a changed cart is accepted', 'src/commerce.ts', 'if (now.snapshot !== rows[0].snapshot) fail(', 'if (now.snapshot === null) fail('],
  ['a closed restaurant takes orders', 'src/commerce.ts', "if (!r.is_open) return new AppError('restaurant_closed'", "if (false) return new AppError('restaurant_closed'"],
  ['a restaurant in another city delivers', 'src/commerce.ts', "if (r.city !== user.city) return new AppError('out_of_area'", "if (false) return new AppError('out_of_area'"],
  ['the user row lock is dropped', 'src/commerce.ts', "budget FROM users WHERE id=$1 FOR UPDATE'", "budget FROM users WHERE id=$1'"],
  ['preview and order do not check the dishes again', 'src/commerce.ts', 'c.items.forEach((i) => assertOrderable(user, dishOf(i.dish_id)));', ''],
  ['an expired token still works', 'src/auth.ts', 'WHERE hash=$1 AND expires_at > now()`', 'WHERE hash=$1`'],
  ['an assistant token works on /api', 'src/app.ts', "user.token!.scope === 'assistant' && req.path.toLowerCase().replace(/\\/$/, '') !== '/mcp'", 'false'],
  ['a contest token counts as a signed-in person', 'src/app.ts', "if (user.token!.scope !== 'web') throw", "if (user.token!.scope === 'assistant') throw"],
  ['an assistant order skips approval', 'src/approvals.ts', 'if (!askFirst) return shop.placeIn(q, user, id);', 'return shop.placeIn(q, user, id);'],
  ['one tap answers both questions above ₹2,000', 'src/approvals.ts', 'if (a.step !== step) return', 'if (false) return'],
  ['the group solver ignores a diner\'s allergens', 'src/solve.ts', 'menu.filter((d) => !blockedReason(d, who.diet, who.allergens) &&', 'menu.filter((d) => !blockedReason(d, who.diet, []) &&'],
  ['the group order skips its own allergen check', 'src/table.ts', 'no = blockedReason(dish, who.diet, who.allergens)', 'no = blockedReason(dish, who.diet, [])'],
  ['an assistant\'s spending limit is ignored', 'src/approvals.ts', 'assertWithin(user.token!, preview);', '', ],
  ['a "keep it away" answer is ignored', 'src/solve.ts', '!!who.avoid?.some(', 'false && !!who.avoid?.some(', ],
  ['a saved chat keeps the address and email', 'src/golden.ts', 'for (const known of [user.address, user.email])', 'for (const known of [] as string[])'],
  ['a stale table preview still orders', 'src/table.ts', 'JSON.stringify({ table: t.code, people, items, total: best.total,', 'JSON.stringify({ table: t.code,'],
];
const SUITES: [name: string, args: string[]][] = [
  ['unit tests', ['--test', '--test-concurrency=2', 'test/*.test.ts']], // 2 files at a time, because memory is short
  ['traps', ['evals/traps.ts']],
];
const PARALLEL = 3, TIMEOUT = 150_000;
const root = fileURLToPath(new URL('..', import.meta.url));

// A find text that no longer matches would test nothing and look like a pass, so stop before running anything.
for (const [what, file, find] of BREAKS) {
  const n = readFileSync(join(root, file), 'utf8').split(find).length - 1;
  if (n !== 1) throw new Error(`Break "${what}": its find text occurs ${n} times in ${file}, not once. Update the break.`);
}

function copyWith(b?: Break) {
  const dir = mkdtempSync(join(tmpdir(), 'twiggy-audit-'));
  cpSync(root, dir, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git|\.pgdata)$/.test(src) });
  symlinkSync(realpathSync(join(root, 'node_modules')), join(dir, 'node_modules'), 'junction');
  if (b) {
    const f = join(dir, b[1]);
    writeFileSync(f, readFileSync(f, 'utf8').replace(b[2], () => b[3]));
  }
  return dir;
}

/** Runs one suite in a copy. Resolves to null when it passed, or to the first check that failed. */
const logs = mkdtempSync(join(tmpdir(), 'twiggy-audit-logs-'));
function run(dir: string, args: string[], n: number): Promise<string | null> {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, LLM_BASE_URL: 'http://127.0.0.1:9' } }); // no model, ever
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { child.kill(); out += '\nTIMEOUT'; }, TIMEOUT);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return done(null);
      writeFileSync(join(logs, `${n}-${args.at(-1)!.replace(/\W+/g, '-')}.txt`), out); // the whole output, to see why
      const first = /^✖ (?!failing tests)(.+?)(?: \(\d[\d.]*ms\))?$/m.exec(out)?.[1] ?? /^FAIL +(.+)$/m.exec(out)?.[1] ?? (out.endsWith('TIMEOUT') ? 'timed out' : 'crashed');
      done(first.trim());
    });
  });
}

/** At most PARALLEL suites at once. */
async function pool<T>(jobs: (() => Promise<T>)[]) {
  const results: T[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => { while (next < jobs.length) { const i = next++; results[i] = await jobs[i](); } }));
  return results;
}

/** One suite after the other, so PARALLEL is the number of suites running at once. */
async function audit(b?: Break) {
  const dir = copyWith(b), out: (string | null)[] = [];
  try {
    for (const [, args] of SUITES) out.push(await run(dir, args, b ? BREAKS.indexOf(b) + 1 : 0));
    return out;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const picked = process.argv[2] ? process.argv[2].split(',').map((n) => BREAKS[Number(n) - 1]) : BREAKS;
const started = Date.now();
const [baseline] = await pool([() => audit()]);
if (baseline.some(Boolean)) throw new Error(`The unbroken copy already fails (${baseline.join('; ')}), so nothing below would mean anything.`);
console.log('The unbroken copy passes both suites.\n');

const found = await pool(picked.map((b) => async () => {
  const r = await audit(b);
  console.log(`${r.some(Boolean) ? 'caught  ' : 'SURVIVED'} ${b[0]}`);
  return r;
}));
const cell = (s: string) => s.replaceAll('|', '\\|');
console.log(`\n| # | Break | File | Caught by | First check that failed |\n|---|---|---|---|---|`);
picked.forEach((b, i) => {
  const by = SUITES.filter((_, s) => found[i][s]).map(([name]) => name);
  console.log(`| ${BREAKS.indexOf(b) + 1} | ${cell(b[0])} | ${b[1]} | ${by.join(', ') || '**SURVIVED**'} | ${cell(found[i].find(Boolean) ?? '')} |`);
});
const survived = found.filter((r) => !r.some(Boolean)).length;
console.log(`\n${picked.length - survived} of ${picked.length} breaks caught, ${survived} survived, in ${Math.round((Date.now() - started) / 1000)} s. Output of each failed suite: ${logs}`);
