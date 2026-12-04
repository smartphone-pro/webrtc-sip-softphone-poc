"""Asterisk ARI（REST + WebSocket イベント）で発信する Originator 実装。

発信先は Local/<番号>@sim-customers（実キャリアの代わりに、ダイヤルプランで応答・話中・応答なし・混雑を模擬）。
応答したら音声を再生し（AI 自動発信の音声案内を想定）、再生が終わるか max_talk 秒で切断する。
"""
import asyncio
import json
import logging
import time
import uuid

import httpx
import websockets

from .models import CallResult, Outcome, outcome_from_cause

log = logging.getLogger("dialer.ari")


class AriOriginator:
    def __init__(
        self,
        base_url: str = "http://localhost:8088",
        user: str = "dialer",
        password: str = "dialer-secret",
        app: str | None = None,
        context: str = "sim-customers",
        media: str = "sound:demo-congrats",
        max_talk: float = 8.0,
    ):
        self.base_url = base_url.rstrip("/")
        self.auth = (user, password)
        # ARI は同じアプリ名で WebSocket を張り直すと、後から来た接続にイベントを渡し、
        # 先の接続には何も届かなくなる（実測: 別プロセスのテストが同名で接続し、発信がすべて
        # 「イベント待ちタイムアウト」になった）。そのためプロセスごとに一意なアプリ名を使う。
        self.app = app or f"dialer-{uuid.uuid4().hex[:8]}"
        self.context = context
        self.media = media
        self.max_talk = max_talk
        self.http = httpx.AsyncClient(base_url=self.base_url + "/ari", auth=self.auth, timeout=10)
        self.waiters: dict[str, asyncio.Queue] = {}
        self.connected = asyncio.Event()
        self._ws_task: asyncio.Task | None = None

    # ---- イベント受信（1本の WebSocket をチャネル ID ごとに振り分ける） ----
    async def start(self):
        self._ws_task = asyncio.create_task(self._ws_loop())
        await asyncio.wait_for(self.connected.wait(), timeout=10)

    async def close(self):
        if self._ws_task:
            self._ws_task.cancel()
        await self.http.aclose()

    async def _ws_loop(self):
        ws_url = self.base_url.replace("http", "ws", 1) + f"/ari/events?app={self.app}&api_key={self.auth[0]}:{self.auth[1]}"
        while True:
            try:
                async with websockets.connect(ws_url) as ws:
                    self.connected.set()
                    log.info("ARI events connected")
                    async for raw in ws:
                        ev = json.loads(raw)
                        ch = (ev.get("channel") or {}).get("id")
                        if ev.get("type") == "PlaybackFinished":
                            ch = ev.get("playback", {}).get("target_uri", "").removeprefix("channel:")
                        if ch and ch in self.waiters:
                            self.waiters[ch].put_nowait(ev)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                self.connected.clear()
                log.warning("ARI events disconnected: %s (retry in 2s)", e)
                await asyncio.sleep(2)

    # ---- 発信 ----
    async def dial(self, number: str, ring_timeout: int) -> CallResult:
        channel_id = f"dialer-{uuid.uuid4().hex[:12]}"
        q: asyncio.Queue = asyncio.Queue()
        self.waiters[channel_id] = q
        started = time.monotonic()
        try:
            r = await self.http.post(
                "/channels",
                params={
                    "endpoint": f"Local/{number}@{self.context}",
                    "app": self.app,
                    "channelId": channel_id,
                    "timeout": ring_timeout,
                    "callerId": "PoC Dialer <0300000000>",
                },
            )
            if r.status_code >= 300:
                return CallResult(Outcome.FAILED, cause_text=f"ARI {r.status_code}: {r.text[:100]}", channel_id=channel_id)

            answered_at: float | None = None
            deadline = started + ring_timeout + self.max_talk + 15
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    await self._hangup(channel_id)
                    return CallResult(Outcome.FAILED, cause_text="timeout waiting events", channel_id=channel_id)
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=min(remaining, 1.0))
                except asyncio.TimeoutError:
                    # 応答後、最大通話時間を超えたら切断
                    if answered_at and time.monotonic() - answered_at > self.max_talk:
                        await self._hangup(channel_id)
                    continue
                t = ev.get("type")
                if t == "StasisStart" and answered_at is None:
                    answered_at = time.monotonic()
                    await self.http.post(f"/channels/{channel_id}/play", params={"media": self.media})
                elif t == "PlaybackFinished":
                    await self._hangup(channel_id)
                elif t == "ChannelDestroyed":
                    cause = ev.get("cause")
                    text = ev.get("cause_txt", "")
                    if answered_at is not None:
                        return CallResult(Outcome.ANSWERED, cause, text, round(time.monotonic() - answered_at, 1), channel_id)
                    outcome = outcome_from_cause(cause)
                    # 呼び出し時間切れ（originate の timeout）は cause が 0/16 で返ることがあるため経過時間で判定
                    if outcome == Outcome.FAILED and time.monotonic() - started >= ring_timeout - 0.5:
                        outcome = Outcome.NO_ANSWER
                    return CallResult(outcome, cause, text, 0.0, channel_id)
        finally:
            self.waiters.pop(channel_id, None)

    async def _hangup(self, channel_id: str):
        try:
            await self.http.delete(f"/channels/{channel_id}")
        except httpx.HTTPError:
            pass

    async def ping(self) -> bool:
        try:
            r = await self.http.get("/asterisk/info")
            return r.status_code == 200
        except httpx.HTTPError:
            return False
