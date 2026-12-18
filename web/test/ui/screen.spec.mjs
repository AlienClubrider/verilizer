// UI tests against the fake server (dev/fake-server.mjs). They share one
// server, so they run in order and put the environment back when they move it.
import { test, expect } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const ENV = "shop-orders--feat-order-refunds";
const box = (page, name) => page.locator(`.box[data-name="${name}"]`);

async function open(page) {
  await page.goto("/");
  await expect(page.locator("#status")).toContainText(/Ready|finished/);
  await expect(page.locator(".preset").first()).toBeVisible();
  await expect(page.locator("body[data-loaded]")).toHaveCount(1);
}

async function sendPreset(page, name) {
  await page.locator(".preset", { hasText: name }).click();
  await page.locator("#sendBtn").click();
  await expect(page.locator("#sendLabel")).toHaveText("Running…");
  await expect(page.locator("#sendLabel")).not.toHaveText("Running…", { timeout: 15000 });
}

test("send: a preset fills the editor, Send shows the response and each service's formatted logs", async ({ page }) => {
  await open(page);
  await page.locator(".preset", { hasText: "Refund an order" }).click();
  await expect(page.locator("#edTarget")).toHaveValue("/orders/ord_8F2K/refund");
  await expect(page.locator("#edBody")).toHaveValue(/"amount_cents": 2499/);
  await page.locator("#hdrTab").click();
  await expect(page.locator("#edHdrs input").first()).toHaveValue("content-type");
  await page.locator('[data-et="body"]').click();

  await page.locator("#sendBtn").click();
  await expect(page.locator("#respCode")).toHaveText("202 Accepted");
  await expect(page.locator("#respBody")).toContainText("refund_id");

  const api = box(page, "orders-api");
  const row = api.locator(".log", { hasText: "refund requested" }).last();
  await expect(row).toBeVisible();
  await expect(row.locator(".fmt")).toHaveText("json");
  await expect(row.locator(".kv", { hasText: "order_id" })).toContainText("ord_8F2K");
  await row.click();
  await expect(row.locator("pre")).toBeVisible();
  await expect(row.locator("pre")).toContainText('"reason"');

  const worker = box(page, "refund-worker");
  await expect(worker.locator(".log", { hasText: "message received" }).last().locator(".fmt")).toHaveText("logfmt");
  await expect(worker.locator(".log.warn", { hasText: "slow query" }).last()).toBeVisible();

  await expect(page.locator("#status")).toContainText(/finished in/, { timeout: 15000 });
  await expect(page.locator("#steps .step")).toHaveText([/orders-api/, /orders · refunds/, /orders-queue/, /refund-worker/, /payments stub/, /orders · refunds/, /order-events/]);
});

test("db: new and changed rows flash green and stay marked for the run", async ({ page }) => {
  await open(page);
  const db = box(page, "db.orders");
  await page.locator(".preset", { hasText: "Refund an order" }).click();
  await page.locator("#sendBtn").click();
  // The changed cell flashes, with the old value shown struck through.
  await expect(db.locator("td.flash").first()).toBeVisible({ timeout: 10000 });
  await expect(page.locator("#sendLabel")).not.toHaveText("Running…", { timeout: 15000 });
  await expect(db.locator('[data-table="orders"] .chg')).toBeVisible();
  await db.locator('[data-table="orders"]').click();
  await expect(db.locator('tr.is-chg[data-key=\'["ord_8F2K"]\'] td[data-col="status"]')).toHaveText("refunded");
  await db.locator('[data-table="refunds"]').click();
  await expect(db.locator("tbody tr.is-new")).toHaveCount(1);
  await expect(db.locator(".tblfoot")).toContainText("1 inserted");

  // The next run clears the marks from this one.
  await sendPreset(page, "Get an order");
  await db.locator('[data-table="refunds"]').click();
  await expect(db.locator("tbody tr.is-new")).toHaveCount(0);
});

