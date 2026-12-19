import streamDeck, { action, KeyAction, KeyDownEvent, SingletonAction, type WillAppearEvent, type WillDisappearEvent, type DidReceiveSettingsEvent } from "@elgato/streamdeck";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { codexTaskUrl } from "../codex";
import type { Session } from "../sessions";
import { layout, renderConnection, renderSession, renderSummary, type TileSettings } from "../tiles";
import { focusWindows } from "../windows";
import { createScanner, getItermSessions } from "../scanner";

const exec = promisify(execFile);
const pexec = (file: string, args: string[]) => exec(file, args, { timeout: 3000, maxBuffer: 8 * 1024 * 1024 });

// Absolute paths — Stream Deck runs the plugin with a minimal PATH.
const OSASCRIPT = "/usr/bin/osascript";
const OPEN = "/usr/bin/open";
const newScanner = () => createScanner((message) => streamDeck.logger.debug(message));

/** How often the keys are refreshed from the live process list. */
const REFRESH_MS = 2000;

/** Name of the bundled profile we open from a lone status key. Must match manifest Profiles[].Name. */
const DECK_PROFILE = "Claude Sessions";

type Binding = { kind: "session"; session?: Session } | { kind: "summary"; tap: TileSettings["summaryTap"]; pages: number; waiting?: Session };

@action({ UUID: "com.salikov.claude-sessions.slot" })
export class SessionSlot extends SingletonAction {
	private timer?: ReturnType<typeof setInterval>;
	private debounce?: ReturnType<typeof setTimeout>;
	private generation = 0;
	private refreshing?: number;
	private connection: "online" | "offline" | "reconnecting" | "scanFailed" = "online";
	private scanSessions = newScanner();
	private dirty = false;
	private settings = new Map<string, TileSettings>();
	private displayed = new Map<string, Binding>();
	private pages = new Map<string, number>();

	override onWillAppear(ev: WillAppearEvent): void {
		this.ensureTimer();
		this.remember(ev);
		if (this.connection === "reconnecting" && ev.action.isKey()) {
			void this.paintConnection([ev.action], "reconnecting");
		}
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

	/** Drop input bindings immediately and return the affected keys for the independent HubDeck API. */
	hostConnectionChanged(state: "offline" | "reconnecting") {
		this.generation++;
		this.connection = state;
		this.dirty = false;
		this.displayed.clear();
		const keys = [...keysByDevice(this.actions).values()].flat();
		if (state === "reconnecting") {
			this.scanSessions = newScanner();
			void this.paintConnection(keys, "reconnecting");
			void this.refresh();
		}
		return keys.map(key => ({ device: key.device.id, context: key.id }));
	}

	private async paintConnection(keys: KeyAction[], state: "reconnecting" | "scanFailed"): Promise<void> {
		const image = toDataUri(renderConnection(state));
		await Promise.all(keys.map(async key => {
			try { await key.setImage(image); }
			catch (err) { streamDeck.logger.error(`set connection image failed: ${err}`); }
		}));
	}

	private scheduleRefresh(): void {
		clearTimeout(this.debounce);
		this.debounce = setTimeout(() => void this.refresh(), 130);
	}

	override async onKeyDown(ev: KeyDownEvent): Promise<void> {
		const generation = this.generation;
		if (this.connection !== "online") return;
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
			const live = (await this.scanSessions()).find(s => s.id === target.id);
			if (generation !== this.generation) return;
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
		const status = await pluginStatus(this.scanSessions);
		const binding = ev && this.displayed.get(ev.action.id);
		await streamDeck.ui.sendToPropertyInspector(binding ? { ...status, summary: binding.kind === "summary" } : status);
	}

	private ensureTimer(): void {
		if (this.timer) return;
		this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
	}

	private async refresh(): Promise<void> {
		if (this.connection === "offline") return;
		const generation = this.generation;
		if (this.refreshing === generation) { this.dirty = true; return; }
		this.refreshing = generation;
		try { await this.refreshKeys(generation); }
		finally {
			if (this.refreshing === generation) this.refreshing = undefined;
			if (generation === this.generation && this.dirty) { this.dirty = false; this.scheduleRefresh(); }
		}
	}

	private async refreshKeys(generation: number): Promise<void> {
		if (!keysByDevice(this.actions).size) return;

		let sessions: Session[];
		try {
			sessions = await this.scanSessions();
		} catch (err) {
			streamDeck.logger.error(`scan failed: ${err}`);
			if (generation === this.generation) {
				this.connection = "scanFailed";
				this.displayed.clear();
				await this.paintConnection([...keysByDevice(this.actions).values()].flat(), "scanFailed");
			}
			return;
		}
		if (generation !== this.generation) return;
		const updatedAt = new Date();

		// Use current settings and key order even if the user edited them during the scan.
		for (const [device, keys] of keysByDevice(this.actions)) {
			const configs = keys.map(k => this.settings.get(k.id) ?? {});
			const plan = layout(configs, sessions.length, this.pages.get(device));
			this.pages.set(device, plan.page);
			for (const [i, key] of keys.entries()) {
				const slot = plan.slots[i], config = configs[i];
				const svg = slot === null ? renderSummary(sessions, config, plan, key.device.name === "HubDeck" ? updatedAt : undefined)
					: renderSession(sessions[slot], config, slot, sessions.length);
				try {
					await key.setTitle("");
					if (generation !== this.generation) return;
					await key.setImage(toDataUri(svg));
					if (generation !== this.generation) return;
					this.displayed.set(key.id, slot === null
						? { kind: "summary", tap: config.summaryTap, pages: plan.pages, waiting: sessions.find(s => s.status === "waiting") }
						: { kind: "session", session: sessions[slot] });
				} catch (err) {
					streamDeck.logger.error(`setImage failed (key ${i}): ${err}`);
				}
			}
		}
		if (generation === this.generation) this.connection = "online";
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
async function pluginStatus(scanSessions: ReturnType<typeof newScanner>): Promise<{ sessions: number; claude: number; codexCli: number; codexDesktop: number; itermOk: boolean; error?: string }> {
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
