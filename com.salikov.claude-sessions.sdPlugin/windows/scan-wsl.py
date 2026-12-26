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
HISTORY = re.compile(r"thread_history_(\d+)\.sqlite")
TAIL_BYTES = 256 * 1024
SQL_BATCH_SIZE = 256
MAX_TASKS = 32
TURN_STATUSES = {
    "inProgress", "in_progress", "completed", "interrupted", "failed", "aborted",
    "waitingForInput", "waiting_for_input", "waitingForApproval", "waiting_for_approval",
    "waitingOnApproval", "waitingOnUserInput",
}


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


def decoded(text):
    if isinstance(text, str):
        try:
            return json.loads(text)
        except (ValueError, RecursionError):
            pass
    return None


def question_fields(payload, fields, alias, pending):
    kind = payload.get("type")
    name = payload.get("name")
    call = fields.get("call_id")
    if kind == "function_call" and call and name in ("request_user_input", "request_user_input_async"):
        fields["inputMode"] = "async" if name == "request_user_input_async" else "sync"
        if name == "request_user_input_async":
            args = decoded(payload.get("arguments"))
            questions = args.get("questions") if isinstance(args, dict) else None
            if isinstance(questions, list):
                fields["questionCount"] = len(questions)
                pending.add(call)
    elif kind == "function_call_output" and call in pending:
        ack = decoded(payload.get("output"))
        if isinstance(ack, dict) and ack.get("accepted") is False:
            fields["rejected"] = True
    elif pending and kind == "message" and payload.get("role") == "user":
        content = payload.get("content")
        for chunk in content if isinstance(content, list) else []:
            if not isinstance(chunk, dict) or chunk.get("type") != "input_text":
                continue
            text = chunk.get("text")
            if not isinstance(text, str):
                continue
            match = re.fullmatch(r"<send_user_message_question_reply>(.+)</send_user_message_question_reply>", text.strip(), re.S)
            replies = decoded(match[1]) if match else None
            for reply in replies if isinstance(replies, list) else []:
                key = decoded(reply.get("questionItemId")) if isinstance(reply, dict) else None
                if (isinstance(key, list) and len(key) == 3 and key[0] == "request_user_input_async"
                        and isinstance(key[1], str) and isinstance(key[2], int)):
                    fields.setdefault("replies", []).append([alias(key[1]), key[2]])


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
    pending = set()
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
        if kind == "compacted":
            records.append({"type": "compacted"})
            continue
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
            if isinstance(item, dict) and item.get("type") == "ContextCompaction":
                records.append({"type": "compacted"})
                continue
            if not isinstance(item, dict) or item.get("type") not in ("mcp_tool_call", "mcpToolCall", "McpToolCall"):
                continue
            if isinstance(item.get("id"), str):
                fields["item"] = {"type": "mcp_tool_call", "id": alias(item["id"])}
        if isinstance(payload.get("call_id"), str) and payload["call_id"]:
            fields["call_id"] = alias(payload["call_id"])
        if kind == "response_item":
            question_fields(payload, fields, alias, pending)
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


def read_db(database):
    uri = database.as_uri() + "?mode=ro"
    # A closed WAL database may lack the sidecars required to open it in read-only mode.
    if not Path(str(database) + "-wal").exists():
        uri += "&immutable=1"
    return sqlite3.connect(uri, uri=True, timeout=0.2)


def turn_history(home, active, question_query, turn_query):
    databases = [(int(match[1]), path) for path in home.iterdir() if (match := HISTORY.fullmatch(path.name))]
    if not databases or not (question_query or turn_query):
        return {}, {}
    targets = []
    for row in active:
        task = row["id"]
        targets.append((task, task))
        # Long conversations may store the live turn under a segment UUID.
        filename = Path(row["rollout_path"] or "").name
        prefix, _, segment = filename.removesuffix(".jsonl").rpartition("_")
        if prefix.endswith("-" + task) and UUID.fullmatch(segment):
            targets.append((task, segment))
    params = {"targets": json.dumps(targets)}
    turns, pending = {}, {}
    try:
        with closing(read_db(max(databases)[1])) as db:
            if turn_query:
                try:
                    turns = {task: status for task, status in db.execute(turn_query, params)
                             if status in TURN_STATUSES}
                except sqlite3.Error:
                    pass  # An older history schema may only support rollout markers.
            if question_query:
                columns = {row[1] for row in db.execute("PRAGMA table_info(thread_items)")}
                if "created_at_ms" not in columns:
                    question_query = question_query.replace("i.created_at_ms", "NULL")
                pending = {task: {"asked_ms": asked, "progressed": progressed, "compacted": compacted}
                           for task, asked, progressed, compacted in db.execute(question_query, params)}
    except (OSError, sqlite3.Error):
        pass  # Keep any turn status even when question history is unavailable.
    return turns, pending


def scan(home, question_query="", turn_query=""):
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
    with closing(read_db(max(databases)[1])) as db:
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

    turns, pending = turn_history(home, active, question_query, turn_query)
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
        if row["id"] in turns:
            item["turnStatus"] = turns[row["id"]]
        if row["id"] in pending:
            item["pendingQuestion"] = pending[row["id"]]
        if row["id"] in receipts:
            item["unread"] = bool(receipts[row["id"]])
        result.append(item)
    return result


if __name__ == "__main__":
    signal.alarm(3)
    try:
        home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").resolve()
        print(json.dumps(scan(home, *sys.argv[1:3])))
    except (OSError, sqlite3.Error):
        sys.exit(1)
