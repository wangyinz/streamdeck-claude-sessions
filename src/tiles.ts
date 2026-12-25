import type { Session, SessionStatus } from "./sessions";

export type TileSettings = {
	tileMode?: "auto" | "summary" | "session";
	summaryTap?: "auto" | "next" | "waiting" | "deck" | "back" | "none";
	summaryRows?: string[];
	sessionRows?: string[];
};

export const summaryFields = {
	"{total} sessions": "Total sessions", "{working} working": "Working", "{waiting} waiting": "Waiting",
	"{done} done · {idle} idle": "Done + idle", "{done} done": "Done",
	"{idle} idle": "Idle", "{claude} Claude": "Claude Code", "{codex} Codex": "All Codex",
	"{cli} CLI": "Codex CLI", "{app} app": "Codex desktop", "{projects} projects": "Projects",
	"{slow} slow MCP": "Slow MCP sessions", "{hidden} hidden": "Off this page", "Page {page}/{pages}": "Page number", "": "Hide line",
};
export const sessionFields = {
	"{agent}": "Agent", "{project}": "Project", "{title}": "Session title", "{status}": "Status",
	"{activity}": "Status + slow MCP", "{provider}": "Provider", "{source}": "CLI or desktop", "PID {pid}": "Process ID", "{terminal}": "Terminal",
	"{thread}": "Short thread ID", "#{index} / {total}": "Session number", "": "Hide line",
};

export function rowsFor(settings: TileSettings, summary: boolean): string[] {
	const raw = summary ? settings.summaryRows : settings.sessionRows;
	const defaults = Object.keys(summary ? summaryFields : sessionFields).slice(0, 4);
	const rows = defaults.map((fallback, i) =>
		Array.isArray(raw) && typeof raw[i] === "string" ? raw[i].slice(0, 100) : fallback);
	return rows.some(row => row.trim()) ? rows : defaults;
}

/** An explicit summary replaces the implicit first one. Only session tiles consume a slot. */
export function layout(settings: TileSettings[], total: number, requestedPage = 0) {
	const hasSummary = settings.some(s => s.tileMode === "summary");
	const summaries = settings.map((s, i) => s.tileMode === "summary" || (i === 0 && !hasSummary && s.tileMode !== "session"));
	const capacity = summaries.filter(summary => !summary).length;
	const pages = capacity ? Math.max(1, Math.ceil(total / capacity)) : 1;
	const page = requestedPage < pages ? requestedPage : 0;
	let index = page * capacity;
	return {
		page, pages, hidden: total - Math.min(capacity, total - index),
		slots: summaries.map(summary => summary ? null : index++),
	};
}

const colors: Record<SessionStatus, string> = { working: "#f5a623", waiting: "#2ec27e", done: "#86b7ee", idle: "#909db1" };
const labels: Record<SessionStatus, string> = { working: "working", waiting: "waiting", done: "done", idle: "idle" };
type Line = { text: string; color: string };

function format(rows: string[], values: Record<string, string | number>, accents: Record<string, string>): Line[] {
	return rows.flatMap(row => {
		const text = row.replace(/\{([a-z]+)\}/gi, (token, name) =>
			Object.hasOwn(values, name) ? String(values[name]) : token).trim();
		return text ? [{ text, color: accents[row.match(/\{([a-z]+)\}/)?.[1] ?? ""] ?? "#f2f6fc" }] : [];
	});
}

export function renderSummary(sessions: Session[], settings: TileSettings, plan: ReturnType<typeof layout>, updatedAt?: Date): string {
	const count = (status: SessionStatus) => sessions.filter(s => s.status === status).length;
	const working = count("working"), waiting = count("waiting");
	const claude = sessions.filter(s => s.provider === "claude").length;
	const app = sessions.filter(s => s.source === "desktop").length;
	const values = {
		slow: sessions.filter(s => s.status === "working" && s.slowMcp).length,
		total: sessions.length, working, waiting, done: count("done"), idle: count("idle"), claude, app,
		codex: sessions.length - claude, cli: sessions.length - claude - app,
		projects: new Set(sessions.map(s => s.cwd || s.project)).size,
		hidden: plan.hidden, page: plan.page + 1, pages: plan.pages,
	};
	const accent = waiting ? colors.waiting : working ? colors.working : colors.idle;
	const footer = updatedAt && new Intl.DateTimeFormat(undefined, {
		hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
	}).format(updatedAt);
	return card(format(rowsFor(settings, true), values, colors), accent, 0, footer && `Updated ${footer}`);
}

