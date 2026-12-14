import fcntl
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile


with tempfile.TemporaryDirectory() as temporary:
    home = Path(temporary)
    locks = home / "thread-writer-locks"
    locks.mkdir()
    sessions = home / "sessions"
    sessions.mkdir()
    rollout = sessions / "rollout.jsonl"
    rollout.write_text('{"type":"event_msg","payload":{"type":"turn_started","command":"private"}}\n'
                       '{"type":"event_msg","payload":{"type":"turn_complete"}}')
    ids = [f"10000000-1111-2222-3333-{i:012d}" for i in range(5)]

    with sqlite3.connect(home / "state_5.sqlite") as db:
        db.execute("CREATE TABLE threads (id,cwd,title,name,rollout_path,originator,source,archived,recency_at_ms)")
        db.execute("CREATE TABLE thread_read_receipts (thread_id,first_unread_turn)")
        for i, id in enumerate(ids):
            db.execute("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?)",
                       (id, "/tmp/project", "prompt", "Task", str(rollout), "CLI" if i == 2 else "Codex Desktop",
                        '{"subagent":{}}' if i == 3 else "vscode", int(i == 4), 15))
            (locks / f"{id}.lock").touch()
        db.execute("INSERT INTO thread_read_receipts VALUES (?,NULL)", (ids[0],))

    writers = [(locks / f"{id}.lock").open("rb") for i, id in enumerate(ids) if i != 1]
    try:
        for writer in writers:
            fcntl.flock(writer, fcntl.LOCK_EX)
        result = subprocess.run(
            [sys.executable, "-I", sys.argv[1]], env={**os.environ, "CODEX_HOME": temporary},
            check=True, capture_output=True, text=True, timeout=4,
        )
        tasks = json.loads(result.stdout)
        assert tasks == [{"id": ids[0], "cwd": "/tmp/project", "title": "Task",
                          "activityMs": 15, "unread": False,
                          "records": [{"type": "event_msg", "payload": {"type": "turn_started"}}]}]
    finally:
        for writer in writers:
            writer.close()
