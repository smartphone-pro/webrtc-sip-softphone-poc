"""起動中の Asterisk に ARI で実際に発信する結合テスト。

docker compose up で Asterisk が動いているときだけ実行する（なければ skip）。
模擬顧客番号の末尾: 0-4 応答 / 5-6 話中 / 7-8 応答なし / 9 回線混雑
"""
import asyncio
import os

import httpx
import pytest

from app.ari import AriOriginator
from app.db import Database
from app.engine import CampaignRunner

ARI_URL = os.environ.get("ARI_URL", "http://localhost:8088")


def ari_available() -> bool:
    try:
        return httpx.get(f"{ARI_URL}/ari/asterisk/info", auth=("dialer", "dialer-secret"), timeout=2).status_code == 200
    except httpx.HTTPError:
        return False


pytestmark = [pytest.mark.integration, pytest.mark.skipif(not ari_available(), reason="Asterisk(ARI) が起動していない")]


async def test_real_calls_through_asterisk():
    ari = AriOriginator(base_url=ARI_URL, max_talk=3)
    await ari.start()
    try:
        db = Database()
        numbers = ["0901000000", "0901000001", "0901000005", "0901000007", "0901000009"]
        cid = db.create_campaign("it", numbers, concurrency=3, max_attempts=2, retry_delay_sec=1, ring_timeout_sec=4)
        runner = CampaignRunner(db, ari, cid, cps=10)
        await asyncio.wait_for(runner.run(), timeout=90)
        by = {c["number"]: c for c in db.contacts_with_attempts(cid)}
        assert by["0901000000"]["final_outcome"] == "answered"
        assert by["0901000001"]["final_outcome"] == "answered"
        assert by["0901000005"]["final_outcome"] == "busy" and by["0901000005"]["attempts"] == 2
        assert by["0901000007"]["final_outcome"] == "no_answer" and by["0901000007"]["attempts"] == 2
        assert by["0901000009"]["final_outcome"] == "congestion"
        assert runner.peak <= 3
        assert by["0901000000"]["history"][0]["talk_seconds"] > 0
    finally:
        await ari.close()
