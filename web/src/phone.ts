// ソフトフォンの中核。SIP.js（SIP over WebSocket）で Asterisk に登録し、
// 発着信・保留・転送・DTMF・切断と、SIP ログ・状態遷移・通話品質を管理する。
// UI（React）からは subscribe / getSnapshot で状態を読む。
import {
  Invitation,
  Inviter,
  Registerer,
  RegistererState,
  Session,
  SessionState,
  UserAgent,
  Web,
} from "sip.js";
import type { IncomingResponse } from "sip.js/lib/core";
import { collectQuality, type Quality } from "./quality";

export type CallPhase =
  | "idle"
  | "calling" // INVITE 送信〜100 Trying
  | "ringing" // 180/183 受信（相手を呼び出し中）
  | "incoming" // 着信中（応答待ち）
  | "active" // 通話中
  | "held" // 保留中（こちらから保留）
  | "transferring" // REFER 送信〜完了待ち
  | "ended";

export type IceMode = "direct" | "relay";

export interface PhoneConfig {
  ext: string;
  password: string;
  wsUrl: string;
  domain: string;
  iceMode: IceMode;
  turnUrl: string;
  turnUser: string;
  turnPass: string;
}

export interface SipLogEntry {
  id: number;
  time: number;
  dir: "out" | "in";
  summary: string; // 例: "INVITE sip:7000@localhost" / "200 OK (INVITE)"
  callId: string;
  raw: string;
}

export interface StateEvent {
  time: number;
  label: string; // 例: "calling → ringing" / "ICE: connected"
}

export interface CallRecord {
  id: string;
  direction: "out" | "in";
  peer: string;
  startedAt: number;
  answeredAt?: number;
  endedAt?: number;
  result: string;
}

export interface QualityPoint {
  t: number;
  rttMs?: number;
  jitterMs?: number;
  lossPct?: number;
  mos?: number;
}

export interface PhoneSnapshot {
  transport: "disconnected" | "connecting" | "connected";
  registration: "unregistered" | "registering" | "registered" | "failed";
  registrationError?: string;
  ext?: string;
  phase: CallPhase;
  direction?: "out" | "in";
  peer?: string;
  muted: boolean;
  held: boolean;
  answeredAt?: number;
  endReason?: string;
  iceState?: string;
  stateEvents: StateEvent[];
  sipLog: SipLogEntry[];
  history: CallRecord[];
  quality: Quality | null;
  qualitySeries: QualityPoint[];
}

const MAX_LOG = 400;
const ICE_TIMEOUT_MS = 8000;

const initialSnapshot: PhoneSnapshot = {
  transport: "disconnected",
  registration: "unregistered",
  phase: "idle",
  muted: false,
  held: false,
  stateEvents: [],
  sipLog: [],
  history: [],
  quality: null,
  qualitySeries: [],
};

/** SIP メッセージ全文から一覧表示用の要約と Call-ID を取り出す */
export function summarizeSip(raw: string): { summary: string; callId: string } {
  const lines = raw.split(/\r?\n/);
  const first = lines[0] ?? "";
  const header = (name: string, short?: string) => {
    const re = new RegExp(`^(?:${name}${short ? "|" + short : ""})\\s*:\\s*(.*)$`, "i");
    for (const l of lines) {
      const m = l.match(re);
      if (m) return m[1].trim();
    }
    return "";
  };
  const callId = header("Call-ID", "i");
  const cseq = header("CSeq");
  let summary = first;
  const resp = first.match(/^SIP\/2\.0\s+(\d{3})\s*(.*)$/);
  if (resp) {
    const method = cseq.split(/\s+/)[1] ?? "";
    summary = `${resp[1]} ${resp[2]} (${method})`;
  } else {
    summary = first.replace(/\s+SIP\/2\.0$/, "");
  }
  return { summary, callId };
}

export class Softphone {
  private snap: PhoneSnapshot = { ...initialSnapshot };
  private listeners = new Set<() => void>();
  private ua?: UserAgent;
  private registerer?: Registerer;
  private session?: Session;
  private config?: PhoneConfig;
  private record?: CallRecord;
  private logSeq = 0;
  private qualityTimer?: number;
  private endReasonHint?: string;
  private iceTimer?: number;
  readonly remoteAudio: HTMLAudioElement;

  constructor() {
    this.remoteAudio = new Audio();
    this.remoteAudio.autoplay = true;
  }

  // ---- 状態の購読（React の useSyncExternalStore 用） ----
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSnapshot = () => this.snap;

  private set(patch: Partial<PhoneSnapshot>) {
    this.snap = { ...this.snap, ...patch };
    this.listeners.forEach((fn) => fn());
  }

