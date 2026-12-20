import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { promisify } from "node:util";
import { PENDING_QUESTIONS, backgroundQuestion, type PendingQuestion } from "./questions";
import { mcpWait } from "./mcp";
import { rolloutStatus } from "./codex";
import { UUID, type Session } from "./sessions";

const exec = promisify(execFile);

type Task = {
	id?: string; cwd?: string; title?: string; activityMs?: number;
	unread?: boolean; records?: unknown[]; pendingQuestion?: PendingQuestion;
};

export function runningDistros(raw: Buffer): string[] {
	// wsl.exe writes UTF-16LE on many Windows builds, including when stdout is redirected.
	const text = (raw[0] === 0xff && raw[1] === 0xfe) || raw.includes(0)
		? raw.toString("utf16le") : raw.toString("utf8");
	return [...new Set(text.replace(/^\uFEFF/, "").split(/\r?\n/).map(line => line.trim())
		.filter(name => name && name.length <= 128 && !name.startsWith("-") && !/[\x00-\x1f]/.test(name)
			&& !/^docker-desktop(?:-data)?$/i.test(name)))].slice(0, 8);
}

export function wslSessions(tasks: Task[], now = Date.now()): Session[] {
	return tasks.flatMap(task => {
		if (!task || typeof task.id !== "string" || !UUID.test(task.id) || typeof task.cwd !== "string") return [];
		const threadId = task.id.toLowerCase();
		const records = Array.isArray(task.records) ? task.records : [];
		const activityMs = typeof task.activityMs === "number" ? task.activityMs : undefined;
		const status = rolloutStatus(records) ?? (task.pendingQuestion ? "working" : "idle");
		const background = task.pendingQuestion && backgroundQuestion(task.pendingQuestion, now);
		const wait = status !== "working" ? undefined : task.pendingQuestion && !background
			? "prompt" : mcpWait(records, activityMs, now);
		const waiting = wait === "prompt" || wait === "inferred";
		return [{
			id: `codex:desktop:${threadId}`, provider: "codex", source: "desktop", pid: 0, tty: "", threadId,
			cwd: task.cwd, project: posix.basename(task.cwd) || "codex", detail: task.title || "",
			status: waiting ? "waiting" : status === "done" && task.unread === false ? "idle" : status,
			backgroundQuestion: status === "working" && !waiting && (background || wait === "background"),
			inferredWait: wait === "inferred", activityMs,
			unread: task.unread === true,
		}];
	});
}

export async function scanWsl(system: string, helper: string, report: (message: string) => void): Promise<Session[]> {
	const wsl = win32.join(system, "System32", "wsl.exe");
	const options = { windowsHide: true, timeout: 4500, maxBuffer: 2 * 1024 * 1024 };
	let distros: string[];
	try {
		const { stdout } = await exec(wsl, ["--list", "--running", "--quiet"], { ...options, encoding: "buffer" });
		distros = runningDistros(stdout);
	} catch { return []; } // WSL is optional.
	if (!distros.length) return [];
	const script = await readFile(win32.join(helper, "scan-wsl.py"), "utf8");
	return (await Promise.all(distros.map(async distro => {
		try {
			const { stdout } = await exec(wsl, ["--distribution", distro, "--exec", "/usr/bin/python3", "-I", "-c", script, PENDING_QUESTIONS], options);
			const tasks: unknown = JSON.parse(stdout.trim());
			return Array.isArray(tasks) ? wslSessions(tasks.slice(0, 32)) : [];
		} catch {
			report("WSL Codex desktop metadata unavailable");
			return [];
		}
	}))).flat();
}
