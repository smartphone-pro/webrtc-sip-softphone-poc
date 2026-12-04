import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Softphone, type CallPhase, type IceMode, type PhoneConfig, type SipLogEntry } from "./phone";
import { DialerView } from "./DialerView";

// URL パラメータで初期値を変えられる（自動テストで 2〜3 タブを別内線にするため）
// 例: /?ext=1002&autoreg=1&ice=relay
const params = new URLSearchParams(location.search);
const defaultExt = params.get("ext") ?? "1001";
const initialConfig: PhoneConfig = {
  ext: defaultExt,
  password: params.get("pw") ?? `pass${defaultExt}`,
  wsUrl: params.get("ws") ?? `ws://${location.hostname}:8088/ws`,
  domain: params.get("domain") ?? "localhost",
  iceMode: (params.get("ice") as IceMode) ?? "direct",
  turnUrl: params.get("turn") ?? `turn:${location.hostname}:3478?transport=tcp`,
  turnUser: params.get("turnUser") ?? "poc",
  turnPass: params.get("turnPass") ?? "poc-secret",
};

const phone = new Softphone();
let autoRegistered = false;
// 自動テストから状態を読むために公開する
(window as unknown as { __phone: Softphone }).__phone = phone;

const PHASE_LABEL: Record<CallPhase, string> = {
  idle: "待機中",
  calling: "発信中",
  ringing: "呼び出し中",
  incoming: "着信中",
  active: "通話中",
  held: "保留中",
  transferring: "転送中",
  ended: "終了",
};

function fmtTime(t: number) {
  const d = new Date(t);
  return d.toLocaleTimeString("ja-JP", { hour12: false }) + "." + String(d.getMilliseconds()).padStart(3, "0");
}

function useTick(active: boolean) {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setN((n) => n + 1), 500);
    return () => clearInterval(id);
  }, [active]);
}

export function App() {
  const [view, setView] = useState<"phone" | "dialer">(params.get("view") === "dialer" ? "dialer" : "phone");
  return (
    <div className="app">
      <header>
        <h1>WebRTC×SIP Softphone PoC</h1>
        <nav>
          <button className={view === "phone" ? "tab on" : "tab"} onClick={() => setView("phone")} data-testid="tab-phone">
            ソフトフォン
          </button>
          <button className={view === "dialer" ? "tab on" : "tab"} onClick={() => setView("dialer")} data-testid="tab-dialer">
            大量発信
          </button>
        </nav>
      </header>
      <div style={{ display: view === "phone" ? "block" : "none" }}>
        <PhoneView />
      </div>
      {view === "dialer" && <DialerView />}
    </div>
  );
}