  private event(label: string) {
    const ev = { time: Date.now(), label };
    this.set({ stateEvents: [...this.snap.stateEvents, ev].slice(-200) });
  }

  private setPhase(phase: CallPhase, note?: string) {
    const prev = this.snap.phase;
    if (prev === phase) return;
    this.set({ phase });
    this.event(`${prev} → ${phase}${note ? `（${note}）` : ""}`);
  }

  private pushSip(dir: "out" | "in", raw: string) {
    const { summary, callId } = summarizeSip(raw);
    const entry: SipLogEntry = { id: ++this.logSeq, time: Date.now(), dir, summary, callId, raw };
    this.set({ sipLog: [...this.snap.sipLog, entry].slice(-MAX_LOG) });
  }

  // ---- 登録 ----
  async connect(config: PhoneConfig) {
    await this.disconnect();
    this.config = config;
    const iceServers: RTCIceServer[] =
      config.iceMode === "relay"
        ? [{ urls: config.turnUrl, username: config.turnUser, credential: config.turnPass }]
        : [];

    const ua = new UserAgent({
      uri: UserAgent.makeURI(`sip:${config.ext}@${config.domain}`),
      displayName: config.ext,
      authorizationUsername: config.ext,
      authorizationPassword: config.password,
      transportOptions: { server: config.wsUrl, traceSip: true, connectionTimeout: 5 },
      sessionDescriptionHandlerFactoryOptions: {
        iceGatheringTimeout: 2000,
        peerConnectionConfiguration: {
          iceServers,
          iceTransportPolicy: config.iceMode === "relay" ? "relay" : "all",
        },
      },
      logBuiltinEnabled: false,
      logLevel: "log",
      logConnector: (level, category, _label, content) => {
        if (level === "error" || level === "warn") {
          console.warn(`[sip.js ${category}] ${content}`);
          // メディア交渉の失敗（例: ICE 候補なしのオファーに ice-ufrag のない応答が返る）を終了理由に残す
          const sdp = content.match(/setDescription failed - (.*)$/);
          if (sdp && this.session) this.endReasonHint ??= `SDP/ICE 交渉失敗（${sdp[1].replace(/^.*Failed to set remote \w+ sdp: /, "")}）`;
        }
        if (!category.toLowerCase().endsWith("transport")) return;
        const send = content.match(/^Sending WebSocket message:\n\n([\s\S]*)$/);
        const recv = content.match(/^Received WebSocket (?:text|binary) message:\n\n([\s\S]*)$/);
        if (send) this.pushSip("out", send[1].trim());
        else if (recv) this.pushSip("in", recv[1].trim());
      },
      delegate: {
        onConnect: () => this.set({ transport: "connected" }),
        onDisconnect: (err) => {
          this.set({ transport: "disconnected", registration: "unregistered" });
          if (err) this.event(`WebSocket 切断: ${err.message}`);
        },
        onInvite: (invitation) => this.onInvite(invitation),
      },
    });
    this.ua = ua;
    this.set({ transport: "connecting", registration: "registering", registrationError: undefined, ext: config.ext });
    try {
      await ua.start();
    } catch (e) {
      this.set({ transport: "disconnected", registration: "failed", registrationError: `WebSocket 接続失敗: ${(e as Error).message}` });
      this.event(`WebSocket 接続失敗（${config.wsUrl}）`);
      return;
    }

    const registerer = new Registerer(ua, { expires: 300 });
    this.registerer = registerer;
    registerer.stateChange.addListener((s) => {
      if (s === RegistererState.Registered) {
        this.set({ registration: "registered", registrationError: undefined });
        this.event(`登録完了（${config.ext}）`);
      } else if (s === RegistererState.Unregistered && this.snap.registration !== "failed") {
        this.set({ registration: "unregistered" });
      }
    });
    await registerer.register({
      requestDelegate: {
        onReject: (res: IncomingResponse) => {
          const msg = `${res.message.statusCode} ${res.message.reasonPhrase}`;
          this.set({ registration: "failed", registrationError: `登録拒否: ${msg}` });
          this.event(`登録拒否 ${msg}`);
        },
      },
    });
  }

  async disconnect() {
    this.stopQuality();
    try {
      if (this.session) await this.hangup();
      if (this.registerer && this.snap.registration === "registered") await this.registerer.unregister();
      await this.ua?.stop();
    } catch {
      /* 終了処理の失敗は無視 */
    }
    this.ua = undefined;
    this.registerer = undefined;
    this.set({ transport: "disconnected", registration: "unregistered" });
  }

