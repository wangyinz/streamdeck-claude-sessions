import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const sessionAction = "com.salikov.claude-sessions/com.salikov.claude-sessions.slot";
const lcdKey = /^keys\.(?:[0-9]|1[0-4])$/;

function hubDeckDataDir() {
	const root = process.platform === "darwin" ? join(homedir(), "Library", "Application Support")
		: process.platform === "win32" ? process.env.APPDATA
			: process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
	return root && isAbsolute(root) ? join(root, "dev.hubdeck.app") : undefined;
}

function offlinePage(state) {
	// In a draft preview, the displayed controls can come from a different profile.
	return state && !state.playing && !state.trying && !state.comparing
		&& typeof state.active === "string" && /^[a-z0-9][a-z0-9._-]*$/i.test(state.active)
		&& (state.page === null || typeof state.page === "string");
}

export async function publishOfflineTiles(keys, image, signal, dataDir = hubDeckDataDir()) {
	const contexts = [...new Set(keys.filter(({ device }) => device === "hubdeck").map(({ context }) => context))];
	if (!dataDir || !contexts.length || signal.aborted) return;

	const deadline = AbortSignal.timeout(2000);
	const discoverySignal = AbortSignal.any([signal, deadline]);
	try {
		const [portFile, tokenFile] = await Promise.all([
			readFile(join(dataDir, "api-http-port"), { encoding: "utf8", signal: discoverySignal }),
			readFile(join(dataDir, "api-token"), { encoding: "utf8", signal: discoverySignal }),
		]);
		const port = portFile.trim();
		const token = tokenFile.trim();
		if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535 || !/^[\x21-\x7e]{1,256}$/.test(token)) return;

		const api = `http://127.0.0.1:${port}/api`;
		const headers = { Authorization: `Bearer ${token}` };
		const get = async (path) => {
			const response = await fetch(`${api}/${path}`, { headers, signal: discoverySignal, redirect: "error" });
			if (!response.ok) {
				await response.body?.cancel();
				return undefined;
			}
			return response.json();
		};

		const state = await get("state");
		if (!offlinePage(state)) return;
		const profile = await get(`profiles/${state.active}`);
		if (profile?.id !== state.active || !profile.controls) return;
		const prefix = state.page === null ? "" : `${state.page}/`;
		const targets = contexts.filter((context) => context.startsWith(prefix)
			&& lcdKey.test(context.slice(prefix.length))
			&& profile.controls[context]?.action === sessionAction);
		if (!targets.length) return;

		const current = await get("state");
		if (!offlinePage(current) || current.active !== state.active || current.page !== state.page) return;
		for (const context of targets) {
			if (signal.aborted || deadline.aborted) break;
			// Once submitted, wait for accept before allowing the reconnect to repaint.
			// A regular setImage through the socket replaces the same HubDeck override.
			const response = await fetch(`${api}/setImage`, {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({ context, image }),
				signal: deadline,
				redirect: "error",
			});
			await response.body?.cancel();
			if (response.status !== 202) break;
		}
	} catch {
		// HubDeck's HTTP API may also be unavailable while the transport is down.
	}
}
