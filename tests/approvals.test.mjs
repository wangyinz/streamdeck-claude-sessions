import assert from "node:assert/strict";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { approvals, directory, sessions, tiles, windows, wsl } from "./runtime.mjs";

const thread = "11111111-0000-4000-8000-000000000001";
const other = "22222222-0000-4000-8000-000000000002";
const instance = "33333333-0000-4000-8000-000000000003";
const at = Date.parse("2026-01-01T23:59:59.000Z");
const iso = ms => new Date(at + ms).toISOString();
const request = (id, ms = 0) => `${iso(ms)} info [electron-message-handler] [desktop-notifications] received approval conversationId=${thread} kind=commandExecution rendererWindowFocused=false requestId=${id}\n`;
const reply = (id, ms) => `${iso(ms)} info [host-app-server-manager] Sending server response id=${id} method=item/commandExecution/requestApproval response={"decision":"decline"}\n`;
const active = { provider: "codex", source: "desktop", pid: 54, tty: "", threadId: thread, status: "working", activityMs: at - 30000, project: "z" };

test("approval survives a second request, ignores late flushes and expires if no reply is logged", () => {
	const parse = line => approvals.approvalEvent(line.trim(), instance);
	const events = [parse(reply(5, 200)), parse(request(5)), parse(request(6, 100))];
	assert.equal(approvals.pendingApprovals(events, at + 300).get(thread), at + 100);
	assert.equal(approvals.pendingApprovals(events, at + 86400000).size, 0);
	assert.equal(approvals.pendingApprovals([...events, parse(reply(6, 400))], at + 401).size, 0);
	assert.equal(parse(`${iso(0)} info [output] ${request(10)}`), undefined);
	assert.equal(parse(`${iso(0)} info [host-app-server-manager] Sending server response id=5 method=item/tool/requestUserInput`), undefined);
});

test("desktop approval overrides working only for the correct running turn; cross-file reply restores it", async () => {
	const log = async (day, pid, launch = instance) => {
		const folder = join(directory, "2026", "01", day);
		await mkdir(folder, { recursive: true });
		return join(folder, `codex-desktop-${launch}-${pid}-t0-i1-010101-0.log`);
	};
	const renderer = await log("01", 101);
	const server = await log("02", 102);
	await writeFile(server, "");
	await writeFile(renderer, request(7).trimEnd());
	// Same request ID in an unrelated app launch must not clear this one.
	await writeFile(await log("02", 103, other), reply(7, 1100));
	const poll = async (ms, overrides = {}) => {
		const session = { ...active, ...overrides };
		await approvals.applyDesktopApprovals([session], new Map([[54, 102]]), at + ms, [directory]);
		return session;
	};
	assert.equal((await poll(1200)).status, "working");
	await appendFile(renderer, "\n");
	const pending = await poll(1300, { slowMcp: true });
	assert.equal(pending.status, "waiting");
	assert.equal(pending.slowMcp, false);
	assert.match(tiles.renderSession(pending, { sessionRows: ["{activity}", "", "", ""] }, 0, 1), />waiting</);
	assert.equal((await poll(1300, { threadId: other })).status, "working");
	assert.equal((await poll(1300, { source: "cli" })).status, "working");
	assert.equal((await poll(1300, { status: "done" })).status, "done");
	assert.equal((await poll(1300, { activityMs: at + 500 })).status, "working");
	const sorted = sessions.visibleSessions([{ ...active, project: "a", threadId: other }, pending], at + 1300);
	assert.equal(sorted[0], pending);
	assert.match(tiles.renderSummary(sorted, {}, tiles.layout([{}, {}], 2)), /1 waiting/);
	await appendFile(server, reply(7, 1500));
	assert.equal((await poll(1600)).status, "working");
});

test("MCP replies clear only the matching desktop prompt, never another launch or command approval", () => {
	const prompt = approvals.approvalEvent(request(34).trim().replace("commandExecution", "mcpElicitation"), instance);
	const command = approvals.approvalEvent(request(34).trim().replace(thread, other), instance);
	const answer = reply(34, 100).trim().replace("item/commandExecution/requestApproval", "mcpServer/elicitation/request");
	assert.ok(prompt);
	const pending = (...events) => [...approvals.pendingApprovals([prompt, command, ...events], at + 200).keys()];
	assert.deepEqual(pending(approvals.approvalEvent(answer, other)), [thread, other]);
	assert.deepEqual(pending(approvals.approvalEvent(answer, instance)), [other]);
});

test("a WSL conversation matches a live Windows UI launch, not an unrelated Linux PID", async () => {
	const now = Date.now();
	const today = new Date(now).toISOString().slice(0, 10);
	const root = join(directory, "host");
	const folder = join(root, ...today.split("-"));
	await mkdir(folder, { recursive: true });
	const log = join(folder, `codex-desktop-${instance}-123-t0-i1-000000-0.log`);
	const ms = now - at - 10000;
	await writeFile(log, request(7, ms).replace("commandExecution", "mcpElicitation"));
	const poll = async pid => {
		const tasks = wsl.wslSessions([{ id: thread, cwd: "/demo", activityMs: now - 20000,
			records: [{ type: "event_msg", payload: { type: "turn_started" } }] }]);
		return (await windows.mergeWindowsSessions([], tasks, [{ name: "Codex.exe", pid, ppid: 1 }], [root]))[0];
	};
	assert.equal((await poll(999)).status, "working");
	assert.equal((await poll(123)).status, "waiting");
	await appendFile(log, reply(7, ms + 100).replace("item/commandExecution/requestApproval", "mcpServer/elicitation/request"));
	assert.equal((await poll(123)).status, "working");
});