  // ---- 発信 ----
  async call(target: string) {
    if (!this.ua || this.session) return;
    const uri = UserAgent.makeURI(`sip:${target}@${this.config!.domain}`);
    if (!uri) throw new Error("宛先が不正です");
    const inviter = new Inviter(this.ua, uri, {
      sessionDescriptionHandlerOptions: { constraints: { audio: true, video: false } },
    });
    this.beginSession(inviter, "out", target);
    this.setPhase("calling", `→ ${target}`);
    await inviter.invite({
      requestDelegate: {
        onProgress: (res) => {
          const code = res.message.statusCode;
          if (code === 180 || code === 183) this.setPhase("ringing", `${code}`);
        },
        onReject: (res) => {
          this.endReasonHint = `${res.message.statusCode} ${res.message.reasonPhrase}`;
        },
      },
    }).catch((e) => {
      this.endReasonHint = `発信失敗: ${(e as Error).message}`;
    });
  }

  // ---- 着信 ----
  private onInvite(invitation: Invitation) {
    if (this.session) {
      // 1通話のみ扱う。通話中の着信は 486 Busy Here で断る
      invitation.reject({ statusCode: 486 }).catch(() => undefined);
      this.event(`通話中のため着信を拒否（486）: ${invitation.remoteIdentity.uri.user}`);
      return;
    }
    const peer = invitation.remoteIdentity.uri.user ?? "unknown";
    this.beginSession(invitation, "in", peer);
    this.setPhase("incoming", `← ${peer}`);
  }

  async answer() {
    const s = this.session;
    if (!(s instanceof Invitation)) return;
    await s.accept({ sessionDescriptionHandlerOptions: { constraints: { audio: true, video: false } } });
  }

  async decline() {
    const s = this.session;
    if (!(s instanceof Invitation)) return;
    this.endReasonHint = "着信拒否（603）";
    await s.reject({ statusCode: 603 });
  }

  // ---- 通話制御 ----
  async hangup() {
    const s = this.session;
    if (!s) return;
    this.endReasonHint ??= "自分が切断";
    switch (s.state) {
      case SessionState.Initial:
      case SessionState.Establishing:
        if (s instanceof Inviter) await s.cancel();
        else if (s instanceof Invitation) await s.reject();
        break;
      case SessionState.Established:
        await s.bye();
        break;
    }
  }

  async setHold(hold: boolean) {
    const s = this.session;
    if (!s || s.state !== SessionState.Established) return;
    const opts = (s.sessionDescriptionHandlerOptionsReInvite ?? {}) as Web.SessionDescriptionHandlerOptions;
    opts.hold = hold;
    s.sessionDescriptionHandlerOptionsReInvite = opts;
    await new Promise<void>((resolve, reject) => {
      s.invite({
        requestDelegate: {
          onAccept: () => {
            this.set({ held: hold });
            this.applyTrackState();
            this.setPhase(hold ? "held" : "active", hold ? "re-INVITE sendonly" : "re-INVITE sendrecv");
            resolve();
          },
          onReject: (res) => {
            this.event(`保留の切替に失敗: ${res.message.statusCode}`);
            reject(new Error(String(res.message.statusCode)));
          },
        },
      }).catch(reject);
    });
  }

  toggleMute() {
    this.set({ muted: !this.snap.muted });
    this.applyTrackState();
    this.event(this.snap.muted ? "マイク消音" : "マイク消音を解除");
  }

  /** ブラインド転送（REFER）。転送が受け付けられると Asterisk 側から BYE が来て終了する */
  async transfer(target: string) {
    const s = this.session;
    if (!s || s.state !== SessionState.Established) return;
    const uri = UserAgent.makeURI(`sip:${target}@${this.config!.domain}`);
    if (!uri) return;
    this.setPhase("transferring", `REFER → ${target}`);
    this.endReasonHint = `転送（→ ${target}）`;
    await s.refer(uri, {
      requestDelegate: {
        // 202 Accepted を受けたら転送元はここで通話から抜ける（BYE）。相手は Asterisk が転送先へつなぐ
        onAccept: () => {
          this.event("REFER 202 Accepted → BYE で離脱");
          s.bye().catch(() => undefined);
        },
        onReject: (res) => {
          this.endReasonHint = undefined;
          this.event(`転送拒否 ${res.message.statusCode}`);
          this.setPhase(this.snap.held ? "held" : "active");
        },
      },
    });
  }

  sendDtmf(digit: string) {
    const sdh = this.session?.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined;
    if (sdh?.sendDtmf(digit)) this.event(`DTMF 送信: ${digit}`);
  }