test("queue: a message is seen arriving and leaving, and stays in the history with its content", async ({ page }) => {
  await open(page);
  const q = box(page, "queue.orders-queue");
  const before = await q.locator(".hrow").count();
  await page.locator(".preset", { hasText: "RefundRequested" }).click();
  await expect(page.locator("#sendLabel")).toHaveText("Send to queue");
  await page.locator("#sendBtn").click();
  await expect(q.locator(".lane .tok")).toBeVisible();
  await expect(page.locator("#respCode")).toHaveText("Sent to queue");
  await expect(page.locator("#sendLabel")).not.toHaveText("Running…", { timeout: 15000 });
  await expect(q.locator(".hrow")).toHaveCount(before + 1);
  const first = q.locator(".hrow").first();
  await expect(first.locator(".pill")).toHaveText("delivered");
  await expect(first).toContainText(/RefundRequested.*in queue/);
  await first.click();
  const det = q.locator(".hdet").first();
  await expect(det).toBeVisible();
  await expect(det.locator("pre")).toContainText('"order_id": "ord_5TQ1"');
  await expect(det).toContainText("refund-worker");
  await expect(q.locator(".q-in")).toHaveText("0");

  // Topics too.
  await sendPreset(page, "order.cancelled");
  const t = box(page, "topic.order-events");
  await expect(t.locator(".hrow").first()).toContainText("order.cancelled");
  await expect(t.locator(".hrow").first().locator(".pill")).toHaveText("→ 2 delivered");
});

test("the editor checks JSON, resets, and saves an edited preset back", async ({ page }) => {
  await open(page);
  await page.locator(".preset", { hasText: "Create an order" }).click();
  await page.locator("#edBody").fill('{ "customer_id": "cus_3NQ", ');
  await expect(page.locator("#edErr")).toHaveText(/That JSON doesn't parse.*Fix it or press Reset\./);
  await expect(page.locator("#sendBtn")).toBeDisabled();
  await page.locator("#resetBtn").click();
  await expect(page.locator("#edErr")).toBeHidden();
  await expect(page.locator("#sendBtn")).toBeEnabled();

  const body = { customer_id: "cus_SAVED", items: [{ sku: "MUG-BLK", qty: 3, price_cents: 1450 }], shipping: "standard" };
  await page.locator("#edBody").fill(JSON.stringify(body, null, 2));
  await expect(page.locator("#saveBtn")).toBeVisible();
  await page.locator("#saveBtn").click();
  await expect(page.locator("#edSrcRow .saved")).toHaveText("Saved to verilizer.yaml");
  await expect(page.locator("#saveBtn")).toBeHidden();
  await page.reload();
  await page.locator(".preset", { hasText: "Create an order" }).click();
  await expect(page.locator("#edBody")).toHaveValue(/cus_SAVED/);
});

test("stream drops: it reconnects and shows no duplicate rows", async ({ page, request }) => {
  await open(page);
  await page.locator(".preset", { hasText: "Refund an order" }).click();
  await page.locator("#sendBtn").click();
  await expect(box(page, "orders-api").locator(".log", { hasText: "enqueued RefundRequested" }).last()).toBeVisible();
  const r = await request.post("/__fake/drop");
  expect((await r.json()).dropped).toBeGreaterThan(0);
  await expect(page.locator("#sendLabel")).not.toHaveText("Running…", { timeout: 15000 });
  await expect(page.locator("#status")).toContainText("finished in", { timeout: 10000 });

  for (const svc of ["orders-api", "refund-worker"]) {
    const server = await (await request.get(`/api/envs/${ENV}/logs?service=${svc}&limit=1000`)).json();
    await expect(box(page, svc).locator(".log")).toHaveCount(server.length);
  }
  const q = await (await request.get(`/api/envs/${ENV}/queues/queue.orders-queue`)).json();
  const ids = new Set(q.history.map((e) => e.messageId));
  await expect(box(page, "queue.orders-queue").locator(".hrow")).toHaveCount(ids.size);
  // Events missed while disconnected were replayed: the last worker line is there.
  await expect(box(page, "refund-worker").locator(".log", { hasText: "published" }).last()).toBeVisible();
});

test("history: pick an earlier run and see what it did, then go back to live", async ({ page }) => {
  await open(page);
  await page.locator("#runsBtn").click();
  const rows = page.locator("#runsPop .rrow");
  await expect(rows.first()).toBeVisible();
  await page.locator("#runsPop .rrow", { hasText: "Run 1 ·" }).click();
  await expect(page.locator(".viewing")).toContainText("Showing run 1");
  await expect(page.locator("#steps .step").first()).toContainText("orders-api");
  await expect(page.locator("#respCode")).toHaveText("202 Accepted");
  await expect(box(page, "db.orders").locator(".tblfoot")).toContainText("That run: 1 inserted");
  await expect(box(page, "queue.orders-queue").locator(".hrow")).toHaveCount(1);
  await page.locator("#backLive").click();
  await expect(page.locator(".viewing")).toHaveCount(0);
});

test("saved scenarios run and show pass or fail per step", async ({ page }) => {
  await open(page);
  const ok = page.locator('.scn[data-name="refund-happy-path"]');
  await ok.locator(".scn-run").click();
  await expect(ok.locator(".pill")).toHaveText("Passed", { timeout: 15000 });
  await expect(ok.locator(".sline.ok")).toHaveCount(1);
  const bad = page.locator('.scn[data-name="cancel-sends-refund"]');
  await bad.locator(".scn-run").click();
  await expect(bad.locator(".pill")).toHaveText("Failed", { timeout: 15000 });
  await expect(bad.locator(".sline.ok")).toHaveCount(1);
  await expect(bad.locator(".sline.no")).toContainText("expected 1 arrived on queue.orders-queue, saw 0");
});

test("an API error shows as a plain sentence", async ({ page }) => {
  await open(page);
  await page.route("**/send", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "orders-api isn't answering on port 3000." }) }));
  await page.locator(".preset", { hasText: "Get an order" }).click();
  await page.locator("#sendBtn").click();
  await expect(page.locator("#respCode")).toHaveText("Not sent");
  await expect(page.locator("#respBody")).toHaveText("orders-api isn't answering on port 3000.");
  await expect(page.locator("#sendBtn")).toBeEnabled();
});

