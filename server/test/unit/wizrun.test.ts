import { test } from 'node:test';
import assert from 'node:assert/strict';
import { branchKey, isTestPath, notRunLines, projectDirFor, readTrace, summarize, testIdsIn, testPathProblem, type WizTestResult } from '../../src/domain/wizrun.js';

test('temporary test paths: pytest files and JUnit classes only, plain repo-relative', () => {
  assert.equal(testPathProblem('inventory/tests/test_reserve.py'), null);
  assert.equal(testPathProblem('tests/reserve_test.py'), null);
  assert.equal(testPathProblem('orders/src/test/java/com/example/orders/OrderVerilizerTest.java'), null);
  assert.equal(testPathProblem('src/test/java/ShopIT.java'), null);
  assert.match(testPathProblem('inventory/stock.py')!, /not a test file/);
  assert.match(testPathProblem('src/main/java/FooTest.java')!, /not a test file/);
  assert.match(testPathProblem('test/orders.test.js')!, /not a test file/);
  assert.match(testPathProblem('../x/test_a.py')!, /repo-relative/);
  assert.match(testPathProblem('/tmp/test_a.py')!, /repo-relative/);
  assert.match(testPathProblem('a//test_a.py')!, /repo-relative/);
  assert.match(testPathProblem('.git/hooks/test_a.py')!, /hidden folder/);
  assert.match(testPathProblem(undefined)!, /Give the test file/);
});

test('project folder: nearest build or pytest file above the test', () => {
  const files = new Set(['inventory/requirements.txt', 'orders/pom.xml', 'pyproject.toml']);
  const exists = (f: string) => files.has(f);
  assert.equal(projectDirFor('inventory/tests/test_a.py', exists), 'inventory');
  assert.equal(projectDirFor('catalog/tests/test_a.py', exists), '.');
  assert.equal(projectDirFor('orders/src/test/java/com/x/ATest.java', exists), 'orders');
  assert.equal(projectDirFor('src/test/java/ATest.java', () => false), '.');
});

test('test ids that belong to a temporary file', () => {
  const listed = ['tests/test_a.py::test_one', 'tests/test_a.py::TestX::test_two', 'tests/test_b.py::test_x', 'com.x.ATest#one', 'com.x.ATest$Inner#two', 'com.x.ATestMore#no'];
  assert.deepEqual(testIdsIn('inventory/tests/test_a.py', 'inventory', listed), ['tests/test_a.py::test_one', 'tests/test_a.py::TestX::test_two']);
  assert.deepEqual(testIdsIn('orders/src/test/java/com/x/ATest.java', 'orders', listed), ['com.x.ATest#one', 'com.x.ATest$Inner#two']);
});

test('reads a Wizualizer trace with repo-relative paths', () => {
  const r = readTrace({
    meta: { outcome: 'failed', message: 'assert 1 == 2', focus: 'stock.py:15', duration_ms: 3.5 },
    coverage: { files: { 'stock.py': { 16: 'ran', 17: 'not_run', 3: 'import_time', 9: 'bogus' } } },
  }, 'inventory');
  assert.deepEqual(r, { outcome: 'failed', message: 'assert 1 == 2', focus: 'inventory/stock.py:15', lines: { 'inventory/stock.py': { 16: 'ran', 17: 'not_run', 3: 'import_time' } }, ms: 3.5 });
  assert.equal(readTrace({ meta: { outcome: 'weird' } }, '.').outcome, 'error');
});

test('summary: a changed line ran when any test ran it', () => {
  const t = (outcome: WizTestResult['outcome'], lines: WizTestResult['lines']): WizTestResult => ({ id: 'x', file: 'f', outcome, lines });
  const tests = [
    t('passed', { 'a.py': { 1: 'ran', 2: 'not_run', 3: 'not_run' } }),
    t('failed', { 'a.py': { 2: 'ran', 3: 'not_run', 4: 'import_time' } }),
    t('error', {}),
  ];
  assert.deepEqual(summarize(tests), { tests: 3, passed: 1, failed: 2, changedLines: { ran: 2, notRun: 1, measured: 3 } });
  assert.deepEqual(notRunLines(tests), { 'a.py': [3] });
  assert.deepEqual(summarize([]), { tests: 0, passed: 0, failed: 0, changedLines: { ran: 0, notRun: 0, measured: 0 } });
});

test('branch keys are folder-safe and distinct', () => {
  assert.match(branchKey('feat/a b'), /^feat_a_b-[0-9a-z]+$/);
  assert.notEqual(branchKey('feat/a'), branchKey('feat_a'));
});

test('test paths in a diff', () => {
  assert.ok(isTestPath('tests/test_a.py'));
  assert.ok(isTestPath('web/test/x.spec.mjs'));
  assert.ok(isTestPath('src/a.test.ts'));
  assert.ok(!isTestPath('inventory/stock.py'));
});
