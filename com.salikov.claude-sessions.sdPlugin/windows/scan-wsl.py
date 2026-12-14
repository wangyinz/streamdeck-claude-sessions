"""Report desktop tasks with a held Codex writer lock in this running distro."""

import errno
import fcntl
import json
import os
import re
import signal
import sqlite3
import stat
import sys
from contextlib import closing
from pathlib import Path

UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
STATE = re.compile(r"state_(\d+)\.sqlite")
TAIL_BYTES = 256 * 1024


def held(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return False
            try:
                fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except OSError as exc:
                return exc.errno in (errno.EAGAIN, errno.EACCES)
        finally:
            os.close(fd)
    except OSError:
        pass
    return False


def markers(home, rollout):
    if not rollout:
        return []
    path = Path(rollout).resolve()
    if path.suffix != ".jsonl" or not path.is_relative_to(home / "sessions") or not path.is_file():
        return []
    with path.open("rb") as file:
        start = max(0, file.seek(0, os.SEEK_END) - TAIL_BYTES)
        file.seek(start)
        data = file.read(TAIL_BYTES)
    records = []
    # Ignore the incomplete final line and the partial line at the start of a tail.
    for line in data.split(b"\n")[bool(start):-1]:
        try:
            record = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(record, dict):
            continue
        kind = record.get("type")
        payload = record.get("payload")
        if kind not in ("event_msg", "response_item") or not isinstance(payload, dict):
            continue
        # Return only lifecycle fields. Never send chat messages or tool data to Windows.
        fields = {key: payload[key] for key in ("type", "role", "phase")
                  if isinstance(payload.get(key), str) and len(payload[key]) <= 64}
        records.append({"type": kind, "payload": fields})
    return records[-128:]


def scan(home):
    lock_dir = home / "thread-writer-locks"
    if not lock_dir.is_dir():
        return []
    # Most recent writers first. Old unlocked files remain after Codex closes.
    candidates = []
    for path in lock_dir.glob("*.lock"):
        if UUID.fullmatch(path.stem):
            try:
                candidates.append((path.stat().st_mtime_ns, path))
            except OSError:
                continue
    candidates.sort(reverse=True)
    active = {path.stem: path for _, path in candidates[:256] if held(path)}
    if not active:
        return []

    databases = [(int(match[1]), path) for path in home.iterdir() if (match := STATE.fullmatch(path.name))]
    if not databases:
        return []
    database = max(databases)[1]
    ids = list(active)[:32]
    params = ",".join("?" for _ in ids)
    uri = database.as_uri() + "?mode=ro"
    # A closed WAL database may lack the sidecars required to open it in read-only mode.
    if not Path(str(database) + "-wal").exists():
        uri += "&immutable=1"
    with closing(sqlite3.connect(uri, uri=True, timeout=0.2)) as db:
        db.row_factory = sqlite3.Row
        columns = {row["name"] for row in db.execute("PRAGMA table_info(threads)")}
        if "originator" not in columns:
            return []
        title = "COALESCE(NULLIF(name,''),title)" if "name" in columns else "title"
        recency = ("recency_at_ms" if "recency_at_ms" in columns else
                   "recency_at*1000" if "recency_at" in columns else "NULL")
        rows = db.execute(f"""
            SELECT id,cwd,{title} AS title,rollout_path,{recency} AS recency
            FROM threads
            WHERE id IN ({params}) AND archived=0 AND originator='Codex Desktop'
              AND source NOT LIKE '%subagent%'
        """, ids).fetchall()
        receipts = {}
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='thread_read_receipts'").fetchone():
            receipts = dict(db.execute(f"""
                SELECT thread_id,first_unread_turn FROM thread_read_receipts
                WHERE thread_id IN ({params})
            """, ids))

    result = []
    for row in rows:
        if not held(active[row["id"]]):
            continue
        try:
            lifecycle = markers(home, row["rollout_path"])
        except (OSError, ValueError, RuntimeError):
            lifecycle = []
        item = {"id": row["id"], "cwd": row["cwd"], "title": (row["title"] or "")[:1024],
                "activityMs": row["recency"], "records": lifecycle}
        if row["id"] in receipts:
            item["unread"] = bool(receipts[row["id"]])
        result.append(item)
    return result


if __name__ == "__main__":
    signal.alarm(3)
    try:
        home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").resolve()
        print(json.dumps(scan(home)))
    except (OSError, sqlite3.Error):
        sys.exit(1)
