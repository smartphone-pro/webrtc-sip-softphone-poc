"""SQLite への保存。キャンペーン（発信ジョブ）・発信先・発信試行の3テーブル。"""
import sqlite3
import threading
import time
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  status TEXT NOT NULL,              -- running / stopping / stopped / completed
  concurrency INTEGER NOT NULL,      -- 同時発信数の上限
  max_attempts INTEGER NOT NULL,     -- 1番号あたりの最大試行回数（初回を含む）
  retry_delay_sec REAL NOT NULL,     -- 再発信までの待ち時間
  ring_timeout_sec INTEGER NOT NULL, -- 呼び出し時間の上限
  peak_concurrency INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL,
  finished_at REAL
);
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id),
  number TEXT NOT NULL,
  status TEXT NOT NULL,              -- pending / dialing / retry_wait / done
  final_outcome TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id INTEGER NOT NULL REFERENCES contacts(id),
  attempt_no INTEGER NOT NULL,
  started_at REAL NOT NULL,
  ended_at REAL,
  outcome TEXT,
  cause INTEGER,
  cause_text TEXT,
  talk_seconds REAL,
  channel_id TEXT
);
"""


class Database:
    def __init__(self, path: str | Path = ":memory:"):
        self.conn = sqlite3.connect(str(path), check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.lock = threading.Lock()
        with self.lock:
            self.conn.executescript(SCHEMA)

    def execute(self, sql: str, params: tuple = ()) -> sqlite3.Cursor:
        with self.lock:
            cur = self.conn.execute(sql, params)
            self.conn.commit()
            return cur

    def query(self, sql: str, params: tuple = ()) -> list[dict]:
        with self.lock:
            return [dict(r) for r in self.conn.execute(sql, params).fetchall()]

    # ---- キャンペーン ----
    def create_campaign(self, name, numbers, concurrency, max_attempts, retry_delay_sec, ring_timeout_sec) -> int:
        cur = self.execute(
            "INSERT INTO campaigns(name,status,concurrency,max_attempts,retry_delay_sec,ring_timeout_sec,created_at)"
            " VALUES(?,?,?,?,?,?,?)",
            (name, "running", concurrency, max_attempts, retry_delay_sec, ring_timeout_sec, time.time()),
        )
        cid = cur.lastrowid
        with self.lock:
            self.conn.executemany(
                "INSERT INTO contacts(campaign_id,number,status) VALUES(?,?,?)",
                [(cid, n, "pending") for n in numbers],
            )
            self.conn.commit()
        return cid

    def campaign_summary(self, cid: int) -> dict | None:
        rows = self.query("SELECT * FROM campaigns WHERE id=?", (cid,))
        if not rows:
            return None
        c = rows[0]
        counts = self.query(
            "SELECT COALESCE(final_outcome, status) AS k, COUNT(*) AS n FROM contacts WHERE campaign_id=? GROUP BY k",
            (cid,),
        )
        c["counts"] = {r["k"]: r["n"] for r in counts}
        c["total"] = sum(c["counts"].values())
        c["attempts_total"] = self.query(
            "SELECT COUNT(*) AS n FROM attempts a JOIN contacts t ON a.contact_id=t.id WHERE t.campaign_id=?", (cid,)
        )[0]["n"]
        return c

    def contacts_with_attempts(self, cid: int) -> list[dict]:
        contacts = self.query("SELECT * FROM contacts WHERE campaign_id=? ORDER BY id", (cid,))
        attempts = self.query(
            "SELECT a.* FROM attempts a JOIN contacts t ON a.contact_id=t.id WHERE t.campaign_id=? ORDER BY a.id",
            (cid,),
        )
        by_contact: dict[int, list] = {}
        for a in attempts:
            by_contact.setdefault(a["contact_id"], []).append(a)
        for c in contacts:
            c["history"] = by_contact.get(c["id"], [])
        return contacts
