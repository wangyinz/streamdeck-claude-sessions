import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { codex, directory, mcp, tiles } from "./runtime.mjs";

const id = "11111111-1111-4111-8111-111111111111";
const segment = "22222222-2222-4222-8222-222222222222";
const ask = { type: "function_call", name: "request_user_input_async", call_id: "batch", arguments: '{"questions":[{},{}]}' };
const ack = { type: "function_call_output", call_id: "batch", output: '{"accepted":true}' };
const reply = (index, call = "batch") => {
	const questionItemId = JSON.stringify(["request_user_input_async", call, index]);
	return "<send_user_message_question_reply>\n" + JSON.stringify([{ questionItemId, answer: "sample" }]) + "\n</send_user_message_question_reply>\n";
};
const user = text => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });

test("async delivery is not an answer; require the right call and every question index", () => {
	const now = Date.now();
	const records = [];
	function add(payload) {
		records.push({ type: "response_item", timestamp: new Date(now - 1).toISOString(), payload });
		return mcp.mcpWait(records, 0, now);
	}
	assert.equal(add(ask), "prompt");
	assert.equal(add(ack), "prompt");
	assert.equal(add({ type: "function_call", name: "wait", call_id: "other" }), "prompt");
	assert.equal(add(user(reply(0, "other"))), "prompt");
	assert.equal(add(user(reply(0))), "prompt");
	assert.equal(add(user(reply(0))), "prompt");
	assert.equal(add(user(reply(1))), undefined);
	assert.equal(add(ask), "prompt");
	assert.equal(add({ ...ack, output: '{"accepted":false}' }), undefined);
	assert.equal(add({ ...ask, name: "request_user_input" }), "prompt");
	assert.equal(add(ack), undefined);
	assert.equal(add(ask), "prompt");
	assert.equal(add({ type: "message", role: "assistant", phase: "final_answer" }), undefined);
});

test("live questions outlast the rollout tail; isolate segments, turns, unrelated messages and partial answers",
	{ skip: !["darwin", "win32"].includes(process.platform) }, async () => {
	const DatabaseSync = process.platform === "win32" && (await import("node:sqlite")).DatabaseSync;
	const run = (name, sql) => {
		const path = join(directory, name + "_1.sqlite");
		if (!DatabaseSync) return execFileSync("/usr/bin/sqlite3", [path, sql]);
		const db = new DatabaseSync(path);
		try { db.exec(sql); } finally { db.close(); }
	};
	run("state", `CREATE TABLE threads (id TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER,rollout_path TEXT);
		INSERT INTO threads VALUES ('${id}','/project','Task','vscode',0,'');`);
	run("thread_history", `CREATE TABLE thread_turns (thread_id TEXT,turn_id TEXT,status TEXT,rollout_ordinal INTEGER);
		CREATE TABLE thread_items (thread_id TEXT,turn_id TEXT,item_type TEXT,rollout_ordinal INTEGER,item_json TEXT,created_at_ms INTEGER);
		INSERT INTO thread_turns VALUES ('${id}','old','interrupted',1),('${segment}','current','inProgress',90);
		INSERT INTO thread_items VALUES ('${id}','old','agentMessage',5,'{"id":"old","questions":[{}]}',NULL);`);
	const insert = (n, kind, data, at = null) => run("thread_history", `INSERT INTO thread_items VALUES
		('${segment}','current','${kind}',${n},'${JSON.stringify(data).replaceAll("'", "''")}',${at ?? "NULL"});`);
	const answer = (n, text) => insert(n, "userMessage", { content: [{ type: "text", text }] });
	const rollout = join(directory, "sessions", "2026", `rollout-sample-${id}_${segment}.jsonl`);
	const scan = async () => (await codex.readCodexThreads([{ id, home: directory, rollout }])).get(id);
	assert.equal((await scan()).status, "working");
	insert(91, "agentMessage", { id: "batch", questions: [{}, {}] });
	answer(92, "An unrelated reply");
	answer(93, reply(1, "other"));
	answer(94, reply(0));
	const pending = await scan();
	assert.equal(pending.status, "waiting");
	assert.equal(pending.inferredWait, undefined);
	assert.match(tiles.renderSummary([pending], {}, tiles.layout([{}], 1)), /1 waiting/);
	answer(3001, reply(1));
	assert.equal((await scan()).status, "working");
	insert(3002, "agentMessage", { id: "later", questions: [{}] });
	assert.equal((await scan()).status, "waiting");
	// No timestamp (older schemas) or no further work must keep the reminder.
	const old = Date.now() - 3600_000;
	run("thread_history", `UPDATE thread_items SET created_at_ms=${old} WHERE rollout_ordinal=3002;`);
	assert.equal((await scan()).status, "waiting");
	insert(3003, "commandExecution", {});
	const resumed = await scan();
	assert.equal(resumed.status, "working");
	assert.equal(resumed.backgroundQuestion, true);
	assert.match(tiles.renderSession({ ...resumed, source: "desktop", provider: "codex", tty: "", project: "test" }, {}, 0, 1), /working \?/);
	assert.match(tiles.renderSummary([resumed], {}, tiles.layout([{}], 1)), /0 waiting/);
	insert(3004, "contextCompaction", {});
	const compacted = await scan();
	assert.equal(compacted.status, "working");
	assert.equal(compacted.backgroundQuestion, undefined);
	insert(3005, "agentMessage", { id: "fresh", questions: [{}] }, Date.now());
	assert.equal((await scan()).status, "waiting");
	run("thread_history", "UPDATE thread_turns SET status='completed' WHERE turn_id='current';");
	assert.equal((await scan()).status, "done");
});

test("only old non-blocking questions with further work become background reminders", () => {
	const at = Date.now() - 3600_000;
	const record = (payload, offset = 0) => ({ type: "response_item", timestamp: new Date(at + offset).toISOString(), payload });
	const work = record({ type: "custom_tool_call", name: "exec", call_id: "job" }, 1000);
	const records = [record(ask), record(ack), work];
	assert.equal(mcp.mcpWait(records, at, at + 29 * 60000), "prompt");
	assert.equal(mcp.mcpWait(records, at, at + 30 * 60000), "background");
	assert.equal(mcp.mcpWait(records, at, at + 2 * 3600_000 - 1), "background");
	assert.equal(mcp.mcpWait(records, at, at + 2 * 3600_000), undefined);
	const compacted = [...records, { type: "compacted" }];
	assert.equal(mcp.mcpWait(compacted, at, at + 29 * 60000), "prompt");
	assert.equal(mcp.mcpWait(compacted, at, at + 30 * 60000), undefined);
	assert.equal(mcp.mcpWait([...compacted, record({ ...ask, call_id: "new" }, 3500000)], at), "prompt");
	assert.equal(mcp.mcpWait(records.slice(0, 2), at), "prompt");
	assert.equal(mcp.mcpWait([...records, record({ ...ask, call_id: "second" }, 3500000)], at), "prompt");
	assert.equal(mcp.mcpWait([...records, record(user(reply(0))), record(user(reply(1)))], at), undefined);
	assert.equal(mcp.mcpWait([record({ ...ask, name: "request_user_input" }), work], at), "prompt");
	assert.equal(mcp.mcpWait([...records, { type: "event_msg", timestamp: new Date().toISOString(),
		payload: { type: "elicitation_request", id: 4 } }], at), "prompt");
});
