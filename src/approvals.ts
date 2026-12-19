import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { UUID, type Session } from "./sessions";

// The desktop UI and its app-server manager write separate logs under the same launch UUID.
// Match structured headers only: tool output or a command asking for escalation is not an approval.
type Event = { at: number; key: string; thread?: string };
const MAX_AGE = 6 * 60 * 60 * 1000;
const MAX_BYTES = 512 * 1024;

export function approvalEvent(line: string, instance: string): Event | undefined {
	const header = /^(\d{4}-\d\d-\d\dT\S+Z) info (.*)$/.exec(line);
	if (!header) return;
	const at = Date.parse(header[1]);
	if (!Number.isFinite(at)) return;
	const msg = header[2];
	const response = /^\[host-app-server-manager\] Sending server response id=(\d+) method=(?:item\/(commandExecution|fileChange|permissions)\/requestApproval|mcpServer\/elicitation\/request)(?:\s|$)/.exec(msg);
	if (response) return { at, key: instance + ":" + (response[2] ?? "elicitation") + ":" + response[1] };
	const request = /^(?:\[electron-message-handler\] )?\[desktop-notifications\] received approval conversationId=(\S+) kind=(commandExecution|fileChange|permissions|mcpElicitation|elicitation) (?:.*? )?requestId=(\d+)(?:\s|$)/.exec(msg);
	if (request && UUID.test(request[1])) {
		const kind = request[2] === "mcpElicitation" ? "elicitation" : request[2];
		return { at, key: instance + ":" + kind + ":" + request[3], thread: request[1] };
	}
}

/** A reply can arrive in another file. A late flush must not reopen a resolved request. */
export function pendingApprovals(events: Event[], now: number): Map<string, number> {
	const latest = new Map<string, Event>();
	for (const event of events) {
		if (event.at < now - MAX_AGE || event.at > now) continue;
		const prev = latest.get(event.key);
		if (!prev || prev.at < event.at || (prev.at === event.at && !event.thread)) latest.set(event.key, event);
	}
	const pending = new Map<string, number>();
	for (const { thread, at } of latest.values()) {
		if (thread) pending.set(thread, Math.max(pending.get(thread) ?? 0, at));
	}
	return pending;
}

function logRoots() {
	if (process.platform === "darwin") return [join(homedir(), "Library", "Logs", "com.openai.codex")];
	const local = process.env.LOCALAPPDATA;
	if (!local) return [];
	return [
		join(local, "Codex", "Logs"),
		join(local, "Packages", "OpenAI.Codex_2p2nqsd0c76g0", "LocalCache", "Local", "Codex", "Logs"),
	];
}

type Log = { path: string; instance: string; pid: number };
async function logFiles(root: string, stamp: number): Promise<Log[]> {
	const folder = join(root, ...new Date(stamp).toISOString().slice(0, 10).split("-"));
	try {
		return (await readdir(folder, { withFileTypes: true })).flatMap(entry => {
			const m = /^codex-desktop-([a-f0-9-]{36})-(\d+)-t0-i\d+-\d+-\d+\.log$/i.exec(entry.name);
			if (!m || !entry.isFile() || !UUID.test(m[1])) return [];
			return [{ path: join(folder, entry.name), instance: m[1], pid: Number(m[2]) }];
		});
	} catch { return []; }
}

type Cursor = { ino: number; offset: number; events: Event[] };
const cursors = new Map<string, Cursor>();

// Keep only timestamps and identifiers. Reread incomplete trailing records on the next poll.
async function readEvents({ path, instance }: Log, now: number): Promise<Event[]> {
	const file = await open(path, "r");
	try {
		const { ino, size } = await file.stat();
		const cached = cursors.get(path);
		const cursor = cached && cached.ino === ino && cached.offset <= size
			? cached : { ino, offset: 0, events: [] };
		const start = Math.max(cursor.offset, size - MAX_BYTES);
		const events = cursor.events.filter(e => e.at >= now - MAX_AGE);
		if (size > start) {
			const buf = Buffer.alloc(size - start);
			const { bytesRead } = await file.read(buf, 0, buf.length, start);
			const end = buf.subarray(0, bytesRead).lastIndexOf(10) + 1;
			const lines = buf.toString("utf8", 0, end).split(/\r?\n/);
			if (start > cursor.offset) lines.shift();
			for (const line of lines) {
				const event = approvalEvent(line, instance);
				if (event && event.at >= now - MAX_AGE) events.push(event);
			}
			cursor.offset = start + end;
		}
		cursor.events = events.slice(-512);
		cursors.set(path, cursor);
		return cursor.events;
	} finally { await file.close(); }
}

/** Decorate only the active desktop turn whose app-server parent owns this log set. */
export async function applyDesktopApprovals(sessions: Session[], parents: Map<number, number>, now = Date.now(), roots = logRoots(), wslHosts: number[] = []): Promise<void> {
	const running = sessions.filter(s => s.source === "desktop" && s.provider === "codex" && (s.status === "working" || s.inferredWait) && s.threadId);
	if (!running.length) { cursors.clear(); return; }
	const dates = [now, now - 86400000];
	const logs = (await Promise.all(roots.flatMap(root => dates.map(day => logFiles(root, day))))).flat();
	const instances = new Map<number, string>();
	for (const log of logs) {
		// Today's logs are listed first. Ignore previous launches if the OS reused a PID.
		if (!instances.has(log.pid)) instances.set(log.pid, log.instance);
	}
	const wslInstances = new Set(wslHosts.map(pid => instances.get(pid)).filter((id): id is string => !!id));
	const live = new Set(running.map(s => instances.get(parents.get(s.pid) ?? -1)));
	if (running.some(s => s.pid === 0)) for (const id of wslInstances) live.add(id);
	const files = logs.filter(f => live.has(f.instance)).slice(0, 16);
	const paths = new Set(files.map(f => f.path));
	for (const path of cursors.keys()) if (!paths.has(path)) cursors.delete(path);
	const events = await Promise.all(files.map(f => readEvents(f, now).catch(() => undefined)));
	if (events.some(e => !e)) return; // log rotation or inaccessible response file: fall back to normal status
	const byInstance = new Map<string, Map<string, number>>();
	for (const instance of live) {
		if (!instance) continue;
		const matching = files.flatMap((f, i) => f.instance === instance ? events[i]! : []);
		byInstance.set(instance, pendingApprovals(matching, now));
	}
	for (const session of running) {
		const parent = instances.get(parents.get(session.pid) ?? -1);
		// Match by exact thread ID within a live Windows launch; never compare WSL and host PIDs.
		for (const instance of session.pid === 0 ? wslInstances : [parent]) {
			const since = instance && byInstance.get(instance)?.get(session.threadId!);
			if (since && since >= (session.activityMs ?? 0)) {
				session.status = "waiting";
				session.inferredWait = false;
				break;
			}
		}
	}
}
