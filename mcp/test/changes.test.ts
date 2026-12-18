import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { changedCode, changedEntrypoints } from "../src/changes/changes.js";
import { parseDiff } from "../src/changes/diff.js";
import { enclosing, functionSpans } from "../src/changes/functions.js";
import { copyFixture } from "./helpers.js";

/** A git repo from a fixture: main as it is, then `branch` with `change` applied and committed. */
function repoWithBranch(fixture: string, branch: string, change: (dir: string) => void): string {
  const dir = copyFixture(fixture);
  const g = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...a], { stdio: "pipe" });
  g("init", "-q", "-b", "main"); g("add", "-A"); g("commit", "-qm", "base");
  g("checkout", "-qb", branch);
  change(dir);
  g("add", "-A"); g("commit", "-qm", "change");
  g("checkout", "-q", "main");
  return dir;
}
const edit = (file: string, from: string, to: string) => {
  const s = readFileSync(file, "utf8");
  assert.ok(s.includes(from), `${file} has ${from}`);
  writeFileSync(file, s.replace(from, to));
};

test("parses -U0 diffs: changed lines, removals, new and renamed files", () => {
  const d = parseDiff([
    "diff --git a/a.py b/a.py", "index 1..2 100644", "--- a/a.py", "+++ b/a.py",
    "@@ -3,0 +4,2 @@ def f():", "+x", "+y", "@@ -10,2 +11,0 @@", "-z", "-w", "@@ -20 +19 @@", "-a", "+b",
    "diff --git a/n.py b/n.py", "new file mode 100644", "--- /dev/null", "+++ b/n.py", "@@ -0,0 +1,3 @@", "+1", "+2", "+3",
    "diff --git a/old.py b/new.py", "similarity index 90%", "rename from old.py", "rename to new.py",
  ].join("\n"));
  assert.deepEqual(d, [
    { file: "a.py", status: "modified", changed: [4, 5, 19], removedAt: [12] },
    { file: "n.py", status: "added", changed: [1, 2, 3], removedAt: [] },
    { file: "new.py", from: "old.py", status: "renamed", changed: [], removedAt: [] },
  ]);
});

test("finds functions and classes by text in Python, Java, JS and Go", () => {
  const py = functionSpans([
    "import x", "", "class Cart:", "    def __init__(self, items):", "        self.items = items", "",
    "    @property", "    def total(", "        self,", "    ):", "        return sum(self.items)", "", "async def place(cart):", "    return cart", "x = 1",
  ], "python");
  assert.deepEqual(py.map((s) => [s.qualified, s.kind, s.from, s.line, s.end]), [
    ["Cart", "class", 3, 3, 11], ["Cart.__init__", "function", 4, 4, 5], ["Cart.total", "function", 7, 8, 11], ["place", "function", 13, 13, 14],
  ]);
  assert.equal(enclosing(py, 9)?.qualified, "Cart.total");
  assert.equal(enclosing(py, 15), undefined);

  const java = functionSpans([
    "public class OrderService {", "  private final Repo repo;", "  @Transactional", "  public Order place(Order o) {", "    if (o == null) { throw new X(); }",
    "    String s = \"}\";", "    return repo.save(o);", "  }", "  abstract void skip();", "  List<Order> all() { return repo.findAll(); }", "}",
  ], "java");
  assert.deepEqual(java.map((s) => [s.qualified, s.from, s.end]), [["OrderService", 1, 11], ["OrderService.place", 3, 8], ["OrderService.all", 10, 10]]);

  const js = functionSpans([
    "async function createOrder(req, res) {", "  res.json({});", "}", "const total = (xs) => xs.length;",
    "router.post('/x', async (req, res) => {", "  res.end();", "});", "class A {", "  run() {", "    return 1;", "  }", "}",
  ], "node");
  assert.deepEqual(js.map((s) => [s.qualified, s.from, s.end]), [["createOrder", 1, 3], ["total", 4, 4], ["anonymous@5", 5, 7], ["A", 8, 12], ["A.run", 9, 11]]);

  const go = functionSpans(["func (s *Svc) Place(o Order) error {", "\treturn nil", "}"], "go");
  assert.deepEqual(go.map((s) => [s.name, s.end]), [["Place", 3]]);
});