export function renderSession(s: Session | undefined, settings: TileSettings, index: number, total: number): string {
	if (!s) return card([{ text: "empty", color: "#647286" }], "#263344", -1);
	const agent = s.provider === "claude" ? "CLAUDE" : s.source === "desktop" ? "CODEX APP" : "CODEX CLI";
	const status = s.status === "working" && s.backgroundQuestion ? "working ?" : labels[s.status];
	const values = {
		agent, provider: s.provider === "claude" ? "Claude" : "Codex", source: s.source === "desktop" ? "App" : "CLI",
		project: s.project, title: s.detail || (s.pid ? `pid ${s.pid}` : s.project), status, pid: s.pid || "",
		activity: s.status === "working" && s.slowMcp && !s.backgroundQuestion ? "slow MCP" : status,
		thread: s.threadId?.slice(0, 8) ?? "—", terminal: s.tty.replace(/^\/dev\//, "") || "—", index: index + 1, total,
	};
	const accents = { agent: s.provider === "claude" ? "#efb998" : "#8ee3ce", status: colors[s.status], activity: colors[s.status], title: "#c5d4e9" };
	const lines = format(rowsFor(settings, false), values, accents);
	return card(lines, colors[s.status], lines.length > 1 ? 1 : 0);
}

export function renderConnection(state: "offline" | "reconnecting" | "scanFailed"): string {
	const accent = "#f87171";
	const text = { offline: "Offline", reconnecting: "Reconnecting", scanFailed: "Scan failed" }[state];
	return card([{ text, color: accent }], accent, 0);
}

function card(lines: Line[], accent: string, emphasis: number, footer?: string): string {
	// Only visible, populated rows share the height below the status bar.
	const count = lines.length;
	const content = lines.map(({ text, color }, i) => {
		const primary = i === emphasis;
		const maxSize = emphasis < 0 ? 23 : (primary ? 100 : 80) / count;
		const fitted = fit(text, maxSize, count);
		const y = 10 + (i + 0.5) * (footer ? 111 : 130) / count + fitted.size * 0.34;
		return `<text transform="translate(72 ${y}) scale(${fitted.scale} 1)" font-size="${fitted.size}" font-weight="${primary ? 700 : 600}" fill="${color}">${fitted.text}</text>`;
	});
	return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144" font-family="Arial,Helvetica,sans-serif" text-anchor="middle">
<rect width="144" height="144" rx="14" fill="#0e1726"/><rect width="144" height="8" fill="${accent}"/>${content.join("")}${footer
		? `<text x="72" y="138" font-size="12" fill="#aab7cb">${footer}</text>` : ""}</svg>`;
}

/** Estimate bold glyph widths in ems. Reserve full space for CJK and the ellipsis. */
function fit(text: string, maxSize: number, count: number) {
	const chars = Array.from(text.replace(/[\x00-\x1f]/g, " "));
	const width = (c: string) => /[ilI .,:/]/.test(c) ? 0.3 : /[MW@m%]|[^\x00-\xff]/.test(c) ? 1
		: /[A-Zw&]/.test(c) ? 0.74 : /[0-9]/.test(c) ? 0.56 : 0.6;
	let units = chars.reduce((sum, c) => sum + width(c), 0);
	// Keep the same amount of text when hiding rows. Truncate only at the minimum font size.
	if (units * 16 > 130) {
		while (chars.length && (units + 1) * 16 > 130) units -= width(chars.pop()!);
		chars.push("…");
		units += 1;
	}
	// With spare height, allow a slightly condensed face even for width-limited labels.
	const minScale = 1 - (4 - count) * 0.06;
	const size = Math.floor(Math.min(maxSize, 130 / (units * minScale)));
	const scale = Math.min(1, 130 / (units * size));
	return { size, scale, text: chars.join("").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") };
}
