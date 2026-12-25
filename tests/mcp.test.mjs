import assert from "node:assert/strict";
import test from "node:test";
import { mcp, sessions, tiles, wsl } from "./runtime.mjs";

const now = Date.now();
const id = "88888888-8888-4888-8888-888888888888";
const marker = (type, payload, age = 12000) => ({ type, timestamp: new Date(now - age).toISOString(), payload });
const event = (type, fields = {}, age) => marker("event_msg", { type, ...fields }, age);
const call = (name, extra = {}) => marker("response_item", { type: "function_call", name, call_id: "a", ...extra });
const output = call_id => marker("response_item", { type: "function_call_output", call_id });
const wait = (...records) => mcp.mcpWait(records, now - 60000, now);

test("unresolved MCP calls are provider-independent and paired by ID, including tool namespaces and code mode", () => {
	for (const item of [
		call("mcp__mail__search"),
		call("find", { namespace: "mcp__calendar" }),
		call("exec", { type: "custom_tool_call", input: "await tools.mcp__files__list({})" }),
		call("exec", { type: "custom_tool_call", input: 'await tools["mcp__notes__save"]({})' }),
		event("mcp_tool_call_begin", { call_id: "a" }),
		event("item_started", { item: { type: "mcpToolCall", id: "a" } }),
	]) {
		assert.equal(wait(item, output("b")), "slow");
		assert.equal(wait(item, output("a")), undefined);
		assert.equal(wait(item, event("turn_complete")), undefined);
	}
	assert.equal(wait(call("exec_command"), call("wait"), call("web_search")), undefined);
	assert.equal(wait(call("mcp__files__list", { call_id: "" })), undefined);
});

test("progress resets the latency hint and an explicit prompt does not wait for the timeout", () => {
	const begin = event("mcp_tool_call_begin", { call_id: "a" });
	const progress = event("mcp_tool_call_progress", { call_id: "a" }, 1000);
	const prompt = event("elicitation_request", { server_name: "calendar", id: 0 }, 500);
	const end = event("mcp_tool_call_end", { call_id: "a" }, 100);
	assert.equal(wait(begin, progress), undefined);
	assert.equal(wait(event("mcp_tool_call_progress", { call_id: "orphan" })), undefined);
	assert.equal(wait(begin, progress, prompt), "prompt");
	assert.equal(wait(begin, prompt, event("elicitation_response", { server_name: "other", id: 0 })), "prompt");
	assert.equal(wait(begin, prompt, end), undefined);
	assert.equal(wait(begin, prompt, event("elicitation_response", { server_name: "calendar", id: 0 })), undefined);
	assert.equal(wait(begin, event("mcp_tool_call_begin", { call_id: "b" }), end), "slow");
});

test("a slow WSL tool stays working and only an explicit signal moves it into waiting", () => {
	const task = { id, cwd: "/demo", activityMs: now - 60000 };
	const records = [event("turn_started", {}, 60000), call(undefined, { mcp: true })];
	const [busy] = wsl.wslSessions([{ ...task, records }], now);
	assert.equal(busy.status, "working");
	assert.equal(busy.slowMcp, true);
	const [confirmed] = wsl.wslSessions([{ ...task, records: [...records, event("elicitation_request", { id: 4 }, 50)] }], now);
	assert.equal(confirmed.status, "waiting");
	assert.equal(confirmed.slowMcp, false);
	const normal = { ...busy, slowMcp: false, activityMs: now };
	assert.deepEqual(sessions.visibleSessions([busy, normal, confirmed]), [confirmed, normal, busy]);
	assert.match(tiles.renderSession(busy, {}, 0, 1), />working</);
	assert.match(tiles.renderSession(busy, { sessionRows: ["{activity}", "", "", ""] }, 0, 1), />slow MCP</);
	assert.match(tiles.renderSession(confirmed, {}, 0, 1), />waiting</);
	const summary = tiles.renderSummary([busy, confirmed], { summaryRows: ["{waiting} waiting", "{working} working", "{slow} slow MCP", ""] }, tiles.layout([{}, {}], 2));
	assert.match(summary, /1 waiting/);
	assert.match(summary, /1 working/);
	assert.match(summary, /1 slow MCP/);
	assert.equal(wsl.wslSessions([{ ...task, records: [...records, output("a")] }], now)[0].status, "working");
	assert.equal(wsl.wslSessions([{ ...task, records: [...records, event("turn_complete")] }], now)[0].status, "done");
});
