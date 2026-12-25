import assert from "node:assert/strict";
import test from "node:test";
import { windows, codex, directory } from "./runtime.mjs";
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

test("native PowerShell snapshot, ownership query and read-only task metadata", { skip: process.platform !== "win32" }, async () => {
	const folder = resolve("com.salikov.claude-sessions.sdPlugin/windows");
	const ps = (script) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
		timeout: 15000, encoding: "utf8", env: { ...process.env, CODEX_HOME: directory, SD_HELPER_DIR: folder },
	});
	const snapshot = JSON.parse(ps(readFileSync(join(folder, "scan.ps1"), "utf8")).trim());
	assert.ok(snapshot.processes.some(row => row.pid === process.pid && row.name === "node.exe"));
	const lock = openSync(join(directory, "sample.lock"), "w+");
	try {
		const owners = ps(`Add-Type -Path (Join-Path $env:SD_HELPER_DIR 'FileOwners.cs')
			[FileOwners]::Read((Join-Path $env:CODEX_HOME 'sample.lock'))`);
		assert.ok(owners.trim().split(/\\s+/).includes(String(process.pid)), "Restart Manager should see this test's own open file");
	} finally { closeSync(lock); }
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(join(directory, "state_5.sqlite"));
	db.exec(`CREATE TABLE threads (id TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER,rollout_path TEXT);
		INSERT INTO threads VALUES ('${id}','D:/demo','Demo','vscode',0,'');`);
	db.close();
	const loaded = await codex.readCodexThreads([{ id, home: directory }]);
	assert.equal(loaded.get(id)?.title, "Demo");
	const folderRoot = join(directory, "sessions", "2026");
	const { mkdirSync, writeFileSync, appendFileSync } = await import("node:fs");
	mkdirSync(folderRoot, { recursive: true });
	const rollout = join(folderRoot, `rollout-demo-${id}.jsonl`);
	const record = payload => JSON.stringify({ type: "response_item", timestamp: new Date(Date.now() - 30000).toISOString(), payload }) + "\n";
	writeFileSync(rollout, record({ type: "function_call", namespace: "mcp__calendar", name: "add", call_id: "a" }));
	const scan = async () => (await codex.readCodexThreads([{ id, home: directory, rollout }])).get(id);
	const busy = await scan();
	assert.equal(busy.status, "working");
	assert.equal(busy.slowMcp, true);
	appendFileSync(rollout, record({ type: "function_call_output", call_id: "a" }));
	assert.equal((await scan()).status, "working");
});

const id = "12345678-abcd-4abc-8def-012345678901";
const row = (pid, ppid, name, command = name, title = "") => ({ pid, ppid, name, command, start: "100", title, visible: !!title });
const info = async () => ({});
const terminal = row(10, 1, "WindowsTerminal.exe", "", "[ ! ] Action Required");
const cli = row(13, 12, "codex.exe", '"C:\\Program Files\\codex.exe" -C "D:\\Dev Files\\Tools" resume "Fix build"');

test("Windows detects interactive CLI, suppresses helpers and npm wrappers, keeps project names and matches the window", async () => {
	const rows = [terminal, row(11, 10, "pwsh.exe"), row(12, 11, "node.exe", 'node "D:\\Dev Files\\@openai\\codex\\bin\\codex.js"'), cli,
		row(14, 10, "codex.exe", "codex.exe exec check"), row(15, 10, "claude.exe", "claude.exe -p test"),
		row(16, 10, "claude.exe", "claude.exe --chrome-native-host")];
	const found = await windows.windowsSessions(rows, [], new Map(), info);
	assert.equal(found.length, 1);
	const [s] = found;
	assert.deepEqual([s.pid, s.project, s.detail, s.status, s.windowPid], [13, "Tools", "Fix build", "waiting", 10]);
});

test("shared terminal titles do not turn several sessions into prompts or focus the wrong tab", async () => {
	const rows = [terminal, row(12, 10, "cmd.exe"), cli, row(14, 12, "node.exe", 'node C:\\node_modules\\@anthropic-ai\\claude-code\\cli.js')];
	const found = await windows.windowsSessions(rows, [], new Map(), async () => ({ cwd: "C:\\demo", status: "working" }));
	assert.equal(found.length, 2);
	assert.equal(found[0].project, "demo");
	for (const s of found) {
		assert.notEqual(s.status, "waiting");
		assert.equal(s.windowPid, undefined);
		assert.equal(await windows.focusWindows(s), false);
	}
});

test("Windows desktop tasks require a live app owner, not VS Code or an old lock", async () => {
	const rows = [row(5, 1, "Codex.exe", '"C:\\app\\Codex.exe"'), row(6, 5, "codex.exe", "codex.exe app-server"),
		row(7, 1, "codex.exe", "C:\\vscode\\codex.exe app-server")];
	const threads = new Map([[id, { id, title: "Task", cwd: "C:\\repo", status: "done" }]]);
	assert.deepEqual(await windows.windowsSessions(rows, [{ id, pid: 7 }, { id, pid: 8 }], threads, info), []);
	const actual = await windows.windowsSessions(rows, [{ id, pid: 6 }], threads, info);
	assert.deepEqual(actual.map(s => [s.project, s.source, s.threadId, s.status]), [["repo", "desktop", id, "done"]]);
	assert.equal(codex.codexReferences([`C:\\home\\thread-writer-locks\\${id}.lock`])[0].home, "C:\\home");
});
