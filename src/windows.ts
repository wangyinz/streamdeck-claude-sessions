import { applyDesktopApprovals } from "./approvals";
import { scanWsl } from "./wsl";
import { execFile } from "node:child_process";
import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { codexTaskUrl, readCodexThreads, type CodexThread } from "./codex";
import { visibleSessions, cleanTabName, detailFromArgs, detectAgents, needsAction, statusFromTab, UUID, type Proc, type Session, type SessionStatus } from "./sessions";

const exec = promisify(execFile);
const system = process.env.SystemRoot || "C:\\Windows";
const powershell = win32.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const helper = fileURLToPath(new URL("../windows/", import.meta.url));
const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");

export type WinProcess = {
	pid: number; ppid: number; name: string; start: string; command: string | null;
	visible: boolean; title: string | null;
};
type Owner = { pid: number; id: string };
type ClaudeInfo = { cwd?: string; name?: string; status?: SessionStatus; sessionId?: string };

async function claudeInfo(pid: number): Promise<ClaudeInfo> {
	const home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
	try {
		const file = await open(join(home, "sessions", `${pid}.json`), "r");
		try {
			const bytes = Buffer.alloc(16384);
			const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
			const data = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
			if (data.pid !== pid) return {};
			return {
				cwd: typeof data.cwd === "string" ? data.cwd : undefined,
				name: typeof data.name === "string" ? data.name : undefined,
				sessionId: typeof data.sessionId === "string" && UUID.test(data.sessionId) ? data.sessionId : undefined,
				status: ["working", "waiting", "done", "idle"].includes(data.status) ? data.status : undefined,
			};
		} finally { await file.close(); }
	} catch { return {}; }
}

