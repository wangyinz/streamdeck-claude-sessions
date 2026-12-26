import fcntl
import json
from contextlib import ExitStack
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
    subagents = [f"20000000-1111-2222-3333-{i:012d}" for i in range(260)]

    with sqlite3.connect(home / "state_5.sqlite") as db:
        db.execute("CREATE TABLE threads (id,cwd,title,name,rollout_path,originator,source,archived,recency_at_ms)")
        db.execute("CREATE TABLE thread_read_receipts (thread_id,first_unread_turn)")
        for i, id in enumerate(ids):
            db.execute("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?)",
                       (id, "/tmp/project", "prompt", "Task", str(rollout), "CLI" if i == 2 else "Codex Desktop",
                        '{"subagent":{}}' if i == 3 else "vscode", int(i == 4), 15))
            (locks / f"{id}.lock").touch()
        db.execute("INSERT INTO thread_read_receipts VALUES (?,NULL)", (ids[0],))
        db.executemany("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?)",
                       [(id, "/tmp/project", "worker", None, str(rollout), "Codex Desktop",
                         '{"subagent":{}}', 0, 20) for id in subagents])

    # Ensure the valid desktop writer predates more locks than the old probe limit.
    os.utime(locks / f"{ids[0]}.lock", (1, 1))
    with ExitStack() as writers:
        for id in [ids[0], *ids[2:], *subagents]:
            path = locks / f"{id}.lock"
            if id in subagents:
                path.touch()
            writer = writers.enter_context(path.open("rb"))
            fcntl.flock(writer, fcntl.LOCK_EX)
        result = subprocess.run(
            [sys.executable, "-I", sys.argv[1], *sys.argv[2:]], env={**os.environ, "CODEX_HOME": temporary},
            check=True, capture_output=True, text=True, timeout=4,
        )
        tasks = json.loads(result.stdout)
        assert tasks == [{"id": ids[0], "cwd": "/tmp/project", "title": "Task",
                          "activityMs": 15, "unread": False,
                          "records": [{"type": "event_msg", "payload": {"type": "turn_started"}}]}]

        # Cross the same process boundary as wsl.exe; only timestamps, aliases and lifecycle
        # markers are needed for the shared TypeScript matcher.
        def probe():
            snapshot = subprocess.run(
                [sys.executable, "-I", sys.argv[1], *sys.argv[2:]], env={**os.environ, "CODEX_HOME": temporary},
                check=True, capture_output=True, text=True, timeout=4,
            )
            assert "private" not in snapshot.stdout
            return json.loads(snapshot.stdout)[0]

        def append(kind, **payload):
            with rollout.open("a") as file:
                file.write(json.dumps({"type": kind, "timestamp": "2026-01-01T00:00:00.000Z", "payload": payload}) + "\n")

        rollout.write_text("")
        append("event_msg", type="turn_started")
        append("response_item", type="custom_tool_call", name="exec", call_id="private-call",
               input='await tools.mcp__private__save({text: "private"})')
        append("response_item", type="function_call", name="mcp__private__search", call_id="private-other")
        append("response_item", type="function_call_output", call_id="private-other", output="private")
        before = probe()
        calls = before["records"]
        assert calls[1]["payload"]["mcp"] and calls[2]["payload"]["mcp"]
        assert calls[1]["payload"]["call_id"] != calls[2]["payload"]["call_id"] == calls[3]["payload"]["call_id"]
        append("event_msg", type="elicitation_request", id=0, server_name="private", call_id="private-call", request="private")
        prompt = probe()
        append("response_item", type="custom_tool_call_output", call_id="private-call", output="private")
        resumed = probe()
        assert resumed["records"][-1]["payload"]["call_id"] == calls[1]["payload"]["call_id"]
        append("response_item", type="function_call", name="request_user_input_async",
               call_id="private-q", arguments=json.dumps({"questions": [{"title": "private"}]}))
        append("response_item", type="function_call_output", call_id="private-q", output='{"accepted":true}')
        delivered = probe()
        key = json.dumps(["request_user_input_async", "private-q", 0])
        text = ("<send_user_message_question_reply>\n" + json.dumps([{"questionItemId": key, "answer": "private"}])
                + "\n</send_user_message_question_reply>\n")
        append("response_item", type="message", role="user", content=[{"type": "input_text", "text": text}])
        answered = probe()

        # The current question can be older than both the byte and record limits.
        rollout.write_text("")
        append("event_msg", type="turn_started")
        with sqlite3.connect(home / "thread_history_1.sqlite") as db:
            db.execute("CREATE TABLE thread_turns(thread_id,turn_id,status,rollout_ordinal)")
            db.execute("CREATE TABLE thread_items(thread_id,turn_id,item_type,rollout_ordinal,item_json)")
            db.execute("INSERT INTO thread_turns VALUES (?,'active','inProgress',1)", (ids[0],))
            db.execute("INSERT INTO thread_items VALUES (?,'active','agentMessage',2,?)",
                       (ids[0], json.dumps({"id": "private-q", "questions": [{"title": "private"}]})))
            db.commit()
            long_wait = probe()
            db.execute("INSERT INTO thread_items VALUES (?,'active','userMessage',4000,?)",
                       (ids[0], json.dumps({"content": [{"type": "text", "text": text}]})))
            db.commit()
            long_answered = probe()
            db.execute("ALTER TABLE thread_items ADD COLUMN created_at_ms INTEGER")
            db.execute("INSERT INTO thread_items VALUES (?,'active','agentMessage',4001,?,1767222000000)",
                       (ids[0], json.dumps({"id": "private-older", "questions": [{"title": "private"}]})))
            db.execute("INSERT INTO thread_items VALUES (?,'active','commandExecution',4002,'{}',1767225600000)", (ids[0],))
            db.commit()
            background = probe()
            db.execute("INSERT INTO thread_items VALUES (?,'active','contextCompaction',4003,'{}',1767225601000)", (ids[0],))
            db.commit()
            compacted = probe()

            # A task migrated from Windows can retain a rollout outside CODEX_HOME/sessions.
            # Confirm the more recent segmented history wins without opening that rollout.
            segment = "30000000-1111-2222-3333-444444444444"
            outside = home / f"rollout-2026-01-01T00-00-00-{ids[0]}_{segment}.jsonl"
            outside.write_text('{"type":"event_msg","payload":{"type":"task_complete","text":"private"}}\n')
            with sqlite3.connect(home / "state_5.sqlite") as state:
                state.execute("UPDATE threads SET rollout_path=? WHERE id=?", (str(outside), ids[0]))
            db.execute("DROP TABLE thread_items")
            db.execute("UPDATE thread_turns SET status='completed'")
            db.execute("INSERT INTO thread_turns VALUES (?,'new','inProgress',5000)", (segment,))
            db.commit()
            missing_rollout = probe()
            assert missing_rollout["records"] == []
            assert missing_rollout["turnStatus"] == "inProgress"
            db.execute("UPDATE thread_turns SET status='completed' WHERE thread_id=?", (segment,))
            db.commit()
            read_turn = probe()
            assert read_turn["turnStatus"] == "completed"
        print(json.dumps([before, prompt, resumed, delivered, answered, long_wait, long_answered, background,
                          compacted, missing_rollout, read_turn]))
