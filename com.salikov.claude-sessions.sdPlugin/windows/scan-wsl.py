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
SQL_BATCH_SIZE = 256
MAX_TASKS = 32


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


# Only classify tool envelopes here. Pairing, timeouts and priority are shared in src/mcp.ts.
MCP_CALL = re.compile(r"""\btools\s*(?:\.\s*mcp__[\w.-]+|\[\s*["']mcp__[\w.-]+["']\s*\])\s*\(""")
WRAPPER = re.compile(r"\beval\s*\(\s*load\s*\(")
APP_STATE = re.compile(r"\bawait\s+sky\.get_app_state\s*\(\s*\{")


def is_mcp(payload):
    if any(str(payload.get(k, "")).startswith("mcp__") for k in ("name", "namespace")):
        return True
    code = payload.get("input")
    return (payload.get("name") == "exec" and isinstance(code, str)
            and (MCP_CALL.search(code) or (WRAPPER.search(code) and APP_STATE.search(code))))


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
    aliases = {}

    def alias(value):
        return aliases.setdefault(value, str(len(aliases)))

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
        # Never forward input, server/tool names, raw identifiers or output across the WSL boundary.
        fields = {key: payload[key] for key in ("type", "role", "phase")
                  if isinstance(payload.get(key), str) and len(payload[key]) <= 64}
        name = fields.get("type", "")
        if kind == "response_item" and name in ("function_call", "custom_tool_call") and is_mcp(payload):
            fields["mcp"] = True
        if name in ("item_started", "item_completed"):
            item = payload.get("item")
            if not isinstance(item, dict) or item.get("type") not in ("mcp_tool_call", "mcpToolCall", "McpToolCall"):
                continue
            if isinstance(item.get("id"), str):
                fields["item"] = {"type": "mcp_tool_call", "id": alias(item["id"])}
        if isinstance(payload.get("call_id"), str) and payload["call_id"]:
            fields["call_id"] = alias(payload["call_id"])
        if name.startswith("elicitation_") and isinstance(payload.get("id"), (str, int)):
            fields["id"] = alias(payload["id"])
            if isinstance(payload.get("server_name"), str):
                fields["server_name"] = alias(payload["server_name"])
        marker = {"type": kind, "payload": fields}
        timestamp = record.get("timestamp")
        if isinstance(timestamp, str) and re.fullmatch(r"\d{4}-\d\d-\d\dT[\d:.+-]{8,24}Z?", timestamp):
            marker["timestamp"] = timestamp
        records.append(marker)
    return records[-128:]


def scan(home):
    lock_dir = home / "thread-writer-locks"
    if not lock_dir.is_dir():
        return []
    # Old lock files remain after Codex closes. Filter by desktop metadata before testing
    # locks, so any number of newer subagent files cannot displace an active desktop task.
    candidates = {path.stem: path for path in lock_dir.glob("*.lock") if UUID.fullmatch(path.stem)}
    if not candidates:
        return []

    databases = [(int(match[1]), path) for path in home.iterdir() if (match := STATE.fullmatch(path.name))]
    if not databases:
        return []
    database = max(databases)[1]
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
        ids = list(candidates)
        rows = []
        for offset in range(0, len(ids), SQL_BATCH_SIZE):
            batch = ids[offset:offset + SQL_BATCH_SIZE]
            params = ",".join("?" for _ in batch)
            rows.extend(db.execute(f"""
                SELECT id,cwd,{title} AS title,rollout_path,{recency} AS recency
                FROM threads
                WHERE id IN ({params}) AND archived=0 AND originator='Codex Desktop'
                  AND source NOT LIKE '%subagent%'
            """, batch))

        rows.sort(key=lambda row: (row["recency"] or 0, row["id"]), reverse=True)
        active = []
        for row in rows:
            if held(candidates[row["id"]]):
                active.append(row)
                if len(active) == MAX_TASKS:
                    break
        if not active:
            return []

        ids = [row["id"] for row in active]
        params = ",".join("?" for _ in ids)

        receipts = {}
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='thread_read_receipts'").fetchone():
            receipts = dict(db.execute(f"""
                SELECT thread_id,first_unread_turn FROM thread_read_receipts
                WHERE thread_id IN ({params})
            """, ids))

    result = []
    for row in active:
        if not held(candidates[row["id"]]):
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
