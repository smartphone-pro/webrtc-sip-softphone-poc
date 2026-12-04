"""API の結合テスト（偽の Originator で、ジョブ作成 → 完了 → 一覧・詳細・CSV を確認）。"""
import time

from fastapi.testclient import TestClient

from app.db import Database
from app.main import create_app
from tests.test_engine import FakeOriginator
from app.models import Outcome


def test_campaign_lifecycle_and_csv():
    fake = FakeOriginator({"0901000005": [Outcome.BUSY]}, delay=0.01)
    app = create_app(db=Database(), originator=fake)
    with TestClient(app) as client:
        r = client.post("/api/campaigns", json={
            "name": "unit", "numbers": ["090-1000-0001", "0901000005"], "concurrency": 2,
            "max_attempts": 2, "retry_delay_sec": 0, "ring_timeout_sec": 5, "cps": 100,
        })
        assert r.status_code == 201
        cid = r.json()["id"]
        for _ in range(100):
            if client.get(f"/api/campaigns/{cid}").json()["status"] == "completed":
                break
            time.sleep(0.02)
        d = client.get(f"/api/campaigns/{cid}").json()
        assert d["status"] == "completed"
        assert d["counts"] == {"answered": 1, "busy": 1}
        assert d["attempts_total"] == 3  # 話中の番号は2回発信
        assert client.get("/api/campaigns").json()[0]["id"] == cid
        csv_text = client.get(f"/api/campaigns/{cid}/results.csv").text
        assert "09010000001,answered,1,1" in csv_text  # ハイフンは除去して保存
        assert csv_text.count("0901000005,busy") == 2


def test_invalid_number_is_rejected():
    app = create_app(db=Database(), originator=FakeOriginator({}))
    with TestClient(app) as client:
        r = client.post("/api/campaigns", json={"numbers": ["abc"]})
        assert r.status_code == 422
