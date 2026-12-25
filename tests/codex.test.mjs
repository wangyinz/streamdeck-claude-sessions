import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codex as c, mcp } from "./runtime.mjs";

const id = "01a07889-6539-7010-a42b-51c3b91f22e2";
const other = "01a0788a-a854-72b1-ac71-1e46b4a854a6";

test("live references deduplicate lock/rollout files and respect a custom Codex home", () => {
	const rollout = `/Users/me/My Codex/sessions/2026/09/06/rollout-2026-09-06T22-04-25-${id}.jsonl`;
	assert.deepEqual(c.codexReferences([
		`/Users/me/My Codex/thread-writer-locks/${id}.lock`, rollout,
		"/Users/me/My Codex/thread-writer-locks/.coordination.lock",
		"/Users/me/My Codex/state_5.sqlite",
	]), [{ id, home: "/Users/me/My Codex", rollout }]);
});

test("Codex lifecycle state ignores user content and tool output", () => {
	assert.equal(c.rolloutStatus([{ type: "event_msg", payload: { type: "task_started" } }]), "working");
	assert.equal(c.rolloutStatus([
		{ type: "event_msg", payload: { type: "task_started" } },
		{ type: "event_msg", payload: { type: "task_complete" } },
		{ type: "response_item", payload: { type: "function_call_output", output: "task_started" } },
	]), "done");
	assert.equal(c.rolloutStatus([{ type: "response_item", payload: { type: "message", role: "user", content: "task_complete" } }]), undefined);
	assert.equal(c.turnStatus("inProgress"), "working");
	assert.equal(c.turnStatus("interrupted"), "idle");
	assert.equal(c.turnStatus("unknown"), undefined);
});

test("desktop task links validate the ID", () => {
	assert.equal(c.codexTaskUrl(id), `codex://threads/${id}`);
	assert.throws(() => c.codexTaskUrl("../../settings"));
});

test("legacy rollout fallback tolerates truncated writes and filters subagents", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "streamdeck-codex-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const dir = join(home, "sessions/2026/09/06");
	await mkdir(dir, { recursive: true });
	const rollout = join(dir, `rollout-date-${id}.jsonl`);
	const child = join(dir, `rollout-date-${other}.jsonl`);
	const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
	await writeFile(rollout, jsonl([
		{ type: "session_meta", payload: { id, cwd: "/tmp/project", source: "vscode" } },
		{ type: "event_msg", payload: { type: "task_started" } },
		{ type: "response_item", payload: { type: "function_call_output", output: "x".repeat(300000) } },
		{ type: "event_msg", payload: { type: "task_complete" } },
	]) + '{"type":');
	await writeFile(child, jsonl([{ type: "session_meta", payload: { id: other, cwd: "/tmp/project", source: { subagent: "guardian" } } }]));
	const result = await c.readCodexThreads(c.codexReferences([rollout, child]));
	assert.deepEqual([...result.values()], [{ id, cwd: "/tmp/project", title: "", status: "done" }]);
});

