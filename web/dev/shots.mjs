// Screenshots of the screen against a running fake server, for eyeballing.
// Usage: node dev/shots.mjs <outDir> [baseUrl]
import { chromium } from "@playwright/test";

const out = process.argv[2] || "/tmp/verilizer-shots";
const base = process.argv[3] || "http://127.0.0.1:8897";
const sizes = [
  ["desktop", 1440, 1000],
  ["phone390", 390, 844],
  ["android412", 412, 915],
];

const browser = await chromium.launch();
for (const theme of ["light", "dark"]) {
  for (const [name, w, h] of sizes) {
    const page = await browser.newPage({ viewport: { width: w, height: h }, colorScheme: theme });
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(base + "/");
    await page.waitForSelector(".preset");
    await page.click("#sendBtn");
    await page.waitForFunction(() => !document.querySelector("#sendBtn").disabled, null, { timeout: 15000 });
    await page.waitForTimeout(400);
    // Open one log row and one queue message so the expanded states are in the shot.
    await page.locator(".box:visible .log").first().click().catch(() => {});
    if (name === "desktop") await page.screenshot({ path: `${out}/${name}-${theme}.png`, fullPage: true });
    else {
      await page.screenshot({ path: `${out}/${name}-${theme}-top.png` });
      await page.evaluate(() => document.querySelector(".path").scrollIntoView());
      await page.evaluate(() => scrollBy(0, -64));
      await page.screenshot({ path: `${out}/${name}-${theme}-path.png` });
    }
    // Horizontal overflow check.
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (name !== "desktop") {
      for (const tab of ["queue.orders-queue", "db.orders", "topic.order-events"]) {
        await page.click(`#stabs button[data-name="${tab}"]`);
        await page.locator(".box.cur .hrow").first().click().catch(() => {});
        await page.locator(".box.cur").screenshot({ path: `${out}/${name}-${theme}-${tab.split(".")[0]}.png` });
      }
    }
    await page.evaluate(() => scrollTo(0, 0));
    await page.click("#branchBtn");
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${out}/${name}-${theme}-menu.png` });
    await page.keyboard.press("Escape");
    await page.click('.nav button[data-page="wiz"], .tabbar button[data-page="wiz"] >> visible=true');
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${out}/${name}-${theme}-wiz.png` });
    console.log(name, theme, "overflow px:", over, errors.length ? "ERRORS: " + errors.join(" | ") : "");
    await page.close();
  }
}
await browser.close();
