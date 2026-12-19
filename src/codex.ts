import { execFile } from "node:child_process";
import { access, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { UUID, type SessionStatus } from "./sessions";

const pexec = promisify(execFile);
const SQLITE = "/usr/bin/sqlite3";
const READ_LIMIT = 256 * 1024;
const columnCache = new Map<string, Set<string>>();
async function tableColumns(db: string, table: "threads" | "thread_turns") {
	const key = db + ":" + table;
	let columns = columnCache.get(key);
	if (!columns) {
		const rows = await query<{ name: string }>(db, `PRAGMA table_info(${table})`);
		columns = new Set(rows.map(r => r.name));
		if (columns.size) columnCache.set(key, columns);
	}
	return columns;
}

export type CodexReference = { id: string; home: string; rollout?: string; desktop?: boolean };
const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// Newer Codex splits long tasks into segments: rollout-<time>-<taskId>_<segmentId>.jsonl.
const ROLLOUT = new RegExp(`^(.*)/sessions/.*/rollout-.*?-(${ID})(?:_(${ID}))?\\.jsonl$`, "i");

/** Turn-history keys for a task: its ID, plus segment IDs that newer turns are stored under. */
function turnKeys(id: string, rollouts: (string | undefined)[]): string[] {
	const keys = new Set([id]);
	for (const path of rollouts) {
		const match = path?.replaceAll("\\", "/").match(ROLLOUT);
		if (match?.[2] === id && match[3]) keys.add(match[3]);
	}
	return [...keys];
}
export type CodexThread = { id: string; cwd: string; title: string; status?: SessionStatus; activityMs?: number; unread?: boolean };
type Metadata = { id: string; cwd: string; title: string; source: unknown; archived?: number; rollout_path?: string; recency_ms?: number };

/** Only files held open by a live Codex process count; never enumerate saved conversation history. */
export function codexReferences(files: string[]): CodexReference[] {
	const refs = new Map<string, CodexReference>();
	for (const file of files) {
		const normalized = file.replaceAll("\\", "/");
		const lock = normalized.match(/^(.*)\/thread-writer-locks\/([^/]+)\.lock$/);
		const rollout = normalized.match(ROLLOUT);
		const match = lock ?? rollout;
		if (!match || !UUID.test(match[2])) continue;
		const key = `${match[1]}/${match[2]}`;
		const previous = refs.get(key);
		refs.set(key, { id: match[2], home: file.slice(0, match[1].length), rollout: rollout ? file : previous?.rollout });
	}
	return [...refs.values()];
}

function sqlString(value: string): string { return `'${value.replace(/'/g, "''")}'`; }

async function query<T>(database: string, sql: string): Promise<T[]> {
	if (process.platform === "win32") {
		// Keep Node 20 compatibility for the Mac host and Windows CLI-only installations.
		const sqlite = process.getBuiltinModule?.("node:sqlite");
		if (!sqlite) throw new Error("Use Node 24 for Codex desktop on Windows");
		const db = new sqlite.DatabaseSync(database, { readOnly: true });
		try {
			db.exec("PRAGMA busy_timeout = 200");
			return db.prepare(sql).all() as T[];
		} finally { db.close(); }
	}
	// -readonly prevents creating or changing Codex databases. Bound duration and output per poll.
	const run = (target: string) => pexec(SQLITE, ["-readonly", "-json", "-cmd", ".timeout 200", target, sql], { timeout: 1200, maxBuffer: 2 * 1024 * 1024 });
	let stdout: string;
	try { ({ stdout } = await run(database)); }
	catch (err) {
		// A WAL database whose -wal/-shm files Codex removed on close cannot be opened read-only.
		// With no WAL present, immutable mode reads the same committed data without creating any file.
		if (!/unable to open database file/.test(String(err))) throw err;
		try { await access(`${database}-wal`); throw err; } catch (missing) { if (missing === err) throw err; }
		const uri = `file:${encodeURI(database).replace(/\?/g, "%3F").replace(/#/g, "%23")}?mode=ro&immutable=1`;
		({ stdout } = await run(uri));
	}
	return stdout.trim() ? JSON.parse(stdout) as T[] : [];
}

async function newestDatabase(home: string, prefix: string): Promise<string | undefined> {
	const files = await readdir(home);
	const versions = files.flatMap((name) => {
		const match = name.match(new RegExp(`^${prefix}_(\\d+)\\.sqlite$`));
		return match ? [{ name, version: Number(match[1]) }] : [];
	}).sort((a, b) => b.version - a.version);
	return versions[0] ? join(home, versions[0].name) : undefined;
}

export function turnStatus(status: string): SessionStatus | undefined {
	if (status === "inProgress" || status === "in_progress") return "working";
	if (["waitingForInput", "waiting_for_input", "waitingForApproval", "waiting_for_approval"].includes(status)) return "waiting";
	if (status === "completed") return "done";
	if (["interrupted", "failed", "aborted"].includes(status)) return "idle";
	return undefined;
}

function isSubagent(source: unknown): boolean {
	if (typeof source === "string") {
		try { return isSubagent(JSON.parse(source)); } catch { return source === "subagent"; }
	}
	return typeof source === "object" && source !== null && "subagent" in source;
}

/** Infer only lifecycle events, never prompt text or the contents of command output. */
export function rolloutStatus(records: unknown[]): SessionStatus | undefined {
	let status: SessionStatus | undefined;
	for (const value of records) {
		const record = value as { type?: string; payload?: { type?: string; role?: string; phase?: string } } | null;
		const p = record?.payload;
		if (!p) continue;
		if (record?.type === "event_msg") {
			if (p.type === "task_started" || p.type === "turn_started") status = "working";
			else if (["task_complete", "task_completed", "turn_complete", "turn_completed"].includes(p.type ?? "")) status = "done";
			else if (["turn_aborted", "turn_failed", "turn_interrupted"].includes(p.type ?? "")) status = "idle";
		} else if (record?.type === "response_item") {
			if (p.type === "message" && p.role === "assistant" && p.phase === "final_answer") status = "done";
			else if (["reasoning", "function_call", "custom_tool_call"].includes(p.type ?? "")) status = "working";
		}
	}
	return status;
}

function parseLines(text: string): unknown[] {
	// Ignore the incomplete last record while Codex writes, or a partial first line from a tail read.
	return text.split("\n").slice(0, -1).flatMap((line) => {
		try { return [JSON.parse(line)]; } catch { return []; }
	});
}

// Computer Use may block on an Edge app-access dialog without a desktop approval notice.
// This is an inference, not a general inactivity timer. Do not evaluate or retain tool code.
const EDGE_GRACE_MS = 8_000;
const EDGE_EXPIRY_MS = 10 * 60_000;

function edgeStateCall(input: string) {
	if (!/\bawait\s+sky\.get_app_state\s*\(\s*\{/.test(input)) return false;
	// In an exec envelope the app access must be a Computer Use call, not text in a shell command.
	if (!/\b(?:tools\.)?mcp__node_repl__js\s*\(|\beval\s*\(\s*load\s*\(/.test(input)) return false;
	// The app may be passed directly, or as a variable/default argument in a wrapper.
	return /\bsky\.get_app_state\s*\(\s*\{\s*app\s*:\s*(?:["'](?:com\.microsoft\.edgemac|Microsoft Edge|edge)["']|edge\b)/i.test(input)
		|| (/\b(?:edge|app)\s*=\s*["'](?:com\.microsoft\.edgemac|Microsoft Edge)["']/i.test(input)
			&& /\bsky\.get_app_state\s*\(\s*\{\s*app\s*[,}]/.test(input));
}

export function pendingEdgeAccess(records: unknown[], started: number, now: number): boolean {
	const openCalls = new Set<string>();
	for (const value of records) {
		const record = value as { timestamp?: string; type?: string; payload?: {
			type?: string; name?: string; call_id?: string; input?: string; phase?: string;
		} } | null;
		const p = record?.payload;
		if (!p) continue;
		if (record?.type === "event_msg" && /^(?:task|turn)_(?:started|complete|completed|aborted|failed|interrupted)$/.test(p.type ?? "")) {
			openCalls.clear();
		}
		if (record?.type !== "response_item") continue;
		if (p.type === "message" && p.phase === "final_answer") openCalls.clear();
		if (!p.call_id) continue;
		if (p.type === "custom_tool_call_output") openCalls.delete(p.call_id);
		// "completed" on a custom_tool_call means its input finished streaming, not that the tool returned.
		if (p.type !== "custom_tool_call" || p.name !== "exec" || typeof p.input !== "string") continue;
		const at = Date.parse(record.timestamp ?? "");
		if (at >= started && now - at >= EDGE_GRACE_MS && now - at < EDGE_EXPIRY_MS && edgeStateCall(p.input)) {
			openCalls.add(p.call_id);
		}
	}
	return openCalls.size > 0;
}

async function waitingForEdge(path: string, id: string, started: number): Promise<boolean> {
	if (path.replaceAll("\\", "/").match(ROLLOUT)?.[2] !== id) return false;
	const file = await open(path, "r");
	try {
		const { size } = await file.stat();
		const tail = Buffer.alloc(Math.min(size, 64 * 1024));
		const { bytesRead } = await file.read(tail, 0, tail.length, size - tail.length);
		return pendingEdgeAccess(parseLines(tail.toString("utf8", 0, bytesRead)), started, Date.now());
	} finally { await file.close(); }
}

async function readRollout(path: string): Promise<{ metadata?: Metadata; status?: SessionStatus }> {
	const file = await open(path, "r");
	try {
		const { size } = await file.stat();
		const head = Buffer.alloc(Math.min(size, READ_LIMIT));
		const first = await file.read(head, 0, head.length, 0);
		const records = parseLines(head.subarray(0, first.bytesRead).toString("utf8"));
		const meta = records.find((r: any) => r?.type === "session_meta") as { payload?: Record<string, any> } | undefined;
		let tail = records;
		if (size > READ_LIMIT) {
			const buffer = Buffer.alloc(READ_LIMIT);
			const last = await file.read(buffer, 0, buffer.length, size - READ_LIMIT);
			tail = parseLines(buffer.subarray(0, last.bytesRead).toString("utf8"));
		}
		const p = meta?.payload;
		return {
			metadata: p && typeof p.id === "string" && typeof p.cwd === "string"
				? { id: p.id, cwd: p.cwd, title: "", source: p.source } : undefined,
			status: rolloutStatus(tail),
		};
	} finally { await file.close(); }
}

/** Task IDs that an active scheduled automation (heartbeat) posts into. Reads two keys from small TOML files. */
async function automationTargets(home: string): Promise<Set<string>> {
	const targets = new Set<string>();
	let names: string[];
	try { names = await readdir(join(home, "automations")); } catch { return targets; }
	await Promise.all(names.slice(0, 200).map(async (name) => {
		try {
			const file = await open(join(home, "automations", name, "automation.toml"), "r");
			let text: string;
			try {
				const buffer = Buffer.alloc(64 * 1024);
				const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
				text = buffer.subarray(0, bytesRead).toString("utf8");
			} finally { await file.close(); }
			const target = text.match(/^target_thread_id\s*=\s*"([^"]+)"/m)?.[1];
			const status = text.match(/^status\s*=\s*"([^"]+)"/m)?.[1];
			if (target && UUID.test(target) && (!status || status.toUpperCase() === "ACTIVE")) targets.add(target.toLowerCase());
		} catch { /* not an automation directory */ }
	}));
	return targets;
}

/** Read metadata/status for known live IDs. Failures are isolated by home and by task. */
export async function readCodexThreads(refs: CodexReference[], report: (message: string) => void = () => {}): Promise<Map<string, CodexThread>> {
	const result = new Map<string, CodexThread>();
	const homes = new Map<string, CodexReference[]>();
	for (const ref of refs) homes.set(ref.home, [...homes.get(ref.home) ?? [], ref]);
	await Promise.all([...homes].map(async ([home, homeRefs]) => {
		const ids = homeRefs.map((r) => r.id).filter((id) => UUID.test(id));
		if (!ids.length) return;
		const list = ids.map(sqlString).join(",");
		let metadata = new Map<string, Metadata>();
		const statuses = new Map<string, SessionStatus>();
		const activity = new Map<string, number>();
		try {
			const database = await newestDatabase(home, "state");
			if (database) {
				const columns = await tableColumns(database, "threads");
				const recency = columns.has("recency_at_ms") ? "recency_at_ms" : columns.has("recency_at") ? "recency_at*1000" : "NULL";
				// Recent Codex stores the user-visible task name separately from the initial prompt.
				const title = columns.has("name") ? "COALESCE(NULLIF(name,''),title) AS title" : "title";
				metadata = new Map((await query<Metadata>(database, `SELECT id,cwd,${title},source,archived,rollout_path,${recency} AS recency_ms FROM threads WHERE id IN (${list})`)).map((r) => [r.id, r]));
			}
		} catch (err) { report(`Codex metadata unavailable: ${err}`); }
		try {
			const history = await newestDatabase(home, "thread_history");
			if (history) {
				// Ordinals continue across segments, so the highest ordinal over all of a task's keys is its latest turn.
				const owner = new Map<string, string>();
				for (const ref of homeRefs) for (const key of turnKeys(ref.id, [ref.rollout, metadata.get(ref.id)?.rollout_path])) owner.set(key, ref.id);
				const keys = [...owner.keys()].map(sqlString).join(",");
				const columns = await tableColumns(history, "thread_turns");
				const times = ["completed_at", "started_at"].filter(k => columns.has(k)).map(k => "t." + k);
				const time = times.length ? `COALESCE(${times.join(",")},0)` : "0";
				const rows = await query<{ thread_id: string; status: string; rollout_ordinal: number; event_time: number }>(history, `SELECT t.thread_id,t.status,t.rollout_ordinal,${time} AS event_time FROM thread_turns t WHERE t.thread_id IN (${keys}) AND t.rollout_ordinal=(SELECT MAX(u.rollout_ordinal) FROM thread_turns u WHERE u.thread_id=t.thread_id)`);
				const latest = new Map<string, number>();
				for (const row of rows) {
					const id = owner.get(row.thread_id);
					const status = turnStatus(row.status);
					if (!id || !status || (latest.get(id) ?? -Infinity) > row.rollout_ordinal) continue;
					latest.set(id, row.rollout_ordinal);
					statuses.set(id, status);
					const at = Number(row.event_time);
					if (at > 0) activity.set(id, at < 1e12 ? at * 1000 : at);
				}
			}
		} catch (err) { report(`Codex turn status unavailable: ${err}`); }
		const read = new Set<string>(), unread = new Set<string>();
		try {
			// The desktop app records what you have seen; a finished turn you already read is not "your turn".
			const database = await newestDatabase(home, "state");
			if (database && (await query(database, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_read_receipts'")).length) {
				const rows = await query<{ thread_id: string; first_unread_turn: string | null }>(database, `SELECT thread_id,first_unread_turn FROM thread_read_receipts WHERE thread_id IN (${list})`);
				for (const row of rows) (row.first_unread_turn ? unread : read).add(row.thread_id);
			}
		} catch (err) { report(`Codex read receipts unavailable: ${err}`); }
		const scheduled = await automationTargets(home);
		await Promise.all(homeRefs.map(async (ref) => {
			let meta = metadata.get(ref.id);
			if (meta?.archived || isSubagent(meta?.source)) return;
			let status = statuses.get(ref.id);
			// Prefer the task's current segment; a process may still hold an older one open.
			const rollout = meta?.rollout_path || ref.rollout;
			if (rollout && (!meta || !status)) {
				try {
					const data = await readRollout(rollout);
					meta ??= data.metadata;
					status ??= data.status;
				} catch (err) { report(`Codex session ${ref.id} unavailable: ${err}`); }
			}
			if (!meta || meta.id !== ref.id || isSubagent(meta.source)) return;
			// Scheduled runs and results you have already read do not need you.
			if (status === "done" && (read.has(ref.id) || scheduled.has(ref.id.toLowerCase()))) status = "idle";
			// updated_at changes even when an old chat is merely reloaded by the app.
			const activityMs = activity.get(ref.id) || meta.recency_ms;
			if (ref.desktop && rollout && status === "working" && activityMs) {
				try {
					if (await waitingForEdge(rollout, ref.id, activityMs)) status = "waiting";
				} catch { /* A missing or rotating segment must not hide the running task. */ }
			}
			result.set(ref.id, { id: ref.id, cwd: meta.cwd, title: meta.title, status,
				...(activityMs ? { activityMs } : {}), ...(unread.has(ref.id) ? { unread: true } : {}) });
		}));
	}));
	return result;
}

export function codexTaskUrl(threadId: string): string {
	if (!UUID.test(threadId)) throw new Error("Invalid Codex task ID");
	return `codex://threads/${threadId}`;
}
