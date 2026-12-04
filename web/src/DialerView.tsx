// 大量発信（発信ジョブ）の管理画面。dialer API（FastAPI）を /api 経由で呼ぶ。
import { useEffect, useState } from "react";

interface Attempt {
  attempt_no: number;
  outcome: string | null;
  cause: number | null;
  cause_text: string | null;
  talk_seconds: number | null;
}
interface Contact {
  id: number;
  number: string;
  status: string;
  final_outcome: string | null;
  attempts: number;
  history: Attempt[];
}
interface Campaign {
  id: number;
  name: string;
  status: string;
  concurrency: number;
  max_attempts: number;
  peak_concurrency: number;
  active: number;
  total: number;
  attempts_total: number;
  counts: Record<string, number>;
  contacts?: Contact[];
}

const LABEL: Record<string, string> = {
  answered: "応答",
  busy: "話中",
  no_answer: "応答なし",
  congestion: "回線混雑",
  failed: "失敗",
  cancelled: "取消",
  pending: "待機",
  dialing: "発信中",
  retry_wait: "再発信待ち",
  running: "実行中",
  stopping: "停止中",
  stopped: "停止",
  completed: "完了",
};

// 模擬顧客番号: 末尾 0-4 応答 / 5-6 話中 / 7-8 応答なし / 9 回線混雑
const sampleNumbers = () => Array.from({ length: 20 }, (_, i) => `09010000${String(i).padStart(2, "0")}`).join("\n");

