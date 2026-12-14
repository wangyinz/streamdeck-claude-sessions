import streamDeck, { action, KeyAction, KeyDownEvent, SingletonAction, type WillAppearEvent, type WillDisappearEvent, type DidReceiveSettingsEvent } from "@elgato/streamdeck";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { codexTaskUrl } from "../codex";
import type { Session } from "../sessions";
import { layout, renderSession, renderSummary, type TileSettings } from "../tiles";
import { focusWindows } from "../windows";
import { createScanner, getItermSessions } from "../scanner";

const exec = promisify(execFile);
const pexec = (file: string, args: string[]) => exec(file, args, { timeout: 3000, maxBuffer: 8 * 1024 * 1024 });

// Absolute paths — Stream Deck runs the plugin with a minimal PATH.
const OSASCRIPT = "/usr/bin/osascript";
const OPEN = "/usr/bin/open";
const scanSessions = createScanner((message) => streamDeck.logger.debug(message));

/** How often the keys are refreshed from the live process list. */
const REFRESH_MS = 2000;

/** Name of the bundled profile we open from a lone status key. Must match manifest Profiles[].Name. */
const DECK_PROFILE = "Claude Sessions";

type Binding = { kind: "session"; session?: Session } | { kind: "summary"; tap: TileSettings["summaryTap"]; pages: number; waiting?: Session };

@action({ UUID: "com.salikov.claude-sessions.slot" })
export class SessionSlot extends SingletonAction {
	private timer?: ReturnType<typeof setInterval>;
	private debounce?: ReturnType<typeof setTimeout>;
	private refreshing = false;
	private dirty = false;
	private settings = new Map<string, TileSettings>();
	private displayed = new Map<string, Binding>();
	private pages = new Map<string, number>();

	override onWillAppear(ev: WillAppearEvent): void {
		this.ensureTimer();
		this.remember(ev);
	}

	override onDidReceiveSettings(ev: DidReceiveSettingsEvent): void {
		this.remember(ev);
	}

	private remember(ev: WillAppearEvent | DidReceiveSettingsEvent): void {
		this.settings.set(ev.action.id, ev.payload.settings);
		this.pages.delete(ev.action.device.id);
		this.scheduleRefresh();
	}

	override onWillDisappear(ev: WillDisappearEvent): void {
		this.settings.delete(ev.action.id);
		this.displayed.delete(ev.action.id);
		this.pages.delete(ev.action.device.id);
		this.scheduleRefresh();
	}

	private scheduleRefresh(): void {
		clearTimeout(this.debounce);
		this.debounce = setTimeout(() => void this.refresh(), 130);
	}

	override async onKeyDown(ev: KeyDownEvent): Promise<void> {
		const device = ev.action.device;
		const keys = keysByDevice(this.actions).get(device.id) ?? [];
		const i = keys.findIndex(k => k.id === ev.action.id);
		if (i < 0) return;
		const binding = this.displayed.get(ev.action.id);
		let target: Session | undefined;
		if (binding?.kind === "session") {
			target = binding.session;
		} else {
			// A profile can receive input before its first scan. Never guess a session by position.
			const config = keys.map(key => this.settings.get(key.id) ?? {});
			if (!binding && layout(config, 0).slots[i] !== null) return ev.action.showAlert();
			let tap = binding?.tap ?? config[i].summaryTap;
			if (!tap || tap === "auto") {
				tap = device.name === "HubDeck" ? ((binding?.pages ?? 1) > 1 ? "next" : "waiting")
					: keys.length === 1 ? "deck" : "back";
			}
			if (tap === "none") return;
			if (tap === "deck" || tap === "back") return switchProfile(ev.action, tap === "deck" ? DECK_PROFILE : undefined);
			if (tap === "next") {
				this.pages.set(device.id, ((this.pages.get(device.id) ?? 0) + 1) % (binding?.pages ?? 1));
				return this.refresh();
			}
			target = binding?.waiting;
		}
		if (!target) return ev.action.showAlert();
		try {
			const live = (await scanSessions()).find(s => s.id === target.id);
			if (!live || (binding?.kind === "summary" && live.status !== "waiting")) return ev.action.showAlert();
			if (process.platform === "win32") {
				if (!await focusWindows(live)) await ev.action.showAlert();
			} else if (live.source === "desktop" && live.threadId) {
				await pexec(OPEN, [codexTaskUrl(live.threadId)]);
			} else if (!await focusTty(live.tty)) await ev.action.showAlert();
		} catch (err) {
			streamDeck.logger.error(`focus failed: ${err}`);
			await ev.action.showAlert();
		}
	}

	/** The property inspector polls for status (version is read by the PI from its connection info). */
	override async onSendToPlugin(ev?: { action: { id: string } }): Promise<void> {
		const status = await pluginStatus();
		const binding = ev && this.displayed.get(ev.action.id);
		await streamDeck.ui.sendToPropertyInspector(binding ? { ...status, summary: binding.kind === "summary" } : status);
	}

