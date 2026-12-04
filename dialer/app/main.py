"""発信ジョブ API（FastAPI）。

POST /api/campaigns            発信ジョブを作成して開始
GET  /api/campaigns            ジョブ一覧（件数の集計つき）
GET  /api/campaigns/{id}       ジョブの詳細（番号ごとの試行履歴）
POST /api/campaigns/{id}/stop  停止（発信中の通話は終わるまで待つ）
GET  /api/campaigns/{id}/results.csv  結果の CSV
GET  /api/health               ARI 接続状態
"""
import csv
import io
import logging
import os
import re
from contextlib import asynccontextmanager
from datetime import datetime

from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, field_validator

from .ari import AriOriginator
from .db import Database
from .engine import CampaignRunner, Originator

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")


class CampaignIn(BaseModel):
    name: str = Field(default="campaign", max_length=100)
    numbers: list[str] = Field(min_length=1, max_length=10000)
    concurrency: int = Field(default=3, ge=1, le=100)
    max_attempts: int = Field(default=2, ge=1, le=5)
    retry_delay_sec: float = Field(default=5, ge=0, le=3600)
    ring_timeout_sec: int = Field(default=15, ge=3, le=120)
    cps: float = Field(default=5, gt=0, le=100)

    @field_validator("numbers")
    @classmethod
    def normalize(cls, v: list[str]) -> list[str]:
        out = []
        for n in v:
            n = re.sub(r"[\s\-()]", "", n)
            if not re.fullmatch(r"\+?\d{2,20}", n):
                raise ValueError(f"番号の形式が不正です: {n}")
            out.append(n)
        return out


def create_app(db: Database | None = None, originator: Originator | None = None) -> FastAPI:
    state: dict = {"runners": {}}

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        state["db"] = db or Database(os.environ.get("DIALER_DB", "dialer.sqlite3"))
        if originator is None:
            ari = AriOriginator(
                base_url=os.environ.get("ARI_URL", "http://localhost:8088"),
                user=os.environ.get("ARI_USER", "dialer"),
                password=os.environ.get("ARI_PASSWORD", "dialer-secret"),
            )
            await ari.start()
            state["originator"] = ari
        else:
            state["originator"] = originator
        yield
        for r in state["runners"].values():
            r.stop()
        if isinstance(state["originator"], AriOriginator):
            await state["originator"].close()

    app = FastAPI(title="PoC Dialer", lifespan=lifespan)

    def get_summary(cid: int) -> dict:
        s = state["db"].campaign_summary(cid)
        if not s:
            raise HTTPException(404, "campaign not found")
        r = state["runners"].get(cid)
        s["active"] = r.active if r else 0
        return s

    @app.get("/api/health")
    async def health():
        o = state["originator"]
        ari_ok = await o.ping() if isinstance(o, AriOriginator) else True
        return {"ari": ari_ok}

    @app.post("/api/campaigns", status_code=201)
    async def create_campaign(body: CampaignIn):
        cid = state["db"].create_campaign(
            body.name, body.numbers, body.concurrency, body.max_attempts, body.retry_delay_sec, body.ring_timeout_sec
        )
        runner = CampaignRunner(state["db"], state["originator"], cid, cps=body.cps)
        state["runners"][cid] = runner
        runner.start()
        return get_summary(cid)

    @app.get("/api/campaigns")
    async def list_campaigns():
        ids = [r["id"] for r in state["db"].query("SELECT id FROM campaigns ORDER BY id DESC LIMIT 50")]
        return [get_summary(i) for i in ids]

    @app.get("/api/campaigns/{cid}")
    async def campaign_detail(cid: int):
        s = get_summary(cid)
        s["contacts"] = state["db"].contacts_with_attempts(cid)
        return s

    @app.post("/api/campaigns/{cid}/stop")
    async def stop_campaign(cid: int):
        r = state["runners"].get(cid)
        if not r:
            raise HTTPException(404, "campaign not running")
        r.stop()
        return get_summary(cid)

    @app.get("/api/campaigns/{cid}/results.csv")
    async def results_csv(cid: int):
        get_summary(cid)
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["number", "final_outcome", "attempts", "attempt_no", "started_at", "ended_at", "outcome", "cause", "cause_text", "talk_seconds"])
        fmt = lambda t: datetime.fromtimestamp(t).isoformat(timespec="seconds") if t else ""
        for c in state["db"].contacts_with_attempts(cid):
            for a in c["history"] or [{}]:
                w.writerow([
                    c["number"], c["final_outcome"] or c["status"], c["attempts"], a.get("attempt_no", ""),
                    fmt(a.get("started_at")), fmt(a.get("ended_at")), a.get("outcome", ""), a.get("cause", ""),
                    a.get("cause_text", ""), a.get("talk_seconds", ""),
                ])
        return StreamingResponse(
            iter(["﻿" + buf.getvalue()]),  # Excel で文字化けしないよう BOM を付ける
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f"attachment; filename=campaign-{cid}.csv"},
        )

    return app


app = create_app()
