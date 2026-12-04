import { expect, type Browser, type Page } from "@playwright/test";
import path from "node:path";

export const SHOT_DIR = path.resolve(__dirname, "../../docs/screenshots");

/** 内線を指定してソフトフォンを開き、登録完了まで待つ（偽マイクを注入） */
export async function openPhone(browser: Browser, ext: string, extra = ""): Promise<Page> {
  // マイク許可を与える。Chrome は許可がないと host 候補を mDNS 名（xxx.local）で隠し、
  // Asterisk はそれを解決できず ICE が失敗する（実測。docs/troubleshooting.md 参照）
  const ctx = await browser.newContext({ permissions: ["microphone"] });
  const page = await ctx.newPage();
  // Chromium の --use-fake-device-for-media-stream はこの macOS 環境で getUserMedia が応答しなかったため、
  // WebAudio の発振音を返す偽マイクに置き換える（README「制約」参照）
  await page.addInitScript({ path: path.resolve(__dirname, "fake-mic.js") });
  await page.goto(`/?ext=${ext}&autoreg=1${extra}`);
  return page;
}

export async function expectRegistered(page: Page, ext: string) {
  await expect(page.getByTestId("reg-state")).toHaveText(`登録済み ${ext}`, { timeout: 15_000 });
}

export async function phase(page: Page) {
  return page.getByTestId("phase").getAttribute("data-phase");
}

export async function expectPhase(page: Page, p: string, timeout = 15_000) {
  await expect(page.getByTestId("phase")).toHaveAttribute("data-phase", p, { timeout });
}

type Snap = {
  quality: { audioLevelIn?: number; packetsReceived?: number; mos?: number; localCandidate?: string } | null;
  endReason?: string;
  sipLog: { dir: string; summary: string }[];
  stateEvents: { label: string }[];
};

export function snapshot(page: Page): Promise<Snap> {
  return page.evaluate(() => (window as any).__phone.getSnapshot());
}

/** 受信音声が届いていること（音量とパケット数）を確認する */
export async function expectAudioFlowing(page: Page, minPackets = 50) {
  await expect
    .poll(async () => {
      const q = (await snapshot(page)).quality;
      return q && (q.packetsReceived ?? 0) >= minPackets && (q.audioLevelIn ?? 0) > 0.01;
    }, { timeout: 15_000 })
    .toBe(true);
}

export async function shot(page: Page, name: string) {
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) });
}