test("a failed environment, a stopped one, and start / reset from the branch menu", async ({ page, request }) => {
  await open(page);
  await page.locator("#branchBtn").click();
  await page.locator('.bopt[data-b="chore/bump-pg-16"]').click();
  await expect(page.locator("#status")).toContainText("The environment failed to start. Postgres 16 didn't become healthy", { timeout: 10000 });
  await expect(page.locator("#pathActBtn")).toHaveText("Try again");
  await expect(box(page, "db.orders").locator(".st-chip")).toContainText("failed");
  await expect(page.locator("#presets")).toContainText("failed to start");
  await expect(page.locator("#scns .scn-run").first()).toBeDisabled();

  // Back to the main branch, stop it, see the empty state, start it, reset it.
  await page.locator("#branchBtn").click();
  await page.locator('.bopt[data-b="feat/order-refunds"]').click();
  await expect(page.locator("#status")).toContainText(/Ready|finished/);
  await page.locator("#branchBtn").click();
  await page.locator("#envStop").click();
  await expect(page.locator("#status")).toContainText("stopped");
  await expect(page.locator("#presets")).toContainText("Start this branch's environment");
  await expect(page.locator("#branchEnv")).toContainText("stopped");
  await page.locator("#pathActBtn").click();
  await expect(page.locator("#status")).toContainText("Starting");
  await expect(page.locator("#status")).toContainText("Ready", { timeout: 10000 });
  await expect(box(page, "orders-api").locator(".st-chip")).toContainText("up");
  await expect(page.locator("#branchEnv")).toContainText("5 up");
  await page.locator("#branchBtn").click();
  await page.locator("#envReset").click();
  await expect(page.locator("#status")).toContainText("Ready");
  const q = await (await request.get(`/api/envs/${ENV}/queues/queue.orders-queue`)).json();
  expect(q.history.length).toBe(0);
  await expect(box(page, "queue.orders-queue").locator(".box-msg")).toHaveText("No messages yet.");
  await expect(box(page, "db.orders").locator(".tblfoot")).toContainText("0 inserted");
});

