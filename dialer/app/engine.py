"""発信ジョブの実行エンジン。

- 同時発信数の上限: asyncio.Semaphore で「通話中＋呼び出し中」の数を制限する
- 発信レート（CPS）の上限: 発信開始の最小間隔を空ける（キャリアの発信規制を想定）
- 再発信: 話中・応答なし・回線混雑は retry_delay_sec 待って再発信（最大 max_attempts 回）
  待っている間は枠を占有しない（他の番号の発信に枠を回す）
- 結果記録: 試行ごとに attempts テーブルへ、最終結果を contacts テーブルへ保存
発信そのものは Originator（ARI 実装／テスト用の偽実装）に任せる。
"""
import asyncio
import logging
import time
from typing import Protocol

from .db import Database
from .models import RETRYABLE, CallResult, Outcome

log = logging.getLogger("dialer.engine")


class Originator(Protocol):
    async def dial(self, number: str, ring_timeout: int) -> CallResult: ...


class RateLimiter:
    """発信開始の間隔を 1/cps 秒以上に保つ。"""

    def __init__(self, cps: float):
        self.interval = 1.0 / cps if cps > 0 else 0.0
        self._lock = asyncio.Lock()
        self._next = 0.0

    async def wait(self):
        async with self._lock:
            now = time.monotonic()
            if now < self._next:
                await asyncio.sleep(self._next - now)
            self._next = max(now, self._next) + self.interval


class CampaignRunner:
    def __init__(self, db: Database, originator: Originator, campaign_id: int, cps: float = 5.0):
        self.db = db
        self.originator = originator
        self.cid = campaign_id
        self.cps = cps
        self.active = 0
        self.peak = 0
        self.stop_requested = False
        self.task: asyncio.Task | None = None

    def start(self) -> asyncio.Task:
        self.task = asyncio.create_task(self.run())
        return self.task

    def stop(self):
        self.stop_requested = True
        self.db.execute("UPDATE campaigns SET status='stopping' WHERE id=? AND status='running'", (self.cid,))

    async def run(self):
        c = self.db.query("SELECT * FROM campaigns WHERE id=?", (self.cid,))[0]
        contacts = self.db.query("SELECT * FROM contacts WHERE campaign_id=? AND status='pending' ORDER BY id", (self.cid,))
        sem = asyncio.Semaphore(c["concurrency"])
        limiter = RateLimiter(self.cps)
        log.info("campaign %s start: %d numbers, concurrency=%d", self.cid, len(contacts), c["concurrency"])
        await asyncio.gather(*(self._handle(ct, c, sem, limiter) for ct in contacts))
        status = "stopped" if self.stop_requested else "completed"
        self.db.execute("UPDATE campaigns SET status=?, finished_at=? WHERE id=?", (status, time.time(), self.cid))
        log.info("campaign %s %s (peak concurrency=%d)", self.cid, status, self.peak)

    async def _handle(self, contact: dict, c: dict, sem: asyncio.Semaphore, limiter: RateLimiter):
        result: CallResult | None = None
        for attempt in range(1, c["max_attempts"] + 1):
            if self.stop_requested:
                break
            async with sem:
                if self.stop_requested:
                    break
                await limiter.wait()
                result = await self._attempt(contact, attempt, c["ring_timeout_sec"])
            if result.outcome not in RETRYABLE or attempt == c["max_attempts"]:
                break
            self.db.execute("UPDATE contacts SET status='retry_wait' WHERE id=?", (contact["id"],))
            await asyncio.sleep(c["retry_delay_sec"])

        if result is None:  # 一度も発信せずに停止された
            self.db.execute("UPDATE contacts SET status='done', final_outcome='cancelled' WHERE id=?", (contact["id"],))
        else:
            self.db.execute(
                "UPDATE contacts SET status='done', final_outcome=? WHERE id=?", (result.outcome.value, contact["id"])
            )

    async def _attempt(self, contact: dict, attempt: int, ring_timeout: int) -> CallResult:
        self.active += 1
        if self.active > self.peak:
            self.peak = self.active
            self.db.execute("UPDATE campaigns SET peak_concurrency=? WHERE id=?", (self.peak, self.cid))
        self.db.execute("UPDATE contacts SET status='dialing', attempts=? WHERE id=?", (attempt, contact["id"]))
        aid = self.db.execute(
            "INSERT INTO attempts(contact_id,attempt_no,started_at) VALUES(?,?,?)", (contact["id"], attempt, time.time())
        ).lastrowid
        try:
            result = await self.originator.dial(contact["number"], ring_timeout)
        except Exception as e:  # 発信処理の例外は FAILED として記録し、ジョブ全体は止めない
            log.exception("dial failed: %s", contact["number"])
            result = CallResult(Outcome.FAILED, cause_text=str(e))
        finally:
            self.active -= 1
        self.db.execute(
            "UPDATE attempts SET ended_at=?, outcome=?, cause=?, cause_text=?, talk_seconds=?, channel_id=? WHERE id=?",
            (time.time(), result.outcome.value, result.cause, result.cause_text, result.talk_seconds, result.channel_id, aid),
        )
        return result
