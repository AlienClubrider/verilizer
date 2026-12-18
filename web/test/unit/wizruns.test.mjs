import { test } from "node:test";
import assert from "node:assert/strict";
import { changesLine, outcomeLine, runTone, testName, when } from "../../public/js/core/wizruns.js";

const run = (over = {}) => ({
  state: "finished", tests: [{}, {}, {}], testFiles: ["a"], changedFiles: ["inventory/stock.py", "inventory/rules.py", "inventory/db.py"],
  summary: { tests: 3, passed: 2, failed: 1, changedLines: { ran: 7, notRun: 2, measured: 9 } }, ...over,
});

test("test names drop the file or class", () => {
  assert.equal(testName("tests/test_a.py::test_x"), "test_x");
  assert.equal(testName("tests/test_a.py::TestA::test_y"), "test_y");
  assert.equal(testName("com.x.ATest#refundsTwice"), "refundsTwice");
  assert.equal(testName("plain"), "plain");
});

test("outcome and changes lines", () => {
  assert.equal(outcomeLine(run()), "2 passed · 1 failed");
  assert.equal(outcomeLine(run({ summary: { ...run().summary, failed: 0, passed: 3 } })), "3 passed");
  assert.equal(outcomeLine(run({ state: "running", tests: [] })), "Recording…");
  assert.equal(outcomeLine(run({ state: "running", tests: [{}], testFiles: ["a", "b"] })), "Recording… 1 of 2 files so far");
  assert.equal(outcomeLine(run({ state: "failed", tests: [] })), "Could not run");
  assert.equal(changesLine(run()), "stock.py, rules.py +1 · 7 of 9 changed lines ran");
  assert.equal(changesLine(run({ changedFiles: [], summary: { ...run().summary, changedLines: { ran: 0, notRun: 0, measured: 0 } } })), "no code changes");
});

test("tone of a run", () => {
  assert.equal(runTone(run()), "fail");
  assert.equal(runTone(run({ summary: { ...run().summary, failed: 0 } })), "pass");
  assert.equal(runTone(run({ state: "running" })), "busy");
  assert.equal(runTone(run({ summary: { tests: 0, passed: 0, failed: 0 } })), "off");
});

test("when: today, yesterday, else the date", () => {
  const now = new Date(2026, 11, 18, 15, 0).getTime();
  assert.match(when(new Date(2026, 11, 18, 9, 5).getTime(), now), /^today 09:05$/);
  assert.match(when(new Date(2026, 11, 17, 23, 59).getTime(), now), /^yesterday 23:59$/);
  assert.match(when(new Date(2026, 11, 3, 8, 0).getTime(), now), /Dec.*3.*08:00$/);
});
