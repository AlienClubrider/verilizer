import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { httpApi } from "../src/api/client.js";
import { createServer } from "../src/server.js";
import { startFakeApi, type FakeApi } from "./fake-api.js";
import { copyFixture } from "./helpers.js";

let fake: FakeApi;
let client: Client;
const repo = copyFixture("python-shop");

before(async () => {
  const g = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...a], { stdio: "pipe" });
  g("init", "-q", "-b", "main"); g("add", "-A"); g("commit", "-qm", "base"); g("checkout", "-qb", "feat/limits");
  fake = await startFakeApi();
  const server = createServer(httpApi(fake.url));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
});
after(async () => { await client.close(); await fake.close(); });

async function call(name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  const text = r.content[0].text;
  return { text, isError: !!r.isError, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
}

test("wiz_add_test registers the repo, defaults to the checked-out branch and lists the branch's tests", async () => {
  const r = await call("wiz_add_test", { repo, path: "inventory/tests/test_v.py", content: "def test_ok():\n    pass\n" });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.branch, "feat/limits");
  assert.deepEqual(r.json.temporaryTests, ["inventory/tests/test_v.py"]);
  assert.equal(r.json.replaced, false);
  assert.match(r.json.note, /outside the repo/);
  assert.ok(fake.calls.includes("POST /api/repos"));
  const bad = await call("wiz_add_test", { repo, path: "inventory/stock.py", content: "x" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /not a test file/);
  assert.equal(execFileSync("git", ["-C", repo, "status", "--porcelain"]).toString(), "", "nothing written into the repo");
});

test("wiz_run waits for the run and says which changed lines no test ran", async () => {
  const r = await call("wiz_run", { repo });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.state, "finished");
  assert.equal(r.json.summary, "1 of 2 tests passed; 3 of 4 changed lines ran.");
  assert.deepEqual(r.json.tests[0].changedLines, { "inventory/stock.py": { ran: [18, 20], notRun: [19] } });
  assert.equal(r.json.tests[0].functionUnderTest, "inventory/stock.py:16");
  assert.equal(r.json.tests[1].message, "AssertionError: 409 != 200");
  assert.deepEqual(r.json.changedLinesNoTestRan, { "inventory/stock.py": [21] });
  assert.match(r.json.screen, /#wizualizer/);
});

test("wiz_result reads the newest run of the branch; wiz_remove_test drops a test", async () => {
  const r = await call("wiz_result", { repo, branch: "feat/limits" });
  assert.equal(r.json.run, "w1");
  const none = await call("wiz_result", { repo, branch: "main" });
  assert.equal(none.isError, true);
  assert.match(none.text, /no Wizualizer runs for main/);
  const rm = await call("wiz_remove_test", { repo, path: "inventory/tests/test_v.py" });
  assert.deepEqual(rm.json.temporaryTests, []);
  const empty = await call("wiz_run", { repo });
  assert.equal(empty.isError, true);
  assert.match(empty.text, /no temporary tests/);
});
