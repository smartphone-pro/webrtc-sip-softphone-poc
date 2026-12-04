"""発信エンジンの単体テスト（偽の Originator を使い、Asterisk なしで動作を確認する）。"""
import asyncio

import pytest

from app.db import Database
from app.engine import CampaignRunner
from app.models import CallResult, Outcome, outcome_from_cause


class FakeOriginator:
    """番号ごとに結果の列を返す偽の発信器。同時に処理中の数（最大値）を記録する。"""

    def __init__(self, script: dict[str, list[Outcome]], delay: float = 0.05):
        self.script = {k: list(v) for k, v in script.items()}
        self.delay = delay
        self.current = 0
        self.peak = 0
        self.calls: list[str] = []

    async def dial(self, number: str, ring_timeout: int) -> CallResult:
        self.current += 1
        self.peak = max(self.peak, self.current)
        self.calls.append(number)
        try:
            await asyncio.sleep(self.delay)
            seq = self.script.get(number, [Outcome.ANSWERED])
            outcome = seq.pop(0) if len(seq) > 1 else seq[0]
            return CallResult(outcome)
        finally:
            self.current -= 1


def make(db, numbers, **kw):
    params = dict(concurrency=3, max_attempts=3, retry_delay_sec=0.01, ring_timeout_sec=5)
    params.update(kw)
    return db.create_campaign("t", numbers, **params)


async def test_concurrency_limit_is_respected():
    db = Database()
    numbers = [f"0901000{i:04d}" for i in range(20)]
    fake = FakeOriginator({}, delay=0.05)
    runner = CampaignRunner(db, fake, make(db, numbers, concurrency=4), cps=1000)
    await runner.run()
    assert fake.peak == 4  # 上限まで使い、超えない
    assert runner.peak == 4
    assert len(fake.calls) == 20
    s = db.campaign_summary(runner.cid)
    assert s["status"] == "completed" and s["counts"] == {"answered": 20} and s["peak_concurrency"] == 4


async def test_retry_until_answered_and_give_up_after_max_attempts():
    db = Database()
    fake = FakeOriginator({
        "0901": [Outcome.BUSY, Outcome.ANSWERED],  # 2回目で応答
        "0902": [Outcome.NO_ANSWER],  # 3回とも応答なし → 打ち切り
        "0903": [Outcome.FAILED],  # 発信失敗は再発信しない
    })
    runner = CampaignRunner(db, fake, make(db, ["0901", "0902", "0903"], max_attempts=3), cps=1000)
    await runner.run()
    assert fake.calls.count("0901") == 2
    assert fake.calls.count("0902") == 3
    assert fake.calls.count("0903") == 1
    by = {c["number"]: c for c in db.contacts_with_attempts(runner.cid)}
    assert by["0901"]["final_outcome"] == "answered" and [a["outcome"] for a in by["0901"]["history"]] == ["busy", "answered"]
    assert by["0902"]["final_outcome"] == "no_answer" and by["0902"]["attempts"] == 3
    assert by["0903"]["final_outcome"] == "failed"


async def test_retry_wait_does_not_hold_a_slot():
    """再発信待ちの間は枠を空け、他の番号の発信を先に進める。"""
    db = Database()
    fake = FakeOriginator({"A": [Outcome.BUSY, Outcome.ANSWERED]}, delay=0.02)
    runner = CampaignRunner(db, fake, make(db, ["A", "B", "C"], concurrency=1, retry_delay_sec=0.2), cps=1000)
    await runner.run()
    assert fake.calls == ["A", "B", "C", "A"]


async def test_rate_limit_spaces_out_call_starts():
    db = Database()
    fake = FakeOriginator({}, delay=0.0)
    runner = CampaignRunner(db, fake, make(db, [str(1000 + i) for i in range(6)], concurrency=6), cps=10)
    loop = asyncio.get_running_loop()
    t0 = loop.time()
    await runner.run()
    assert loop.time() - t0 >= 0.45  # 6件を 10cps → 少なくとも 0.5秒前後かかる


async def test_stop_cancels_pending_numbers():
    db = Database()
    fake = FakeOriginator({}, delay=0.2)
    runner = CampaignRunner(db, fake, make(db, [str(i) for i in range(10)], concurrency=2), cps=1000)
    task = runner.start()
    await asyncio.sleep(0.05)
    runner.stop()
    await task
    s = db.campaign_summary(runner.cid)
    assert s["status"] == "stopped"
    assert s["counts"].get("cancelled", 0) == 8  # 発信中だった2件だけ完了
    assert s["counts"].get("answered", 0) == 2


async def test_originator_exception_is_recorded_as_failed():
    class Boom:
        async def dial(self, number, ring_timeout):
            raise RuntimeError("ARI down")

    db = Database()
    runner = CampaignRunner(db, Boom(), make(db, ["1"]), cps=1000)
    await runner.run()
    c = db.contacts_with_attempts(runner.cid)[0]
    assert c["final_outcome"] == "failed" and "ARI down" in c["history"][0]["cause_text"]


@pytest.mark.parametrize("cause,expected", [(17, Outcome.BUSY), (19, Outcome.NO_ANSWER), (34, Outcome.CONGESTION), (16, Outcome.FAILED)])
def test_outcome_from_q850_cause(cause, expected):
    assert outcome_from_cause(cause) == expected
