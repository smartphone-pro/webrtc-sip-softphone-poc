// 3つのソフトフォン（A=1001 発信者 / B=1002 受け手 / C=1003 転送先）と大量発信の画面を録画する。
// 各画面の動画は ../test-results/demo-videos/ に保存し、scripts/make-demo.sh で1本にまとめる。
import { test, expect, type Browser, type Page } from "@playwright/test";
import path from "node:path";
import fs from "node:fs";

const OUT = path.resolve(__dirname, "../test-results/demo-videos");
const pause = (p: Page, ms = 1500) => p.waitForTimeout(ms);

async function open(browser: Browser, name: string, url: string) {
  const dir = path.join(OUT, name);
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await browser.newContext({ permissions: ["microphone"], recordVideo: { dir, size: { width: 1360, height: 860 } } });
  const page = await ctx.newPage();
  await page.addInitScript({ path: path.resolve(__dirname, "../e2e/fake-mic.js") });
  await page.goto(url);
  return page;
}
const phase = (p: Page, v: string) => expect(p.getByTestId("phase")).toHaveAttribute("data-phase", v, { timeout: 20_000 });

test("demo-phone", async ({ browser }) => {
  const a = await open(browser, "a", "/?ext=1001&dial=1002");
  const b = await open(browser, "b", "/?ext=1002");
  const c = await open(browser, "c", "/?ext=1003");
  await pause(a, 1500);
  for (const p of [a, b, c]) await p.getByTestId("register").click();
  for (const [p, e] of [[a, "1001"], [b, "1002"], [c, "1003"]] as const)
    await expect(p.getByTestId("reg-state")).toHaveText(`登録済み ${e}`);
  await pause(a, 2000);

  await a.getByTestId("call").click();
  await phase(b, "incoming");
  await pause(b, 2500);
  await b.getByTestId("answer").click();
  await phase(a, "active");
  await pause(a, 5000); // 品質パネルが更新される様子

  await b.getByTestId("hold").click();
  await phase(b, "held");
  await pause(b, 4000);
  await b.getByTestId("unhold").click();
  await phase(b, "active");
  await pause(b, 3000);

  await b.getByTestId("transfer").click();
  await phase(c, "incoming");
  await pause(c, 2500);
  await c.getByTestId("answer").click();
  await phase(c, "active");
  await pause(c, 5000);

  await a.getByTestId("hangup").click();
  await phase(c, "ended");
  await pause(a, 3000);
  for (const p of [a, b, c]) await p.context().close();
});

test("demo-dialer", async ({ browser }) => {
  const d = await open(browser, "d", "/?view=dialer");
  await pause(d, 2000);
  await d.getByTestId("start-campaign").click();
  await expect(d.getByTestId("campaign-stats")).toHaveAttribute("data-status", "running", { timeout: 10_000 });
  await expect(d.getByTestId("campaign-stats")).toHaveAttribute("data-status", "completed", { timeout: 120_000 });
  await pause(d, 4000);
  await d.context().close();
});
