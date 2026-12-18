// The screen against the real server, real containers and floci, on examples/shop (see playwright.real.config.mjs).
// One story, in order: start main and the changed branch, send HTTP, SQS and SNS, watch logs, rows and queues,
// look at run history, run the saved scenario, reset. Screenshots go to SHOTS (if set).
import { execFileSync } from "node:child_process";
import { test, expect } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const REPO = "shop-real";
const SHOTS = process.env.SHOTS;
const box = (page, name) => page.locator(`.box[data-name="${name}"]`);

async function pickBranch(page, branch) {
  await page.locator("#branchBtn").click();
  await page.locator(`.bopt[data-b="${branch}"]`).click();
}

// Picking a branch in the menu starts its environment (page load alone never does).
async function startBranch(page, branch) {
  await expect(page.locator("#status")).not.toContainText("Starting");
  await pickBranch(page, branch);
  await expect(page.locator("#status")).toContainText("Starting");
  await expect(page.locator("#status")).toContainText("Ready", { timeout: 10 * 60 * 1000 });
  await expect(page.locator("body[data-loaded]")).toHaveCount(1);
}

async function send(page, preset) {
  await page.locator(".preset", { hasText: preset }).click();
  await page.locator("#sendBtn").click();
  await expect(page.locator("#sendLabel")).toHaveText("Running…");
  await expect(page.locator("#sendLabel")).not.toHaveText("Running…", { timeout: 30000 });
}

async function shots(browser, name, branch) {
  if (!SHOTS) return;
  for (const scheme of ["light", "dark"]) {
    for (const [w, h] of [[1440, 1000], [412, 915]]) {
      const page = await browser.newPage({ viewport: { width: w, height: h }, colorScheme: scheme });
      await page.goto("/");
      await expect(page.locator("body[data-loaded]")).toHaveCount(1);
      if (branch) {
        await pickBranch(page, branch);
        await expect(page.locator("#branchName")).toHaveText(branch);
        await expect(page.locator("#status")).toContainText("Ready");
      }
      await page.waitForTimeout(800);
      await page.screenshot({ path: `${SHOTS}/${name}-${w}-${scheme}.png`, fullPage: w > 1000 });
      if (w < 1000) {
        for (const tab of ["db.orders", "queue.order-events", "topic.order-placed", "fulfillment"]) {
          await page.click(`#stabs button[data-name="${tab}"]`);
          await page.locator(".box.cur").screenshot({ path: `${SHOTS}/${name}-${w}-${scheme}-${tab.replace(/\W+/g, "-")}.png` });
        }
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `no sideways scroll at ${w}`).toBeLessThanOrEqual(0);
      await page.close();
    }
  }
}

test.afterAll(async ({ request }) => {
  for (const b of ["main", "feature-gift-note"]) await request.delete(`/api/envs/${REPO}--${b}`).catch(() => {});
});

test("main: start, send HTTP and watch real logs, rows and queue messages", async ({ page, browser }) => {
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto("/");
  await expect(page.locator("#branchBtn")).toBeVisible();
  await page.waitForTimeout(1500);
  expect(await (await page.request.get("/api/envs")).json(), "opening the screen starts nothing").toEqual([]);
  await startBranch(page, "main");
  await expect(box(page, "orders-api").locator(".st-chip")).toContainText("up");
  await expect(box(page, "fulfillment").locator(".log", { hasText: "fulfillment worker started" })).toBeVisible();

  // HTTP: the response, the orders-api JSON log, the new row in green, the SNS -> SQS hop, the worker shipping it.
  await send(page, "Simple order");
  await expect(page.locator("#respCode")).toHaveText(/^201/);
  await expect(page.locator("#respBody")).toContainText('"sku"');
  await expect(box(page, "orders-api").locator(".log .fmt").last()).toHaveText("json");
  const db = box(page, "db.orders");
  await db.locator('[data-table="orders"]').click();
  await expect(db.locator("tbody tr.is-new")).toHaveCount(1);
  await expect(box(page, "fulfillment").locator(".log", { hasText: "shipped order" }).last()).toBeVisible();
  // The whole run: the order and its shipment inserted, the order then marked shipped.
  await expect(db.locator(".tblfoot")).toContainText("This run: 2 inserted · 1 updated");
  await expect(box(page, "fulfillment").locator(".log .fmt").last()).toHaveText("logfmt");
  await db.locator('[data-table="shipments"]').click();
  await expect(db.locator("tbody tr.is-new")).toHaveCount(1);
  const topic = box(page, "topic.order-placed");
  await expect(topic.locator(".hrow").first()).toBeVisible();
  const q = box(page, "queue.order-events");
  await expect(q.locator(".hrow").first().locator(".pill")).toHaveText("delivered");
  await expect(page.locator("#steps .step").first()).toContainText("orders-api");

  // SQS: a message straight into the queue, seen arriving and leaving, with its content kept.
  const before = await q.locator(".hrow").count();
  await send(page, "Ship order 2");
  await expect(q.locator(".hrow")).toHaveCount(before + 1);
  await q.locator(".hrow").first().click();
  await expect(q.locator(".hdet").first().locator("pre")).toContainText('"orderId": 2');
  await expect(box(page, "fulfillment").locator(".log", { hasText: "shipped order" })).toHaveCount(2);
  await expect(db.locator(".tblfoot")).toContainText("This run: 1 inserted · 1 updated");

  // SNS: published to the topic and delivered to its subscriber queue.
  const tBefore = await topic.locator(".hrow").count();
  await send(page, "Order 2 placed");
  await expect(topic.locator(".hrow")).toHaveCount(tBefore + 1);
  await expect(topic.locator(".hrow").first().locator(".pill")).toHaveText(/delivered/);
  await expect(topic.locator(".end.r b")).toHaveText(["order-events"]);

  await shots(browser, "main-live");
  expect(errors).toEqual([]);
});