export function DialerView() {
  const [numbers, setNumbers] = useState(sampleNumbers());
  const [form, setForm] = useState({ concurrency: 4, max_attempts: 2, retry_delay_sec: 3, ring_timeout_sec: 6, cps: 5 });
  const [list, setList] = useState<Campaign[]>([]);
  const [current, setCurrent] = useState<Campaign | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [error, setError] = useState("");

  // 1秒ごとに一覧と選択中ジョブの詳細を更新
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const l: Campaign[] = await (await fetch("/api/campaigns")).json();
        if (!alive) return;
        setList(l);
        const id = selectedId ?? l[0]?.id;
        if (id) setCurrent(await (await fetch(`/api/campaigns/${id}`)).json());
        setError("");
      } catch {
        setError("dialer API に接続できません（docker compose up で dialer を起動してください）");
      }
    };
    load();
    const t = setInterval(load, 1000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [selectedId]);

  const start = async () => {
    const nums = numbers.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    const r = await fetch("/api/campaigns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: `job-${new Date().toLocaleTimeString("ja-JP", { hour12: false })}`, numbers: nums, ...form }),
    });
    if (!r.ok) {
      setError(`作成に失敗: ${r.status} ${await r.text()}`);
      return;
    }
    const c: Campaign = await r.json();
    setSelectedId(c.id);
  };

  const loadCsv = async (file: File) => {
    // CSV の1列目を番号として読む（見出し行は数字以外なので除外される）
    const text = await file.text();
    const nums = text.split(/\r?\n/).map((l) => l.split(",")[0].replace(/"/g, "").trim()).filter((s) => /^\+?[\d-]{2,}$/.test(s));
    setNumbers(nums.join("\n"));
  };

  const num = (k: keyof typeof form) => (
    <label>
      {{ concurrency: "同時発信数", max_attempts: "最大試行", retry_delay_sec: "再発信間隔(秒)", ring_timeout_sec: "呼出時間(秒)", cps: "発信/秒" }[k]}{" "}
      <input type="number" value={form[k]} onChange={(e) => setForm({ ...form, [k]: Number(e.target.value) })} data-testid={`f-${k}`} />
    </label>
  );

  const c = current;
  const done = c ? c.total - (c.counts.pending ?? 0) - (c.counts.dialing ?? 0) - (c.counts.retry_wait ?? 0) : 0;

  return (
    <main className="grid" style={{ gridTemplateColumns: "340px 1fr" }}>
      <section className="card">
        <h2>発信ジョブの作成</h2>
        <p className="hint">模擬顧客番号の末尾: 0-4 応答 / 5-6 話中 / 7-8 応答なし / 9 回線混雑</p>
        <textarea rows={10} value={numbers} onChange={(e) => setNumbers(e.target.value)} data-testid="numbers" />
        <div className="row">
          <input type="file" accept=".csv,text/csv" onChange={(e) => e.target.files?.[0] && loadCsv(e.target.files[0])} />
        </div>
        <div className="toolbar">
          {num("concurrency")}
          {num("max_attempts")}
          {num("retry_delay_sec")}
          {num("ring_timeout_sec")}
          {num("cps")}
        </div>
        <button className="primary" onClick={start} data-testid="start-campaign">発信開始</button>
        {error && <p className="error">{error}</p>}

        <h2>ジョブ一覧</h2>
        <table>
          <thead>
            <tr><th>#</th><th>状態</th><th>進捗</th><th>応答</th></tr>
          </thead>
          <tbody>
            {list.map((j) => (
              <tr key={j.id} onClick={() => setSelectedId(j.id)} style={{ cursor: "pointer", background: c?.id === j.id ? "#fff7d6" : undefined }}>
                <td>{j.id}</td>
                <td>{LABEL[j.status] ?? j.status}</td>
                <td>{j.total - (j.counts.pending ?? 0) - (j.counts.dialing ?? 0) - (j.counts.retry_wait ?? 0)}/{j.total}</td>
                <td>{j.counts.answered ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card">
        {!c ? (
          <p className="hint">ジョブを作成すると、ここに番号ごとの結果が表示されます</p>
        ) : (
          <>
            <h2>
              ジョブ #{c.id}（{LABEL[c.status] ?? c.status}）
              <small>同時発信数の上限 {c.concurrency} / 最大試行 {c.max_attempts} 回</small>
            </h2>
            <div className="stats" data-testid="campaign-stats" data-status={c.status}>
              <div>進捗<b>{done}/{c.total}</b></div>
              <div>発信中<b data-testid="active">{c.active}</b></div>
              <div>同時発信の最大<b data-testid="peak">{c.peak_concurrency}</b></div>
              <div>試行の合計<b>{c.attempts_total}</b></div>
              {["answered", "busy", "no_answer", "congestion", "failed", "cancelled"].map((k) =>
                c.counts[k] ? (
                  <div key={k} className={`st-${k}`}>{LABEL[k]}<b>{c.counts[k]}</b></div>
                ) : null,
              )}
            </div>
            <div className="row">
              <a href={`/api/campaigns/${c.id}/results.csv`} data-testid="csv-link"><button>結果を CSV で保存</button></a>
              {c.status === "running" && <button className="danger" onClick={() => fetch(`/api/campaigns/${c.id}/stop`, { method: "POST" })}>停止</button>}
            </div>
            <table data-testid="contacts">
              <thead>
                <tr><th>番号</th><th>状態・最終結果</th><th>試行</th><th>試行ごとの結果（切断理由コード）</th></tr>
              </thead>
              <tbody>
                {c.contacts?.map((ct) => {
                  const k = ct.final_outcome ?? ct.status;
                  return (
                    <tr key={ct.id}>
                      <td>{ct.number}</td>
                      <td className={`st-${k}`}>{LABEL[k] ?? k}</td>
                      <td>{ct.attempts}</td>
                      <td>
                        {ct.history.map((a) => (
                          <span key={a.attempt_no} style={{ marginRight: 10 }}>
                            {a.attempt_no}回目: {a.outcome ? LABEL[a.outcome] : "発信中"}
                            {a.cause ? `（${a.cause}）` : ""}
                            {a.talk_seconds ? ` ${a.talk_seconds}秒` : ""}
                          </span>
                        ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </>
        )}
      </section>
    </main>
  );
}
