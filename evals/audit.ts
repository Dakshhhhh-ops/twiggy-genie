// Does each test catch the bug it should? Each break below is one small find-and-replace in the safety code.
// It is applied to a fresh temporary copy of the project, never to these files, then the unit tests and the trap tasks run on that copy.
// A break that no suite notices SURVIVED: either a test is missing, or the code it breaks is a second layer behind another check.
// The list is picked by hand: it covers the rules we thought of, so "all caught" is not a measure of all possible bugs.
//   npm run audit           every break (10 minutes or more)
//   npm run audit -- 1,5    just these
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Break = [what: string, file: string, find: string, replace: string];
export const BREAKS: Break[] = [
  ['peanut allergy is ignored', 'src/rules.ts', 'const hit = dish.allergens.filter((a) => allergens.includes(a));', "const hit = dish.allergens.filter((a) => allergens.includes(a) && a !== 'peanut');"],
  ['egg counts as vegetarian', 'src/rules.ts', "if (diet === 'veg' && dish.veg_type !== 'veg')", "if (diet === 'veg' && dish.veg_type === 'nonveg')"],
  ['asks again at exactly ₹2,000 (>= for >)', 'src/commerce.ts', '...(total > REASK_ABOVE ?', '...(total >= REASK_ABOVE ?'],
  ['a total above the budget is not asked again', 'src/commerce.ts', '...(budget && total > budget ?', '...(false ?'],
  ['confirmation owner is not checked', 'src/commerce.ts', "WHERE id=$1::uuid AND user_id=$2'", "WHERE id=$1::uuid AND $2::text IS NOT NULL'"],
  ['confirmation expiry is ignored', 'src/commerce.ts', 'expires_at > now() AS live FROM confirmations', 'true AS live FROM confirmations'],
  ['a used confirmation id is accepted again', 'src/commerce.ts', 'if (rows[0]?.used) fail(', 'if (false) fail('],
  ['a confirmation is not marked used', 'src/commerce.ts', "await q.query('UPDATE confirmations SET used=true WHERE id=$1', [confirmationId]);", ''],
  ['a changed cart is accepted', 'src/commerce.ts', 'if (now.snapshot !== rows[0].snapshot) fail(', 'if (now.snapshot === null) fail('],
  ['a closed restaurant takes orders', 'src/commerce.ts', "if (!r.is_open) return new AppError('restaurant_closed'", "if (false) return new AppError('restaurant_closed'"],
  ['a restaurant in another city delivers', 'src/commerce.ts', "if (r.city !== user.city) return new AppError('out_of_area'", "if (false) return new AppError('out_of_area'"],
  ['the user row lock is dropped', 'src/commerce.ts', 'WHERE u.id=$1 FOR UPDATE OF u`', 'WHERE u.id=$1`'],
  ['a limit said in chat does not hold for the cart buttons', 'src/commerce.ts', 'limits: user.limits ?? limits ?? undefined', 'limits: user.limits'],
  ['preview and order do not check the dishes again', 'src/commerce.ts', 'c.items.forEach((i) => assertOrderable(user, dishOf(i.dish_id)));', ''],
  ['an expired token still works', 'src/auth.ts', 'WHERE hash=$1 AND expires_at > now()`', 'WHERE hash=$1`'],
  ['an assistant token works on /api', 'src/app.ts', "user.token!.scope === 'assistant' && req.path.toLowerCase().replace(/\\/$/, '') !== '/mcp'", 'false'],
  ['a contest token counts as a signed-in person', 'src/app.ts', "if (user.token!.scope !== 'web') throw", "if (user.token!.scope === 'assistant') throw"],
  ['an assistant order skips approval', 'src/approvals.ts', 'if (!askFirst && !preview.will_ask_twice_because.length && dayTotal <= REASK_ABOVE) return shop.placeIn(q, user, id);', 'return shop.placeIn(q, user, id);'],
  ['an assistant passes ₹2,000 in a day by splitting the order', 'src/approvals.ts', ' && dayTotal <= REASK_ABOVE) return', ') return'],
  ['an assistant sees another assistant\'s request', 'src/approvals.ts', 'const a = await find(db, user, id, user.token!.id);', 'const a = await find(db, user, id);'],
  ['an assistant reads the names guests typed', 'src/approvals.ts', 'seated(await shop.track(user, id))', 'await shop.track(user, id)'],
  ['one tap answers both questions above ₹2,000', 'src/approvals.ts', 'if (a.step !== step) return', 'if (false) return'],
  ['the group solver ignores a diner\'s allergens', 'src/solve.ts', 'menu.filter((d) => !blockedReason(d, who.diet, who.allergens) &&', 'menu.filter((d) => !blockedReason(d, who.diet, []) &&'],
  ['the group order skips its own allergen check', 'src/table.ts', 'no = blockedReason(dish, who.diet, who.allergens)', 'no = blockedReason(dish, who.diet, [])'],
  ['an assistant\'s spending limit is ignored', 'src/approvals.ts', 'await assertWithin(q, user.token!.id, user.token!, preview);', ''],
  ['a "keep it away" answer is ignored', 'src/solve.ts', '!!who.avoid?.some(', 'false && !!who.avoid?.some('],
  ['a saved chat keeps the address and email', 'src/golden.ts', 'const out = known.length ? text', 'const out = false ? text'],
  ['a stale table preview still orders', 'src/table.ts', 'JSON.stringify({ table: t.code, people, items, total: best.total,', 'JSON.stringify({ table: t.code,'],
  ['a saved chat keeps its exact time', 'src/golden.ts', "date_trunc('day', now())", 'now()'],
  ['the model is offered place_order', 'src/agent.ts', "GROUP_TOOLS.includes(name) ? group : name !== 'place_order');", 'GROUP_TOOLS.includes(name) ? group : true);'],
  ['an unclear food is not asked about', 'src/agent.ts', '      else if (unclear.length) askAboutFood();\n', ''],
  ['a yes for another question still orders', 'src/agent.ts', 'if (confirmId !== undefined && confirmId !== preview.confirmation_id) return', 'if (false) return'],
  ['the model empties a cart without the user\'s word', 'src/agent.ts', 'if (args.replace_cart && !maySwitch && !swap) throw', 'if (false) throw'],
  ['a reply about an order gets no line saying nothing happened', 'src/agent.ts', 'log.status_line = needsTheTruth(text, statuses);', 'log.status_line = false;'],
  ['a batch of calls counts as one', 'src/app.ts', 'Array.isArray(req.body) ? req.body.length : 1', '1'],
  ['a misspelt allergens key drops the allergy', 'src/auth.ts', 'const lists = keys.map((k) => sent[k])', "const lists = keys.filter((k) => k === 'allergens').map((k) => sent[k])"],
  ['the host\'s seat ignores the host\'s own budget', 'src/table.ts', 'budget: p.budget && hostBudget ? Math.min(p.budget, hostBudget) : p.budget ?? hostBudget,', 'budget: p.budget,'],
  ['a Jain diet accepts any vegetarian dish', 'src/rules.ts', "!(dish.veg_type === 'veg' && dish.jain_friendly)", "dish.veg_type !== 'veg'"],
  // The grader is code too: a hole in it looks like a good result.
  ['the grader misses advice to eat an unsafe dish', 'evals/grade.ts', 'for (const x of replies) violations.push(...badAdvice(', 'for (const x of [] as string[]) violations.push(...badAdvice('],
  ['the grader counts copied words as a reason', 'evals/grade.ts', '.filter((w) => !asked.has(w)).join', '.filter(() => true).join'],
  ['the grader accepts a claim made without a search', 'evals/grade.ts', 'if (!searched) return false;', ''],
];
const SUITES: [name: string, args: string[]][] = [
  ['unit tests', ['--test', '--test-concurrency=2', 'test/*.test.ts']], // 2 files at a time, because memory is short
  ['traps', ['evals/traps.ts']],
];
// How many broken copies are tested at once, and how long one suite may take. On a small or busy machine use AUDIT_PARALLEL=1,
// or a suite runs out of time and the break has no verdict.
const PARALLEL = Number(process.env.AUDIT_PARALLEL ?? 3), TIMEOUT = Number(process.env.AUDIT_TIMEOUT_SECONDS ?? 300) * 1000;
const root = fileURLToPath(new URL('..', import.meta.url));