test("read-only SQLite uses latest turn, excludes archived tasks and preserves database", { skip: process.platform !== "darwin" }, async (t) => {
	const home = await mkdtemp(join(tmpdir(), "streamdeck-codex-db-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const db = join(home, "state_5.sqlite");
	const history = join(home, "thread_history_1.sqlite");
	execFileSync("/usr/bin/sqlite3", [db, `CREATE TABLE threads (id TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER,rollout_path TEXT); INSERT INTO threads VALUES ('${id}','/tmp/project','Build support','vscode',0,''),('${other}','/tmp/old','Old task','vscode',1,'');`]);
	execFileSync("/usr/bin/sqlite3", [history, `CREATE TABLE thread_turns (thread_id TEXT,status TEXT,rollout_ordinal INTEGER); INSERT INTO thread_turns VALUES ('${id}','completed',1),('${id}','inProgress',2);`]);
	const result = await c.readCodexThreads([{ id, home }, { id: other, home }]);
	assert.deepEqual([...result.values()], [{ id, cwd: "/tmp/project", title: "Build support", status: "working" }]);
	assert.equal(execFileSync("/usr/bin/sqlite3", [db, "SELECT COUNT(*) FROM threads;"], { encoding: "utf8" }).trim(), "2");
});

test("newer Codex uses the displayed task name instead of the original prompt", { skip: process.platform !== "darwin" }, async (t) => {
	const home = await mkdtemp(join(tmpdir(), "streamdeck-codex-name-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	execFileSync("/usr/bin/sqlite3", [join(home, "state_5.sqlite"), `CREATE TABLE threads (id TEXT,cwd TEXT,title TEXT,name TEXT,source TEXT,archived INTEGER,rollout_path TEXT); INSERT INTO threads VALUES ('${id}','/tmp/project','Long original user prompt','Task name','vscode',0,''),('${other}','/tmp/old','Unloaded task',NULL,'vscode',0,'');`]);
	const result = await c.readCodexThreads([{ id, home }]);
	assert.deepEqual([...result.values()], [{ id, cwd: "/tmp/project", title: "Task name", status: undefined }]);
});

test("missing session files are isolated without creating Codex databases", async () => {
	const result = await c.readCodexThreads([{ id, home: "/nonexistent-codex-home", rollout: "/missing.jsonl" }]);
	assert.equal(result.size, 0);
});

test("segmented rollouts keep the task ID and read newer turns stored under the segment ID", { skip: process.platform !== "darwin" }, async (t) => {
	const home = await mkdtemp(join(tmpdir(), "streamdeck-codex-segment-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const segment = "01a204e6-0519-7e10-ba58-6cfdc8598470";
	const rollout = `${home}/sessions/2026/11/22/rollout-2026-11-22T20-15-13-${id}_${segment}.jsonl`;
	assert.deepEqual(c.codexReferences([rollout]), [{ id, home, rollout }]);
	execFileSync("/usr/bin/sqlite3", [join(home, "state_5.sqlite"), `CREATE TABLE threads (id TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER,rollout_path TEXT); INSERT INTO threads VALUES ('${id}','/tmp/project','Long task','vscode',0,'${rollout}');`]);
	execFileSync("/usr/bin/sqlite3", [join(home, "thread_history_1.sqlite"), `CREATE TABLE thread_turns (thread_id TEXT,status TEXT,rollout_ordinal INTEGER); INSERT INTO thread_turns VALUES ('${id}','completed',10),('${segment}','inProgress',20);`]);
	const result = await c.readCodexThreads([{ id, home }]);
	assert.equal(result.get(id)?.status, "working");
});

test("finished tasks you already read, and scheduled automation tasks, are idle rather than your turn", { skip: process.platform !== "darwin" }, async (t) => {
	const home = await mkdtemp(join(tmpdir(), "streamdeck-codex-read-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const third = "01a0788b-0000-7000-8000-000000000003";
	execFileSync("/usr/bin/sqlite3", [join(home, "state_5.sqlite"), `CREATE TABLE threads (id TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER,rollout_path TEXT); INSERT INTO threads VALUES ('${id}','/tmp/a','Read','vscode',0,''),('${other}','/tmp/b','Unread','vscode',0,''),('${third}','/tmp/c','Heartbeat','vscode',0,''); CREATE TABLE thread_read_receipts (thread_id TEXT,first_unread_turn TEXT,revision TEXT,last_published_turn TEXT); INSERT INTO thread_read_receipts VALUES ('${id}',NULL,'r','x'),('${other}','turn-2','r','y'),('${third}','turn-3','r','z');`]);
	execFileSync("/usr/bin/sqlite3", [join(home, "thread_history_1.sqlite"), `CREATE TABLE thread_turns (thread_id TEXT,status TEXT,rollout_ordinal INTEGER); INSERT INTO thread_turns VALUES ('${id}','completed',1),('${other}','completed',1),('${third}','completed',1);`]);
	await mkdir(join(home, "automations", "heartbeat"), { recursive: true });
	await writeFile(join(home, "automations", "heartbeat", "automation.toml"), `version = 1\nkind = "heartbeat"\nstatus = "ACTIVE"\ntarget_thread_id = "${third}"\n`);
	const result = await c.readCodexThreads([{ id, home }, { id: other, home }, { id: third, home }]);
	assert.deepEqual([id, other, third].map((key) => result.get(key)?.status), ["idle", "done", "idle"]);
});

test("WAL databases whose -wal/-shm files were removed on close are still read without writing", { skip: process.platform !== "darwin" }, async (t) => {
	const home = await mkdtemp(join(tmpdir(), "streamdeck-codex-wal-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const db = join(home, "state_5.sqlite");
	execFileSync("/usr/bin/sqlite3", [db, `PRAGMA journal_mode=WAL; CREATE TABLE threads (id TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER,rollout_path TEXT); INSERT INTO threads VALUES ('${id}','/tmp/project','WAL task','vscode',0,''); PRAGMA wal_checkpoint(TRUNCATE);`]);
	const { readdirSync } = await import("node:fs");
	await rm(`${db}-wal`, { force: true });
	await rm(`${db}-shm`, { force: true });
	assert.deepEqual(readdirSync(home), ["state_5.sqlite"]);
	const result = await c.readCodexThreads([{ id, home }]);
	assert.equal(result.get(id)?.title, "WAL task");
	assert.deepEqual(readdirSync(home), ["state_5.sqlite"]);
});

const edgeCode = 'await eval(load("sky"))(`const edge = "com.microsoft.edgemac"; const read = async (app = edge) => (await sky.get_app_state({app, disableDiff:true})).text; await read()`)';
const accessCall = (at, input = edgeCode) => ({
	timestamp: new Date(at).toISOString(), type: "response_item",
	payload: { type: "custom_tool_call", status: "completed", name: "exec", call_id: "edge-check", input },
});
const accessReply = (call_id) => ({ type: "response_item", payload: { type: "custom_tool_call_output", call_id } });

test("an outstanding Edge access call reports latency after the grace period, until its own output or the turn ends", () => {
	const at = Date.now();
	const call = accessCall(at);
	const check = (...records) => !!mcp.mcpWait([call, ...records], at, at + 30000);
	assert.equal(mcp.mcpWait([accessCall(at, 'await eval(load("sky"))("await sky.get_app_state({app:other})")')], at, at + 30000), "slow");
	assert.equal(!!mcp.mcpWait([call], at, at + 3000), false);
	assert.equal(check(accessReply("unrelated")), true);
	assert.equal(check(accessReply("edge-check")), false);
	assert.equal(check({ type: "event_msg", payload: { type: "turn_aborted" } }), false);
	assert.equal(check({ type: "event_msg", payload: { type: "turn_started" } }), false);
	assert.equal(!!mcp.mcpWait([call], at + 1, at + 30000), false);
	assert.equal(!!mcp.mcpWait([call], at, at + 3600000), false);
});

test("slow commands, app listings, navigation and message text are not MCP calls", () => {
	const now = Date.now();
	for (const input of [
		"await tools.exec_command({cmd: 'echo Microsoft Edge'})",
		'await eval(load("sky"))("await sky.list_apps()")',
		'await eval(load("sky"))("await sky.click({app:edge, element_index:4})")',
		'await tab.goto("https://example.com")',
	]) {
		assert.equal(!!mcp.mcpWait([accessCall(now - 60000, input)], 0, now), false);
	}
	assert.equal(!!mcp.mcpWait([{ type: "response_item", payload: { type: "message", content: edgeCode } }], 0, now), false);
});

test("a slow tool in a live segment does not block the turn; its hint clears on reply", { skip: process.platform !== "darwin" }, async t => {
	const home = await mkdtemp(join(tmpdir(), "desktop-edge-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const dir = join(home, "sessions", "2026");
	await mkdir(dir, { recursive: true });
	const rollout = join(dir, `rollout-example-${id}_${other}.jsonl`);
	const now = Date.now();
	const history = join(home, "thread_history_1.sqlite");
	execFileSync("/usr/bin/sqlite3", [history, `CREATE TABLE thread_turns (thread_id TEXT,status TEXT,rollout_ordinal INTEGER,started_at INTEGER);
		INSERT INTO thread_turns VALUES ('${other}','inProgress',5,${Math.floor(now / 1000) - 90});`]);
	const lines = [
		{ type: "session_meta", payload: { id, cwd: "/demo", source: "vscode" } },
		{ type: "response_item", payload: { type: "message", content: "x".repeat(70000) } },
		accessCall(now - 30000, 'await tools.mcp__node_repl__js({code: `await sky.get_app_state({ app: "Microsoft Edge" })`})'),
	];
	const write = async () => writeFile(rollout, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
	const scan = async () => (await c.readCodexThreads([{ id, home, rollout }])).get(id);
	await write();
	const busy = await scan();
	assert.equal(busy.status, "working");
	assert.equal(busy.slowMcp, true);
	lines.push(accessReply("edge-check"));
	await write();
	const resumed = await scan();
	assert.equal(resumed.status, "working");
	assert.equal(resumed.slowMcp, undefined);
});