	private ensureTimer(): void {
		if (this.timer) return;
		this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
	}

	private async refresh(): Promise<void> {
		if (this.refreshing) { this.dirty = true; return; }
		this.refreshing = true;
		try { await this.refreshKeys(); }
		finally {
			this.refreshing = false;
			if (this.dirty) { this.dirty = false; this.scheduleRefresh(); }
		}
	}

	private async refreshKeys(): Promise<void> {
		// Group this action's visible keys by device, each sorted into reading order.
		if (!keysByDevice(this.actions).size) return; // not shown anywhere — skip the scan entirely

		let sessions: Session[] = [];
		try {
			sessions = await scanSessions();
		} catch (err) {
			streamDeck.logger.error(`scan failed: ${err}`);
		}

		// Use current settings and key order even if the user edited them during the scan.
		for (const [device, keys] of keysByDevice(this.actions)) {
			const configs = keys.map(k => this.settings.get(k.id) ?? {});
			const plan = layout(configs, sessions.length, this.pages.get(device));
			this.pages.set(device, plan.page);
			for (const [i, key] of keys.entries()) {
				const slot = plan.slots[i], config = configs[i];
				const svg = slot === null ? renderSummary(sessions, config, plan)
					: renderSession(sessions[slot], config, slot, sessions.length);
				try {
					await key.setTitle("");
					await key.setImage(toDataUri(svg));
					this.displayed.set(key.id, slot === null
						? { kind: "summary", tap: config.summaryTap, pages: plan.pages, waiting: sessions.find(s => s.status === "waiting") }
						: { kind: "session", session: sessions[slot] });
				} catch (err) {
					streamDeck.logger.error(`setImage failed (key ${i}): ${err}`);
				}
			}
		}
	}
}

/** Switch the device's profile (to {@link profile}, or back to the previous one when undefined). */
async function switchProfile(action: { device: { id: string }; showAlert(): Promise<void> }, profile?: string): Promise<void> {
	try {
		await streamDeck.profiles.switchToProfile(action.device.id, profile);
	} catch (err) {
		streamDeck.logger.error(`switchToProfile(${profile ?? "previous"}) failed: ${err}`);
		await action.showAlert();
	}
}

/** Stream Deck's setImage is most reliable with a base64-encoded data URI. */
function toDataUri(svg: string): string {
	return `data:image/svg+xml;base64,${Buffer.from(svg, "utf-8").toString("base64")}`;
}

/** This action's visible keys, grouped by device id, each sorted by row then column (reading order). */
function keysByDevice(actions: Iterable<{ isKey(): boolean }>): Map<string, KeyAction[]> {
	const groups = new Map<string, KeyAction[]>();
	for (const a of actions) {
		if (!a.isKey()) continue;
		const key = a as unknown as KeyAction;
		const c = key.coordinates;
		if (!c) continue; // e.g. part of a multi-action
		const list = groups.get(key.device.id) ?? [];
		list.push(key);
		groups.set(key.device.id, list);
	}
	for (const list of groups.values()) {
		list.sort((x, y) => x.coordinates!.row - y.coordinates!.row || x.coordinates!.column - y.coordinates!.column);
	}
	return groups;
}

/** The PI only needs iTerm2 automation when CLI sessions are present. */
async function pluginStatus(): Promise<{ sessions: number; claude: number; codexCli: number; codexDesktop: number; itermOk: boolean; error?: string }> {
	try {
		const sessions = await scanSessions();
		const cli = process.platform === "win32" ? [] : sessions.filter((s) => s.source === "cli");
		const iterm = cli.length ? await getItermSessions() : new Map();
		return {
			sessions: sessions.length,
			claude: sessions.filter((s) => s.provider === "claude").length,
			codexCli: sessions.filter((s) => s.provider === "codex" && s.source === "cli").length,
			codexDesktop: sessions.filter((s) => s.source === "desktop").length,
			itermOk: !cli.length || cli.every((s) => iterm.has(s.tty)),
		};
	} catch {
		return { sessions: 0, claude: 0, codexCli: 0, codexDesktop: 0, itermOk: false, error: "Session scan failed; check plugin logs." };
	}
}

/** Bring the iTerm2 window/tab/session whose tty matches to the front. Returns false if not found. */
async function focusTty(tty: string): Promise<boolean> {
	const script = `on run argv
	set targetTTY to item 1 of argv
	tell application "iTerm2"
		repeat with w in windows
			repeat with t in tabs of w
				repeat with s in sessions of t
					if (tty of s) is targetTTY then
						tell t to select
						tell s to select
						try
							set index of w to 1
						end try
						try
							set frontmost of w to true
						end try
						activate
						return "ok"
					end if
				end repeat
			end repeat
		end repeat
	end tell
	return "notfound"
end run`;
	const { stdout } = await pexec(OSASCRIPT, ["-e", script, tty]);
	return stdout.trim() === "ok";
}
