"""発信結果の種類と、1回の発信の結果を表すデータ。"""
from dataclasses import dataclass
from enum import Enum


class Outcome(str, Enum):
    ANSWERED = "answered"  # 応答あり
    BUSY = "busy"  # 話中
    NO_ANSWER = "no_answer"  # 応答なし（呼び出し時間切れ）
    CONGESTION = "congestion"  # 回線混雑・発信先エラー
    FAILED = "failed"  # 発信自体の失敗（ARI エラー等）


# 再発信の対象にする結果（応答あり・発信失敗以外）
RETRYABLE = {Outcome.BUSY, Outcome.NO_ANSWER, Outcome.CONGESTION}


@dataclass
class CallResult:
    outcome: Outcome
    cause: int | None = None  # Q.850 切断理由コード
    cause_text: str = ""
    talk_seconds: float = 0.0
    channel_id: str = ""


def outcome_from_cause(cause: int | None) -> Outcome:
    """Asterisk の切断理由コード（Q.850）から発信結果を判定する。"""
    if cause == 17:  # User busy
        return Outcome.BUSY
    if cause in (18, 19, 21):  # No user responding / No answer / Call rejected
        return Outcome.NO_ANSWER
    if cause in (34, 38, 41, 42, 44):  # Circuit congestion 等
        return Outcome.CONGESTION
    return Outcome.FAILED
