import { test, expect } from "@playwright/test";
import { expectAudioFlowing, expectPhase, expectRegistered, openPhone, shot, snapshot } from "./helpers";

test.describe("WebRTC×SIP ソフトフォン", () => {
  test("01 登録 → 7000(エコー)へ発信 → 音声が往復 → 切断", async ({ browser }) => {
    const a = await openPhone(browser, "1001", "&dial=7000");
    await expectRegistered(a, "1001");
    await a.getByTestId("call").click();
    await expectPhase(a, "active");
    // 自分の偽マイク音が Asterisk の Echo で戻ってくる = 送受信の両方向でメディアが通っている
    await expectAudioFlowing(a);
    const q = (await snapshot(a)).quality!;
    expect(q.mos!).toBeGreaterThan(4.0);
    await shot(a, "01-echo-call");
    await a.getByTestId("hangup").click();
    await expectPhase(a, "ended");
    const s = await snapshot(a);
    const flow = s.sipLog.map((e) => `${e.dir} ${e.summary}`);
    expect(flow).toContain("out INVITE sip:7000@localhost");
    expect(flow).toContain("in 200 OK (INVITE)");
    expect(flow.some((f) => f.startsWith("out BYE"))).toBe(true);
    await expect(a.getByTestId("history")).toContainText("自分が切断");
    await a.context().close();
  });

  test("02 内線発着信 → 保留/再開 → ブラインド転送 → 切断", async ({ browser }) => {
    const a = await openPhone(browser, "1001", "&dial=1002"); // 発信者（顧客役）
    const b = await openPhone(browser, "1002"); // 受け手（オペレーター役）
    const c = await openPhone(browser, "1003"); // 転送先
    await Promise.all([expectRegistered(a, "1001"), expectRegistered(b, "1002"), expectRegistered(c, "1003")]);

    // 発信 → 着信 → 応答
    await a.getByTestId("call").click();
    await expectPhase(a, "ringing");
    await expectPhase(b, "incoming");
    await shot(b, "02-incoming");
    await b.getByTestId("answer").click();
    await expectPhase(a, "active");
    await expectPhase(b, "active");
    await expectAudioFlowing(a);
    await expectAudioFlowing(b);
    await shot(b, "03-connected");

    // 保留（re-INVITE sendonly）→ 相手には保留音が流れる → 再開
    await b.getByTestId("hold").click();
    await expectPhase(b, "held");
    await expect.poll(async () => ((await snapshot(a)).quality?.audioLevelIn ?? 0) > 0.001, { timeout: 10_000 }).toBe(true);
    await shot(b, "04-hold");
    await b.getByTestId("unhold").click();
    await expectPhase(b, "active");
    const bLog = (await snapshot(b)).sipLog.filter((e) => e.dir === "out" && e.summary.startsWith("INVITE"));
    expect(bLog.length).toBeGreaterThanOrEqual(2); // 保留・再開の re-INVITE

    // ブラインド転送（REFER）: B が A を 1003 へ転送
    await b.getByTestId("transfer-input").fill("1003");
    await b.getByTestId("transfer").click();
    await expectPhase(c, "incoming");
    await expectPhase(b, "ended");
    expect((await snapshot(b)).sipLog.some((e) => e.dir === "out" && e.summary.startsWith("REFER"))).toBe(true);
    await shot(c, "05-transfer-incoming");
    await c.getByTestId("answer").click();
    await expectPhase(c, "active");
    await expectAudioFlowing(c);
    await expectPhase(a, "active"); // A の通話は継続したまま相手が C に替わる
    await shot(c, "06-transferred-connected");

    // A が切断 → C は BYE を受けて終了
    await a.getByTestId("hangup").click();
    await expectPhase(c, "ended");
    expect((await snapshot(c)).endReason).toContain("相手が切断");
    await shot(a, "07-history");
    for (const p of [a, b, c]) await p.context().close();
  });

  test("03 障害の再現: 認証失敗（パスワード誤り）", async ({ browser }) => {
    const a = await openPhone(browser, "1001", "&pw=wrong-password");
    await expect(a.getByTestId("reg-state")).toHaveText("登録失敗", { timeout: 15_000 });
    await expect(a.getByTestId("reg-error")).toContainText("401");
    await shot(a, "08-auth-failure");
    await a.context().close();
  });

  test("04 障害の再現: TURN に届かず ICE 候補なし → SDP/ICE 交渉失敗を検知して切断", async ({ browser }) => {
    // relay のみ許可 + 存在しない TURN を指定 → ICE 候補が作れず、メディア経路が確立しない
    const a = await openPhone(browser, "1001", "&dial=7000&ice=relay&turn=" + encodeURIComponent("turn:127.0.0.1:3999?transport=tcp"));
    await expectRegistered(a, "1001");
    await a.getByTestId("call").click();
    await expectPhase(a, "ended", 30_000);
    await shot(a, "09-ice-failure");
    expect((await snapshot(a)).endReason).toMatch(/SDP\/ICE 交渉失敗|ICE/);
    await expect(a.getByTestId("history")).toContainText("交渉失敗");
    await a.context().close();
  });
});
