import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { wsl, questions } from "./runtime.mjs";

const id = "10000000-1111-2222-3333-444444444444";

test("lists running distros from WSL's UTF-16LE output", () => {
	assert.deepEqual(wsl.runningDistros(Buffer.from("\uFEFFAlmaLinux-9\r\nUbuntu\r\nUbuntu\r\ndocker-desktop\r\nDocker-Desktop-Data\r\n--invalid\r\n", "utf16le")), ["AlmaLinux-9", "Ubuntu"]);
	assert.deepEqual(wsl.runningDistros(Buffer.from("Ubuntu 24.04\n")), ["Ubuntu 24.04"]);
});

test("maps WSL metadata to a focusable Codex desktop tile", () => {
	const task = { id, cwd: "/home/example/my-project", title: "Task" };
	const running = { type: "event_msg", payload: { type: "turn_started" } };
	const done = { type: "event_msg", payload: { type: "turn_complete" } };
	const [session] = wsl.wslSessions([{ ...task, records: [running] }]);
	assert.equal(session.id, `codex:desktop:${id}`);
	assert.equal(session.threadId, id);
	assert.equal(session.project, "my-project");
	assert.equal(session.status, "working");
	assert.equal(wsl.wslSessions([{ ...task, records: [running, done], unread: false }])[0].status, "idle");
	assert.equal(wsl.wslSessions([{ ...task, records: [running, done], unread: true }])[0].status, "done");
	assert.equal(wsl.wslSessions([{ ...task, id: "invalid" }]).length, 0);
});

test("uses turn history when the rollout has no status", () => {
	const task = { id, cwd: "/home/example/my-project", records: [] };
	const [active, read, unread, unknown] = wsl.wslSessions([
		{ ...task, turnStatus: "inProgress", unread: false },
		{ ...task, turnStatus: "completed", unread: false },
		{ ...task, turnStatus: "completed", unread: true },
		{ ...task, turnStatus: "unknown" },
	]);
	assert.deepEqual([active.status, read.status, unread.status, unknown.status], ["working", "idle", "done", "idle"]);

	const started = { type: "event_msg", payload: { type: "task_started" } };
	const completed = { type: "event_msg", payload: { type: "task_complete" } };
	assert.equal(wsl.wslSessions([{ ...task, turnStatus: "completed", records: [started] }])[0].status, "working");
	assert.equal(wsl.wslSessions([{ ...task, turnStatus: "inProgress", records: [completed] }])[0].status, "done");
});

test("the WSL probe emits live desktop tasks only", { skip: process.platform === "win32" }, () => {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const probe = fileURLToPath(new URL("../com.salikov.claude-sessions.sdPlugin/windows/scan-wsl.py", import.meta.url));
	const result = spawnSync(process.platform === "linux" ? "/usr/bin/python3" : "python3", ["-I", "tests/wsl-probe.py", probe, questions.PENDING_QUESTIONS, questions.LATEST_TURNS], { cwd: root, encoding: "utf8", timeout: 5000 });
	assert.equal(result.status, 0, result.stderr || result.error?.message);
	const now = Date.parse("2026-01-01T00:00:20Z");
	const states = JSON.parse(result.stdout).map(task => wsl.wslSessions([task], now)[0]);
	assert.deepEqual(states.map(s => s.status), ["working", "waiting", "working", "waiting", "working", "waiting", "working", "working", "working", "working", "idle"]);
	assert.deepEqual(states.map(s => s.slowMcp), [true, false, false, false, false, false, false, false, false, false, false]);
	assert.equal(states.at(-4).backgroundQuestion, true);
	assert.equal(states.at(-3).backgroundQuestion, false);
});