test("main: run history, the saved scenario, then reset", async ({ page, request }) => {
  await page.goto("/");
  await pickBranch(page, "main");
  await expect(page.locator("body[data-loaded]")).toHaveCount(1);

  await page.locator("#runsBtn").click();
  await expect(page.locator("#runsPop .rrow")).toHaveCount(3);
  await page.locator("#runsPop .rrow", { hasText: "Run 1 ·" }).click();
  await expect(page.locator(".viewing")).toContainText("Showing run 1");
  await expect(page.locator("#steps .step").first()).toContainText("orders-api");
  await expect(box(page, "db.orders").locator(".tblfoot")).toContainText("That run: 2 inserted · 1 updated");
  await page.locator("#backLive").click();
  await expect(page.locator(".viewing")).toHaveCount(0);

  const scn = page.locator('.scn[data-name="place-and-ship"]');
  await scn.locator(".scn-run").click();
  await expect(scn.locator(".pill")).toHaveText("Passed", { timeout: 60000 });
  await expect(scn.locator(".sline.ok")).toHaveCount(1);

  await page.locator("#branchBtn").click();
  await page.locator("#envReset").click();
  await expect(page.locator("#status")).toContainText("Ready");
  await expect(box(page, "queue.order-events").locator(".box-msg")).toHaveText("No messages yet.");
  const q = await (await request.get(`/api/envs/${REPO}--main/queues/queue.order-events`)).json();
  expect(q.history.length).toBe(0);
  const rows = await (await request.get(`/api/envs/${REPO}--main/db/db.orders/tables/orders`)).json();
  expect(rows.rows.length).toBe(2);
});

test("changed branch: only the touched service is built and its new column shows up; a service that dies shows as failed", async ({ page, browser, request }) => {
  await page.goto("/");
  await startBranch(page, "feature/gift-note");
  const env = await (await request.get(`/api/envs/${REPO}--feature-gift-note`)).json();
  expect(env.status).toBe("ready");
  expect(env.services.map((s) => [s.name, s.status])).toEqual([["orders-api", "ready"], ["fulfillment", "skipped"]]);
  await expect(box(page, "fulfillment")).toContainText("skipped");
  await expect(box(page, "fulfillment")).toContainText("Not started: not touched by this branch.");
  await page.locator(".preset", { hasText: "Simple order" }).click();
  await page.locator("#edBody").fill(JSON.stringify({ sku: "A1", qty: 1, giftNote: "Happy birthday" }, null, 2));
  await page.locator("#sendBtn").click();
  await expect(page.locator("#respCode")).toHaveText(/^201/, { timeout: 30000 });
  const db = box(page, "db.orders");
  await db.locator('[data-table="orders"]').click();
  await expect(db.locator("tbody tr.is-new")).toContainText("Happy birthday");
  await shots(browser, "branch-live", "feature/gift-note");
  // A service that dies after it started shows as failed, with the reason, instead of staying "up".
  await pickBranch(page, "main");
  await expect(page.locator("#status")).toContainText("Ready");
  execFileSync("docker", ["kill", `verilizer-${REPO}--main-svc-fulfillment`]);
  await expect(box(page, "fulfillment").locator(".st-chip")).toContainText("failed");
  await expect(box(page, "fulfillment").locator(".box-msg.bad")).toContainText("stopped after it started");
  // Both envs ran side by side; stop main to keep the box light.
  expect((await request.delete(`/api/envs/${REPO}--main`)).ok()).toBe(true);
});
