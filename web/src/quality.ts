// RTCPeerConnection.getStats() から通話品質の指標を取り出す。
// MOS は E-model を簡略化した推定値（目安。厳密な品質評価ではない）。

export interface Quality {
  rttMs?: number; // 往復遅延（選択中の候補ペア、なければ RTCP の値）
  jitterMs?: number; // 受信ジッタ
  packetsReceived?: number;
  packetsLost?: number;
  lossPct?: number; // 直近1秒の損失率（累計値の差分から計算）
  mos?: number; // 推定 MOS（1.0〜4.5）
  audioLevelIn?: number; // 受信音声レベル（0〜1）。音が届いているかの確認用
  audioEnergyIn?: number; // 受信音声エネルギーの累計
  bytesIn?: number;
  bytesOut?: number;
  codec?: string;
  localCandidate?: string; // 例: "host udp" / "relay tcp"
  remoteCandidate?: string;
}

/** 簡略化した E-model による MOS 推定 */
export function estimateMos(rttMs: number, jitterMs: number, lossPct: number): number {
  const latency = rttMs / 2; // 片道遅延の目安
  const effective = latency + jitterMs * 2 + 10;
  let r = effective < 160 ? 93.2 - effective / 40 : 93.2 - (effective - 120) / 10;
  r -= lossPct * 2.5;
  r = Math.max(0, Math.min(100, r));
  const mos = 1 + 0.035 * r + 0.000007 * r * (r - 60) * (100 - r);
  return Math.round(Math.max(1, Math.min(4.5, mos)) * 100) / 100;
}

type Stat = Record<string, any>;

export async function collectQuality(pc: RTCPeerConnection, prev: Quality | null): Promise<Quality> {
  const report = await pc.getStats();
  const byId = new Map<string, Stat>();
  report.forEach((s: Stat) => byId.set(s.id, s));

  const q: Quality = {};
  let pair: Stat | undefined;
  report.forEach((s: Stat) => {
    if (s.type === "transport" && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId);
  });
  if (!pair) {
    report.forEach((s: Stat) => {
      if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s;
    });
  }
  if (pair) {
    if (typeof pair.currentRoundTripTime === "number") q.rttMs = pair.currentRoundTripTime * 1000;
    const l = byId.get(pair.localCandidateId);
    const r = byId.get(pair.remoteCandidateId);
    if (l) q.localCandidate = `${l.candidateType} ${l.relayProtocol ?? l.protocol}`;
    if (r) q.remoteCandidate = `${r.candidateType} ${r.protocol} ${r.address ?? ""}:${r.port ?? ""}`;
  }

  report.forEach((s: Stat) => {
    if (s.type === "inbound-rtp" && s.kind === "audio") {
      q.jitterMs = (s.jitter ?? 0) * 1000;
      q.packetsReceived = s.packetsReceived;
      q.packetsLost = s.packetsLost;
      q.bytesIn = s.bytesReceived;
      q.audioLevelIn = s.audioLevel;
      q.audioEnergyIn = s.totalAudioEnergy;
      const codec = s.codecId ? byId.get(s.codecId) : undefined;
      if (codec) q.codec = `${String(codec.mimeType).replace("audio/", "")}/${codec.clockRate}`;
    }
    if (s.type === "outbound-rtp" && s.kind === "audio") q.bytesOut = s.bytesSent;
    if (s.type === "remote-inbound-rtp" && s.kind === "audio" && q.rttMs === undefined && typeof s.roundTripTime === "number") {
      q.rttMs = s.roundTripTime * 1000;
    }
  });

  // 損失率は累計値の差分（直近の区間）で計算する
  if (q.packetsReceived !== undefined && q.packetsLost !== undefined) {
    const dRecv = q.packetsReceived - (prev?.packetsReceived ?? 0);
    const dLost = q.packetsLost - (prev?.packetsLost ?? 0);
    const total = dRecv + Math.max(0, dLost);
    q.lossPct = total > 0 ? (Math.max(0, dLost) / total) * 100 : 0;
  }
  if (q.jitterMs !== undefined) {
    q.mos = estimateMos(q.rttMs ?? 0, q.jitterMs, q.lossPct ?? 0);
  }
  return q;
}
