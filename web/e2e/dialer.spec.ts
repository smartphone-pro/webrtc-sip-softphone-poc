import { test, expect } from "@playwright/test";
import { shot } from "./helpers";

test("05 大量発信: 20件を同時発信数4で発信 → 再発信 → 結果の集計と CSV", async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto("/?view=dialer");
  await page.getByTestId("f-concurrency").fill("4");
  await page.getByTestId("start-campaign").click();
  const stats = page.getByTestId("campaign-stats");
  await expect(stats).toHaveAttribute("data-status", "running", { timeout: 10_000 });
  await expect(page.getByTestId("active")).toHaveText("4", { timeout: 15_000 }); // 上限まで並行して発信
  await shot(page, "10-dialer-running");
  await expect(stats).toHaveAttribute("data-status", "completed", { timeout: 120_000 });
  await expect(page.getByTestId("peak")).toHaveText("4"); // 上限を超えていない
  await shot(page, "11-dialer-completed");

  // 末尾の数字で決まる模擬結果どおりに集計される（0-4 応答 / 5-6 話中 / 7-8 応答なし / 9 混雑）
  await expect(stats).toContainText("応答10");
  await expect(stats).toContainText("話中4");
  await expect(stats).toContainText("応答なし4");
  await expect(stats).toContainText("回線混雑2");
  await expect(stats).toContainText("試行の合計30"); // 話中・応答なし・混雑の10件は2回ずつ

  const href = await page.getByTestId("csv-link").getAttribute("href");
  const csv = await (await page.request.get(href!)).text();
  expect(csv.split("\n").filter((l) => l.startsWith("0901")).length).toBe(30);
});