// Normalize only executable/script names so Windows paths and quoted labels survive parsing.
function commandLine(row: WinProcess): string {
	if (!row.command || !/^(node|bun|claude|codex)\.exe$/i.test(row.name)) return "";
	const tool = row.name.toLowerCase().slice(0, -4);
	const args = row.command.replace(/^\s*(?:"[^"]+"|\S+)\s*/, "");
	if (tool === "node" || tool === "bun") {
		return tool + " " + args.replace(/^("[^"]+"|\S+)/, token => token.replaceAll("\\", "/"));
	}
	return tool + " " + args;
}

function ancestors(pid: number, processes: Map<number, WinProcess>): WinProcess[] {
	const chain: WinProcess[] = [];
	let row = processes.get(pid);
	while (row && chain.length < 24 && !chain.includes(row)) {
		chain.push(row);
		const parent = processes.get(row.ppid);
		if (parent?.start && row.start && parent.start > row.start) break;
		row = parent;
	}
	return chain;
}

export async function windowsSessions(rows: WinProcess[], owners: Owner[], threads: Map<string, CodexThread>, info = claudeInfo): Promise<Session[]> {
	const processes = new Map(rows.map(row => [row.pid, row]));
	const procs = new Map<number, Proc>();
	const desktop = new Set<number>();
	for (const row of rows) {
		const args = commandLine(row);
		if (!args) continue;
		const chain = ancestors(row.pid, processes);
		const inApp = chain.slice(1).some(p => /^(codex|chatgpt)\.exe$/i.test(p.name));
		const appPath = /[\\/](?:app[\\/])?resources[\\/](?:codex-cli[\\/])?codex\.exe/i.test(row.command ?? "");
		if (/^codex\s.*\bapp-server\b/.test(args) && (inApp || appPath)) {
			desktop.add(row.pid);
			continue;
		}
		// Electron and the CLI can both be named Codex.exe.
		if (/^codex\s/.test(args) && (inApp || /[\\/]app[\\/]codex\.exe/i.test(row.command ?? "") || /--type=/.test(args))) continue;
		procs.set(row.pid, { ...row, args, tty: "win" });
	}
	const result: Session[] = [];
	const used = new Set<string>();
	for (const { proc, provider } of detectAgents(procs)) {
		const row = processes.get(proc.pid)!;
		const window = ancestors(proc.pid, processes).find(p => p.visible);
		const metadata = provider === "claude" ? await info(row.pid) : {};
		const ref = provider === "codex" ? owners.find(o => o.pid === row.pid && threads.has(o.id)) : undefined;
		const thread = ref && threads.get(ref.id);
		if (thread) used.add(thread.id);
		const cd = proc.args.match(/(?:^|\s)(?:-C|--cd)(?:\s+|=)(?:"([^"]+)"|(\S+))/);
		const cwd = thread?.cwd || metadata.cwd || cd?.[1] || cd?.[2] || "";
		const threadId = thread?.id ?? metadata.sessionId;
		result.push({
			id: `${provider}:cli:${row.pid}:${row.start}:${threadId ?? ""}`, provider, source: "cli", pid: row.pid,
			windowPid: window?.pid, tty: window?.name.replace(/\.exe$/i, "") ?? "", cwd,
			project: win32.basename(cwd) || provider,
			detail: thread?.title || metadata.name || detailFromArgs(proc.args, provider),
			status: thread?.status ?? metadata.status ?? "idle", inferredWait: thread?.inferredWait, backgroundQuestion: thread?.backgroundQuestion, threadId, activityMs: thread?.activityMs,
		});
	}
	// A foreground Windows Terminal title belongs to one tab. Never apply it to several sessions.
	const shared = new Set(result.filter(s => result.some(other => other !== s && other.windowPid === s.windowPid)).map(s => s.windowPid));
	for (const session of result) {
		const win = session.windowPid && processes.get(session.windowPid);
		if (!win || shared.has(session.windowPid)) {
			session.windowPid = undefined;
			continue;
		}
		const tab = { name: win.title || "", processing: false };
		const status = statusFromTab(tab, session.provider);
		if (needsAction(tab)) session.inferredWait = false;
		if (needsAction(tab) || status !== "idle" && session.status === "idle") session.status = status;
		if (!session.detail && !needsAction(tab)) session.detail = cleanTabName(tab.name);
	}
	for (const { pid, id } of owners) {
		const thread = threads.get(id);
		if (!thread || used.has(id) || !desktop.has(pid)) continue;
		used.add(id);
		result.push({
			id: `codex:desktop:${id}`, provider: "codex", source: "desktop", pid,
			tty: "", cwd: thread.cwd, project: win32.basename(thread.cwd) || "codex", detail: thread.title,
			status: thread.status ?? "idle", inferredWait: thread.inferredWait, backgroundQuestion: thread.backgroundQuestion, threadId: id, activityMs: thread.activityMs, unread: thread.unread,
		});
	}
	return visibleSessions(result);
}

const psArgs = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"];
async function scanNativeWindows(report: (message: string) => void) {
	const script = await readFile(join(helper, "scan.ps1"), "utf8");
	const { stdout, stderr } = await exec(powershell, [...psArgs, script], {
		windowsHide: true, timeout: 7000, maxBuffer: 8 * 1024 * 1024,
		env: { ...process.env, SD_HELPER_DIR: helper, CODEX_HOME: codexHome },
	});
	if (stderr) report("Windows could not read some process metadata");
	const { processes, owners } = JSON.parse(stdout.trim()) as { processes: WinProcess[]; owners: Owner[] };
	const refs = owners.filter(o => UUID.test(o.id) && processes.some(p => p.pid === o.pid && /^codex\.exe$/i.test(p.name)))
		.map(o => ({ id: o.id, home: codexHome }));
	const threads = await readCodexThreads(refs, report);
	return { processes, sessions: await windowsSessions(processes, owners, threads) };
}

export async function scanWindows(report: (message: string) => void): Promise<Session[]> {
	const [{ processes, sessions }, wsl] = await Promise.all([
		scanNativeWindows(report).catch(() => { report("Native Windows session scan unavailable"); return { processes: [], sessions: [] }; }),
		scanWsl(system, helper, report).catch(() => { report("WSL Codex desktop scan unavailable"); return []; }),
	]);
	return mergeWindowsSessions(sessions, wsl, processes);
}

/** WSL task IDs live in the Windows desktop UI, but their Linux PIDs do not. */
export async function mergeWindowsSessions(native: Session[], wsl: Session[], processes: WinProcess[], roots?: string[]): Promise<Session[]> {
	const merged = new Map(native.map(s => [s.id, s]));
	for (const task of wsl) {
		const existing = merged.get(task.id);
		if (!existing) merged.set(task.id, task);
		else if (existing.status === "working" && task.status === "waiting" && (task.activityMs ?? 0) >= (existing.activityMs ?? 0)) {
			existing.status = task.status;
			existing.inferredWait = task.inferredWait;
		}
	}
	const sessions = [...merged.values()];
	const hosts = processes.filter(p => /^(codex|chatgpt)\.exe$/i.test(p.name)).map(p => p.pid);
	await applyDesktopApprovals(sessions, new Map(processes.map(p => [p.pid, p.ppid])), Date.now(), roots, hosts);
	return visibleSessions(sessions);
}

export async function focusWindows(session: Session): Promise<boolean> {
	if (session.source === "desktop" && session.threadId) {
		const uri = codexTaskUrl(session.threadId);
		await exec(powershell, [...psArgs, "$ErrorActionPreference='Stop'; Start-Process -FilePath $env:SD_TASK_URL"], {
			env: { ...process.env, SD_TASK_URL: uri }, windowsHide: true, timeout: 3000,
		});
		return true;
	}
	if (!session.windowPid || !Number.isSafeInteger(session.windowPid) || session.windowPid < 1) return false;
	const { stdout } = await exec(powershell, [...psArgs, "(New-Object -ComObject WScript.Shell).AppActivate([int]$env:SD_WINDOW_PID)"], {
		env: { ...process.env, SD_WINDOW_PID: String(session.windowPid) }, windowsHide: true, timeout: 3000,
	});
	return stdout.trim() === "True";
}