test("Wizualizer: the branch's runs, Wizualizer's own page for the picked test, and an empty state", async ({ page }) => {
  await open(page);
  await page.locator('.nav [data-page="wiz"]').click();
  await expect(page).toHaveURL(/#wizualizer$/);
  await expect(page.locator("#pageWiz h1")).toHaveText("Wizualizer");
  await expect(page.locator("#pageRun")).toBeHidden();
  await expect(page.locator("#wizBranch")).toHaveText("feat/order-refunds");
  const runs = page.locator("#wizRuns .wrun");
  await expect(runs).toHaveCount(2);
  await expect(runs.nth(0)).toContainText("Run 2");
  await expect(runs.nth(0)).toContainText("2 passed · 1 failed");
  await expect(runs.nth(0)).toContainText("refunds.py, routes.py +1 · 7 of 9 changed lines ran");
  await expect(runs.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#wizSum")).toHaveText("· 2 passed · 1 failed");

  // the newest run opens on its first test, in a sandboxed frame showing Wizualizer's page as it is
  const tabs = page.locator("#wizTests [role=tab]");
  await expect(tabs).toHaveCount(3);
  await expect(tabs.nth(2)).toContainText("test_refund_twice_is_refused");
  await expect(tabs.nth(2).locator(".no")).toHaveCount(1);
  const frame = page.locator("#wizBody iframe");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  await expect(page.frameLocator("#wizBody iframe").locator("#t")).toHaveText("tests/test_verilizer_refunds.py::test_full_refund");
  await tabs.nth(2).click();
  await expect(tabs.nth(2)).toHaveAttribute("aria-selected", "true");
  await expect(page.frameLocator("#wizBody iframe").locator("#t")).toHaveText("tests/test_verilizer_refunds.py::test_refund_twice_is_refused");

  // an older run
  await runs.nth(1).click();
  await expect(tabs).toHaveCount(1);
  await expect(page.locator("#wizSum")).toHaveText("· 1 passed");
  await expect(page.frameLocator("#wizBody iframe").locator("#t")).toHaveText("tests/test_verilizer_refunds.py::test_full_refund");

  // a branch without runs says what to do; reloading keeps the tab
  await page.locator("#branchBtn").click();
  await page.locator('.bopt[data-b="fix/invoice-rounding"]').click();
  await expect(page.locator("#wizBranch")).toHaveText("fix/invoice-rounding");
  await expect(page.locator("#wizList")).toBeHidden();
  await expect(page.locator("#wizBody")).toContainText("No Wizualizer runs for fix/invoice-rounding yet");
  await expect(page.locator("#wizBody")).toContainText("wiz_run");
  await page.reload();
  await expect(page.locator("#pageWiz")).toBeVisible();
  await expect(page.locator("#wizBody")).toContainText("No Wizualizer runs for fix/invoice-rounding yet");
  await page.locator("#branchBtn").click();
  await page.locator('.bopt[data-b="feat/order-refunds"]').click();
  await expect(runs).toHaveCount(2);
});

for (const [w, h] of [
  [390, 844],
  [412, 915],
]) {
  for (const scheme of ["light", "dark"]) {
    test(`phone ${w}x${h} ${scheme}: nothing overflows and controls stay on one line`, async ({ browser }) => {
      const page = await browser.newPage({ viewport: { width: w, height: h }, colorScheme: scheme });
      await open(page);
      await sendPreset(page, "Get an order");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      for (const sel of ["#sendBtn", "#branchBtn", ".tabbar button", "#runsBtn", ".scn-run"]) {
        const el = page.locator(sel).first();
        const bb = await el.boundingBox();
        expect(bb.x + bb.width, `${sel} inside the screen`).toBeLessThanOrEqual(w);
        const lines = await el.evaluate((n) => {
          const lh = parseFloat(getComputedStyle(n).lineHeight) || 20;
          return [...n.querySelectorAll("span")].filter((s) => s.offsetParent).map((s) => Math.round(s.getBoundingClientRect().height / lh));
        });
        for (const l of lines) expect(l, `${sel} text on one line`).toBeLessThanOrEqual(1);
      }
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(scheme);
      await page.locator('.tabbar [data-page="wiz"]').click();
      await expect(page.locator("#wizRuns .wrun")).toHaveCount(2);
      await expect(page.locator("#wizBody iframe")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      for (const el of await page.locator("#wizTests [role=tab], .wrun").all()) {
        const bb = await el.boundingBox();
        expect(bb.height, "tap target").toBeGreaterThanOrEqual(40);
      }
      await page.close();
    });
  }
}