test("python: a new rule module reached through the route that calls it, not through a same-named db function", () => {
  const repo = repoWithBranch("python-shop", "feat/limits", (dir) => {
    writeFileSync(join(dir, "inventory/rules.py"), "MAX = 10\n\n\ndef check(qty):\n    if qty > MAX:\n        raise ValueError('too many')\n    return qty\n");
    edit(join(dir, "inventory/stock.py"), "import db\n", "import db\nimport rules\n");
    edit(join(dir, "inventory/stock.py"), '    db.reserve(body["sku"], body["qty"])', '    rules.check(body["qty"])\n    db.reserve(body["sku"], body["qty"])');
    edit(join(dir, "inventory/db.py"), "def reserve(sku, qty):", "def reserve(sku, qty):  # reserved stock");
  });
  const code = changedCode({ repo, branch: "feat/limits" });
  assert.equal(code.base, "main");
  assert.deepEqual(code.files.map((f) => [f.file, f.status, f.service]), [["inventory/db.py", "modified", "inventory"], ["inventory/rules.py", "added", "inventory"], ["inventory/stock.py", "modified", "inventory"]]);
  assert.deepEqual(code.files[2].functions, ["reserve:16"]);

  const r = changedEntrypoints({ repo, branch: "feat/limits" });
  const reserve = r.entrypoints.find((e) => e.path === "/stock/reserve")!;
  assert.equal(reserve.how, "direct");
  assert.deepEqual(reserve.reaches.map((x) => `${x.function}@${x.file}`).sort(), ["MAX@inventory/rules.py", "check@inventory/rules.py", "reserve@inventory/db.py", "reserve@inventory/stock.py"]);
  assert.deepEqual(reserve.via.map((x) => `${x.function}@${x.file}:${x.line}`), ["reserve@inventory/stock.py:16"]);
  // db.reserve changed too; the poller calls db.reserve, so it reaches that one, and the route reaches it through db.reserve(...)
  const poller = r.entrypoints.find((e) => e.kind === "sqs");
  assert.ok(poller, "the sqs poller calls db.reserve");
  assert.deepEqual(poller!.reaches.map((x) => `${x.function}@${x.file}`), ["reserve@inventory/db.py"]);
  assert.ok(!r.entrypoints.some((e) => e.path === "/stock/<sku>"), "the stock level route reaches none of it");
  assert.deepEqual(r.unreached, []);
  const plan = r.testPlan[0] as Record<string, unknown>;
  assert.deepEqual([plan.service, plan.language, plan.framework, plan.wizualizer, plan.runner, plan.testPath, plan.httpClient],
    ["inventory", "python", "flask", true, "pytest", "inventory/tests/test_verilizer_<what>.py", "app.test_client()"]);
  // nothing left behind: no worktree, the checkout is untouched
  assert.equal(execFileSync("git", ["-C", repo, "worktree", "list"]).toString().trim().split("\n").length, 1);
  assert.equal(execFileSync("git", ["-C", repo, "status", "--porcelain"]).toString(), "");
});

test("java: a changed client method reached by the controller route that calls it", () => {
  const repo = repoWithBranch("java-shop", "feat/retry", (dir) => {
    const f = join(dir, "orders/src/main/java/com/example/orders/PaymentsClient.java");
    const s = readFileSync(f, "utf8");
    const at = s.indexOf("{", s.indexOf("charge("));
    writeFileSync(f, s.slice(0, at + 1) + "\n    if (order == null) throw new IllegalArgumentException(\"no order\");" + s.slice(at + 1));
  });
  const r = changedEntrypoints({ repo, branch: "feat/retry" });
  const create = r.entrypoints.find((e) => e.kind === "http" && e.method === "POST" && e.service === "orders")!;
  assert.ok(create, JSON.stringify(r.entrypoints.map((e) => [e.method, e.path])));
  assert.equal(create.how, "calls");
  assert.deepEqual(create.via.map((v) => v.function), ["OrderController.create", "PaymentsClient.charge"]);
  assert.ok(!r.entrypoints.some((e) => e.method === "GET"), "GET /orders/{id} does not charge");
  const plan = r.testPlan[0] as Record<string, unknown>;
  assert.equal(plan.language, "java");
  assert.match(String(plan.testPath), /^orders\/src\/test\/java\//);
});

test("node: a changed helper reached by the route that names its handler; uncommitted work is flagged", () => {
  const repo = repoWithBranch("node-shop", "feat/charge", (dir) => {
    const f = join(dir, "services/api/src/payments.js");
    appendFileSync(f, "\n");
    const s = readFileSync(f, "utf8");
    const m = /(async function charge\([^)]*\) \{|function charge\([^)]*\) \{|charge = [^\n]*\{)/.exec(s);
    assert.ok(m, s);
    writeFileSync(f, s.replace(m![0], `${m![0]}\n  if (!process.env.PAYMENTS_URL) throw new Error("no payments");`));
  });
  execFileSync("git", ["-C", repo, "checkout", "-q", "feat/charge"]);
  appendFileSync(join(repo, "services/api/src/db.js"), "// wip\n");
  const r = changedEntrypoints({ repo });
  assert.equal(r.branch, "feat/charge");
  assert.match(r.warnings![0], /uncommitted/);
  const post = r.entrypoints.find((e) => e.method === "POST")!;
  assert.ok(post, JSON.stringify(r.entrypoints));
  assert.deepEqual(post.via.map((v) => v.function), ["createOrder", "charge"]);
  assert.equal(r.testPlan[0].wizualizer, false);
});

test("refuses the base branch and unknown branches", () => {
  const repo = repoWithBranch("python-shop", "feat/x", (dir) => appendFileSync(join(dir, "inventory/db.py"), "\n# x\n"));
  assert.throws(() => changedCode({ repo, branch: "main" }), /is the base branch/);
  assert.throws(() => changedCode({ repo, branch: "nope" }), /no branch nope/);
});