  // ---- セッション共通処理 ----
  private beginSession(session: Session, direction: "out" | "in", peer: string) {
    this.session = session;
    this.endReasonHint = undefined;
    this.record = { id: crypto.randomUUID(), direction, peer, startedAt: Date.now(), result: "" };
    this.set({ direction, peer, held: false, muted: false, answeredAt: undefined, endReason: undefined, iceState: undefined, quality: null, qualitySeries: [] });

    session.delegate = {
      onBye: () => {
        this.endReasonHint ??= "相手が切断（BYE 受信）";
      },
      onSessionDescriptionHandler: (sdh) => {
        const pc = (sdh as Web.SessionDescriptionHandler).peerConnection;
        if (!pc) return;
        pc.addEventListener("iceconnectionstatechange", () => {
          this.set({ iceState: pc.iceConnectionState });
          this.event(`ICE: ${pc.iceConnectionState}`);
          if (pc.iceConnectionState === "failed") {
            this.endReasonHint = "ICE 失敗（メディア経路を確立できない）";
            this.hangup().catch(() => undefined);
          }
        });
      },
    };

    session.stateChange.addListener((state) => {
      if (state === SessionState.Established) {
        this.record!.answeredAt = Date.now();
        this.set({ answeredAt: this.record!.answeredAt });
        this.attachRemoteAudio();
        this.setPhase("active", "200 OK / ACK");
        this.startQuality();
        this.watchIce();
      } else if (state === SessionState.Terminated) {
        this.finishSession();
      }
    });
  }

  /** 応答後、一定時間内に ICE がつながらなければ「メディア経路なし」として切断する（無音通話の防止） */
  private watchIce() {
    window.clearTimeout(this.iceTimer);
    const session = this.session;
    this.iceTimer = window.setTimeout(() => {
      const st = this.snap.iceState;
      if (this.session === session && st !== "connected" && st !== "completed") {
        this.event(`ICE 接続タイムアウト（状態: ${st ?? "new"}）`);
        this.endReasonHint = "ICE 接続タイムアウト（メディア経路を確立できない）";
        this.hangup().catch(() => undefined);
      }
    }, ICE_TIMEOUT_MS);
  }

  private finishSession() {
    window.clearTimeout(this.iceTimer);
    this.stopQuality();
    const reason =
      this.endReasonHint ??
      (this.record?.answeredAt ? "通話終了" : this.record?.direction === "in" ? "不在着信（相手が取消）" : "未応答で終了");
    if (this.record) {
      this.record.endedAt = Date.now();
      this.record.result = this.record.answeredAt ? `通話 ${Math.round((this.record.endedAt - this.record.answeredAt) / 1000)}秒・${reason}` : reason;
      this.set({ history: [this.record, ...this.snap.history].slice(0, 50) });
    }
    this.session = undefined;
    this.record = undefined;
    this.remoteAudio.srcObject = null;
    this.set({ endReason: reason, held: false, muted: false });
    this.setPhase("ended", reason);
    // 少し置いて待機状態へ戻す（終了理由を画面に残すため phase だけ戻す）
    window.setTimeout(() => {
      if (!this.session) this.setPhase("idle");
    }, 1500);
  }

  private attachRemoteAudio() {
    const sdh = this.session?.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined;
    if (!sdh) return;
    this.remoteAudio.srcObject = sdh.remoteMediaStream;
    this.remoteAudio.play().catch(() => this.event("自動再生がブロックされました（画面をクリックすると再生）"));
  }

  private applyTrackState() {
    const pc = (this.session?.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined)?.peerConnection;
    if (!pc) return;
    pc.getSenders().forEach((s) => {
      if (s.track) s.track.enabled = !this.snap.held && !this.snap.muted;
    });
    pc.getReceivers().forEach((r) => {
      if (r.track) r.track.enabled = !this.snap.held;
    });
  }

  // ---- 通話品質（getStats を1秒ごとに取得） ----
  private startQuality() {
    this.stopQuality();
    let prev: Quality | null = null;
    this.qualityTimer = window.setInterval(async () => {
      const pc = (this.session?.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined)?.peerConnection;
      if (!pc) return;
      const q = await collectQuality(pc, prev);
      prev = q;
      const point: QualityPoint = { t: Date.now(), rttMs: q.rttMs, jitterMs: q.jitterMs, lossPct: q.lossPct, mos: q.mos };
      this.set({ quality: q, qualitySeries: [...this.snap.qualitySeries, point].slice(-60) });
    }, 1000);
  }

  private stopQuality() {
    if (this.qualityTimer) window.clearInterval(this.qualityTimer);
    this.qualityTimer = undefined;
  }
}
