// Words for Wizualizer runs (no DOM): when, which changes, how the tests went.
import { plural } from "./format.js";

/** "today 14:32", "yesterday 09:05" or "Dec 3 14:32". @param {number} ts @param {number} [now] */
export function when(ts, now = Date.now()) {
  const d = new Date(ts);
  const hm = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  const day = (x) => new Date(x).toDateString();
  if (day(ts) === day(now)) return `today ${hm}`;
  if (day(ts) === day(now - 864e5)) return `yesterday ${hm}`;
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${hm}`;
}

/** Short name of a test id: the part after `::` or `#`. @param {string} id */
export function testName(id) {
  const i = Math.max(id.lastIndexOf("::"), id.lastIndexOf("#"));
  return i < 0 ? id : id.slice(id.charAt(i) === "#" ? i + 1 : i + 2);
}

/** @param {any} run */
export function outcomeLine(run) {
  if (run.state === "running") return run.tests.length ? `Recording… ${run.tests.length} of ${plural(run.testFiles.length, "file")} so far` : "Recording…";
  if (run.state === "failed" && !run.tests.length) return "Could not run";
  const s = run.summary;
  const parts = [`${s.passed} passed`];
  if (s.failed) parts.push(`${s.failed} failed`);
  return parts.join(" · ");
}

/** "inventory/stock.py, rules.py · 7 of 9 changed lines ran" @param {any} run */
export function changesLine(run) {
  const files = run.changedFiles || [];
  const names = files.slice(0, 2).map((f) => f.slice(f.lastIndexOf("/") + 1));
  const more = files.length > 2 ? ` +${files.length - 2}` : "";
  const what = files.length ? `${names.join(", ")}${more}` : "no code changes";
  const c = run.summary?.changedLines;
  return c && c.measured ? `${what} · ${c.ran} of ${plural(c.measured, "changed line")} ran` : what;
}

/** "pass" | "fail" | "busy" | "off" for a run's dot. @param {any} run */
export function runTone(run) {
  if (run.state === "running") return "busy";
  if (run.state === "failed" || run.summary.failed) return "fail";
  return run.summary.tests ? "pass" : "off";
}