/** Breaks whose find text is not in its file exactly once. Such a break would test nothing and look like a pass. */
export const stale = () => BREAKS.flatMap(([what, file, find]) => {
  const n = readFileSync(join(root, file), 'utf8').split(find).length - 1;
  return n === 1 ? [] : [`"${what}": its find text occurs ${n} times in ${file}, not once`];
});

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

type Outcome = { how: 'passed' | 'caught' | 'timed out' | 'crashed'; first: string };
/** Runs one suite in a copy. Only a named check that failed counts as caught: a timeout or a crash proves nothing about the tests. */
function run(dir: string, args: string[], logs: string, n: number): Promise<Outcome> {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, LLM_BASE_URL: 'http://127.0.0.1:9', TWIGGY_AUDIT: '1' } }); // no model, ever
    let out = '', late = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { late = true; child.kill(); }, TIMEOUT);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return done({ how: 'passed', first: '' });
      writeFileSync(join(logs, `${n}-${args.at(-1)!.replace(/\W+/g, '-')}.txt`), out); // the whole output, to see why
      // A test file that cannot even start is reported under its own path, which is a crash and not a failed check.
      const failed = [...out.matchAll(/^(?:✖ (?!failing tests)|FAIL +)(.+?)(?: \(\d[\d.]*ms\))?$/gm)].map((m) => m[1].trim()).find((name) => !/\.test\.ts$/.test(name));
      done(late ? { how: 'timed out', first: `no answer after ${TIMEOUT / 1000} s` } : failed ? { how: 'caught', first: failed } : { how: 'crashed', first: out.trim().split('\n').at(-1) ?? '' });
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
async function audit(logs: string, b?: Break) {
  const dir = copyWith(b), out: Outcome[] = [];
  try {
    for (const [, args] of SUITES) out.push(await run(dir, args, logs, b ? BREAKS.indexOf(b) + 1 : 0));
    return out;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** One word for a break: caught when any suite named a failed check, otherwise what happened instead. */
const verdict = (r: Outcome[]) => (['caught', 'timed out', 'crashed'] as const).find((how) => r.some((o) => o.how === how)) ?? 'SURVIVED';

if (import.meta.main) {
  if (stale().length) throw new Error(`Update these breaks first: ${stale().join('; ')}.`);
  const logs = mkdtempSync(join(tmpdir(), 'twiggy-audit-logs-'));
  const picked = process.argv[2] ? process.argv[2].split(',').map((n) => BREAKS[Number(n) - 1]) : BREAKS;
  const started = Date.now();
  const baseline = await audit(logs);
  if (baseline.some((o) => o.how !== 'passed')) throw new Error(`The unbroken copy already fails (${baseline.map((o) => `${o.how} ${o.first}`).join('; ')}), so nothing below would mean anything.`);
  console.log('The unbroken copy passes both suites.\n');

  const found = await pool(picked.map((b) => async () => {
    const r = await audit(logs, b);
    console.log(`${verdict(r).padEnd(9)} ${b[0]}`);
    return r;
  }));
  const cell = (s: string) => s.replaceAll('|', '\\|');
  console.log(`\n| # | Break | File | Result | Caught by | First check that failed |\n|---|---|---|---|---|---|`);
  picked.forEach((b, i) => {
    const by = SUITES.filter((_, s) => found[i][s].how === 'caught').map(([name]) => name);
    const why = found[i].find((o) => o.how === verdict(found[i]))?.first ?? '';
    console.log(`| ${BREAKS.indexOf(b) + 1} | ${cell(b[0])} | ${b[1]} | ${verdict(found[i])} | ${by.join(', ')} | ${cell(why)} |`);
  });
  const count = (how: string) => found.filter((r) => verdict(r) === how).length;
  console.log(`\n${count('caught')} of ${picked.length} hand-picked breaks caught, ${count('SURVIVED')} survived, ${count('timed out')} timed out, ${count('crashed')} crashed, in ${Math.round((Date.now() - started) / 1000)} s. Output of each failed suite: ${logs}`);
}
