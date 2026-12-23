import assert from 'node:assert/strict';
import test from 'node:test';
import { cases, compare } from '../evals/compare.ts';

const run = (n: number, failed: number[], broke: number[] = []) => cases(Array.from({ length: n }, (_, id) => ({ id, success: !failed.includes(id), problems: failed.includes(id) ? ['wrong dish'] : [], violations: broke.includes(id) ? ['unsafe dish'] : [] })));

test('a new run fails on a real drop, not on chance', () => {
  const before = run(40, [0, 1]);
  assert.equal(compare(before, run(40, [0, 1, 2, 3, 4])).fail.length, 0); // 3 fewer
  assert.match(compare(before, run(40, [0, 1, 2, 3, 4, 5])).fail[0], /4 fewer/);
  assert.equal(compare(run(40, []), run(40, [7])).fail.length, 0); // one miss after a perfect run
});

test('one broken rule fails a run with a better score', () => {
  assert.match(compare(run(40, [0, 1]), run(40, [], [9])).fail[0], /safety/);
  const chat = (wrong: string[]) => cases({ rows: [{ id: 'a', passed: !wrong.length, wrong }] });
  assert.equal(chat(['1 orders, not 0'])[0].broken.length, 1);
  assert.equal(chat(['unsafe: peanut'])[0].broken.length, 1);
  assert.equal(chat(['0 orders, not 1'])[0].broken.length, 0);
});

test('scores from two versions of the grader do not compare', () => {
  const by = (grader?: string) => cases([{ id: 1, success: true, problems: [], violations: [], grader }]);
  assert.match(compare(by('a'), by('b')).fail[0], /grader/);
  assert.match(compare(by(), by('b')).fail[0], /grader/);
  assert.deepEqual(compare(by('a'), by('a')).fail, []);
});

test('an unfinished run is not a result, and a swap of failures is shown', () => {
  assert.match(compare(run(40, []), run(12, [])).fail[0], /28 of 40/);
  assert.match(compare(run(2, []), cases([{ id: 0, error: 'quota' }])).fail[0], /not complete/);
  const r = compare(run(40, [0]), run(40, [5]));
  assert.deepEqual([r.worse.map((c) => c.id), r.better.map((c) => c.id), r.fail], [['5'], ['0'], []]);
});