function PhoneView() {
  const s = useSyncExternalStore(phone.subscribe, phone.getSnapshot);
  const [cfg, setCfg] = useState<PhoneConfig>(initialConfig);
  const [dial, setDial] = useState(params.get("dial") ?? "7000");
  const [xfer, setXfer] = useState("1003");
  const [selected, setSelected] = useState<SipLogEntry | null>(null);
  const inCall = s.phase !== "idle" && s.phase !== "ended";
  useTick(s.phase === "active" || s.phase === "held");

  useEffect(() => {
    // StrictMode の二重実行で2回登録しないようにモジュール変数で1回に限定
    if (params.get("autoreg") === "1" && !autoRegistered) {
      autoRegistered = true;
      phone.connect(initialConfig);
    }
  }, []);

  const registered = s.registration === "registered";
  const duration = s.answeredAt && inCall ? Math.floor((Date.now() - s.answeredAt) / 1000) : 0;

  const press = (d: string) => {
    if (s.phase === "active") phone.sendDtmf(d);
    else setDial((v) => v + d);
  };

  return (
    <main className="grid">
      {/* ---- 左: 登録・ダイヤル・通話操作 ---- */}
      <section className="card">
        <h2>登録</h2>
        <div className="row">
          <label>内線</label>
          <select value={cfg.ext} disabled={registered} onChange={(e) => setCfg({ ...cfg, ext: e.target.value, password: `pass${e.target.value}` })} data-testid="ext">
            {["1001", "1002", "1003"].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </div>
        <div className="row">
          <label>パスワード</label>
          <input type="password" value={cfg.password} disabled={registered} onChange={(e) => setCfg({ ...cfg, password: e.target.value })} data-testid="password" />
        </div>
        <div className="row">
          <label>WebSocket</label>
          <input value={cfg.wsUrl} disabled={registered} onChange={(e) => setCfg({ ...cfg, wsUrl: e.target.value })} />
        </div>
        <div className="row">
          <label>メディア経路</label>
          <select value={cfg.iceMode} disabled={registered} onChange={(e) => setCfg({ ...cfg, iceMode: e.target.value as IceMode })} data-testid="ice-mode">
            <option value="direct">直接（host 候補）</option>
            <option value="relay">TURN 経由（relay のみ）</option>
          </select>
        </div>
        <div className="row">
          {registered ? (
            <button onClick={() => phone.disconnect()} data-testid="unregister">登録解除</button>
          ) : (
            <button className="primary" onClick={() => phone.connect(cfg)} data-testid="register">登録</button>
          )}
          <span className={`badge ${s.registration}`} data-testid="reg-state">
            {s.registration === "registered" ? `登録済み ${s.ext}` : s.registration === "registering" ? "登録中…" : s.registration === "failed" ? "登録失敗" : "未登録"}
          </span>
        </div>
        {s.registrationError && <p className="error" data-testid="reg-error">{s.registrationError}</p>}

        <h2>発信</h2>
        <div className="row">
          <input className="dial" value={dial} onChange={(e) => setDial(e.target.value)} placeholder="内線・番号" data-testid="dial-input" />
          <button onClick={() => setDial((v) => v.slice(0, -1))}>⌫</button>
        </div>
        <div className="pad">
          {["1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "0", "#"].map((d) => (
            <button key={d} onClick={() => press(d)}>{d}</button>
          ))}
        </div>
        <p className="hint">7000: エコー / 7001: 音声再生 / 1001〜1003: 内線 / 0X…: 模擬顧客</p>
        <div className="row">
          <button className="primary" disabled={!registered || inCall} onClick={() => phone.call(dial)} data-testid="call">発信</button>
          <button className="danger" disabled={!inCall} onClick={() => phone.hangup()} data-testid="hangup">切断</button>
        </div>
      </section>

      {/* ---- 中央: 通話中の状態・操作・品質 ---- */}
      <section className="card">
        <h2>通話</h2>
        <div className={`phase ${s.phase}`} data-testid="phase" data-phase={s.phase}>
          {PHASE_LABEL[s.phase]}
          {s.peer && inCall && <span className="peer">{s.direction === "in" ? "← " : "→ "}{s.peer}</span>}
          {duration > 0 && <span className="dur">{Math.floor(duration / 60)}:{String(duration % 60).padStart(2, "0")}</span>}
        </div>
        {s.phase === "ended" && s.endReason && <p className="hint" data-testid="end-reason">終了理由: {s.endReason}</p>}
        {s.phase === "incoming" && (
          <div className="row">
            <button className="primary" onClick={() => phone.answer()} data-testid="answer">応答</button>
            <button className="danger" onClick={() => phone.decline()} data-testid="decline">拒否</button>
          </div>
        )}
        {(s.phase === "active" || s.phase === "held") && (
          <>
            <div className="row">
              {s.held ? (
                <button onClick={() => phone.setHold(false)} data-testid="unhold">再開</button>
              ) : (
                <button onClick={() => phone.setHold(true)} data-testid="hold">保留</button>
              )}
              <button onClick={() => phone.toggleMute()} data-testid="mute">{s.muted ? "消音解除" : "消音"}</button>
            </div>
            <div className="row">
              <input value={xfer} onChange={(e) => setXfer(e.target.value)} style={{ width: 90 }} data-testid="transfer-input" />
              <button onClick={() => phone.transfer(xfer)} data-testid="transfer">ブラインド転送</button>
            </div>
          </>
        )}

        <h2>通話品質 <small>getStats・1秒ごと（グラフはジッタ）</small></h2>
        <QualityPanel />

        <h2>状態遷移</h2>
        <ol className="events" data-testid="events">
          {s.stateEvents.slice(-14).map((e, i) => (
            <li key={i}><time>{fmtTime(e.time)}</time> {e.label}</li>
          ))}
        </ol>
      </section>

      {/* ---- 右: SIP ログ ---- */}
      <section className="card">
        <h2>SIP シグナリング <small>{s.sipLog.length} 件</small></h2>
        <div className="siplog" data-testid="siplog">
          {s.sipLog.slice(-60).map((e) => (
            <div key={e.id} className={`sip ${e.dir} ${selected?.id === e.id ? "sel" : ""}`} onClick={() => setSelected(e)}>
              <time>{fmtTime(e.time)}</time>
              <span className="arrow">{e.dir === "out" ? "→" : "←"}</span>
              <span className="sum">{e.summary}</span>
            </div>
          ))}
        </div>
        {selected && <pre className="raw">{selected.raw}</pre>}
      </section>

      <section className="card wide">
        <h2>通話履歴</h2>
        <table data-testid="history">
          <thead>
            <tr><th>開始</th><th>方向</th><th>相手</th><th>結果</th></tr>
          </thead>
          <tbody>
            {s.history.map((h) => (
              <tr key={h.id}>
                <td>{fmtTime(h.startedAt)}</td>
                <td>{h.direction === "out" ? "発信" : "着信"}</td>
                <td>{h.peer}</td>
                <td>{h.result}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}

function QualityPanel() {
  const s = useSyncExternalStore(phone.subscribe, phone.getSnapshot);
  const q = s.quality;
  const series = s.qualitySeries;
  const spark = useMemo(() => {
    const vals = series.map((p) => p.jitterMs ?? 0);
    const max = Math.max(5, ...vals);
    return vals.map((v, i) => `${(i / Math.max(1, vals.length - 1)) * 200},${30 - (v / max) * 28}`).join(" ");
  }, [series]);
  if (!q) return <p className="hint">通話中に表示します</p>;
  const f = (v?: number, d = 1) => (v === undefined ? "-" : v.toFixed(d));
  return (
    <div className="quality" data-testid="quality">
      <div><label>RTT</label><b>{f(q.rttMs)} ms</b></div>
      <div><label>ジッタ</label><b>{f(q.jitterMs)} ms</b></div>
      <div><label>損失率</label><b>{f(q.lossPct)} %</b></div>
      <div><label>推定MOS</label><b data-testid="mos">{f(q.mos, 2)}</b></div>
      <div><label>受信音量</label><b data-testid="audio-level">{f(q.audioLevelIn, 3)}</b></div>
      <div><label>コーデック</label><b>{q.codec ?? "-"}</b></div>
      <div className="full"><label>経路</label><b data-testid="candidate">{q.localCandidate ?? "-"} ⇄ {q.remoteCandidate ?? "-"}</b></div>
      <div className="full"><label>受信/送信</label><b>{q.packetsReceived ?? 0} pkt（損失 {q.packetsLost ?? 0}）/ {Math.round((q.bytesOut ?? 0) / 1024)} KB</b></div>
      <svg className="full spark" viewBox="0 0 200 30"><polyline points={spark} /></svg>
    </div>
  );
}
