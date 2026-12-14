import { layout, renderSession, renderSummary, rowsFor, sessionFields, summaryFields, type TileSettings } from "./tiles";
import type { Session } from "./sessions";

const el = (id: string) => document.getElementById(id)!;
const mode = el("mode") as HTMLSelectElement;
const tap = el("tap") as HTMLSelectElement;
const samples: Session[] = [
	{ id: "a", provider: "claude", source: "cli", pid: 952, tty: "terminal", cwd: "website", project: "website", detail: "Update docs", status: "waiting" },
	{ id: "b", provider: "codex", source: "desktop", pid: 351, tty: "", cwd: "client", project: "client", detail: "Build", status: "working" },
	{ id: "c", provider: "codex", source: "cli", pid: 437, tty: "terminal", cwd: "client", project: "client", detail: "Check", status: "idle" },
];
let settings: TileSettings = {};
let summary = true;
let ws: WebSocket;
let context: string, action: string;
let hub = false;
let edited = false;
let version = "";

function preview() {
	const svg = summary ? renderSummary(samples, settings, layout([{}, {}, {}], samples.length))
		: renderSession(samples[0], settings, 0, samples.length);
	(el("preview") as HTMLImageElement).src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
	el("caption").textContent = summary ? "Summary example" : "Session example";
	el("hint").textContent = mode.value === "auto"
		? "First key: summary unless moved or disabled. Other keys: sessions. Edit either layout below."
		: summary ? "Counts include sessions on other pages." : "Press to focus the session shown.";
	el("tokens").hidden = !el("rows").querySelector("input:not([hidden])");
}

function save() {
	preview();
	if (ws?.readyState !== WebSocket.OPEN) {
		el("connection").textContent = "Disconnected · changes not saved";
		return;
	}
	ws.send(JSON.stringify({ event: "setSettings", action, context, payload: settings }));
	el("connection").textContent = "Sent to " + (hub ? "HubDeck" : "Stream Deck") + version;
}

function editRows() {
	el("rows").replaceChildren();
	el("summary").setAttribute("aria-pressed", String(summary));
	el("session").setAttribute("aria-pressed", String(!summary));
	el("tapLabel").hidden = !summary;
	const fields = summary ? summaryFields : sessionFields;
	const rows = rowsFor(settings, summary);
	el("tokens").textContent = "Custom text · " + Object.keys(fields).map(s => s.match(/\{\w+\}/)?.[0]).filter(Boolean).join(" ")
		+ (summary ? " {pages}" : " {total}");
	rows.forEach((row, i) => {
		const label = document.createElement("label");
		const select = document.createElement("select");
		const input = document.createElement("input");
		input.maxLength = 100;
		input.setAttribute("aria-label", "Custom line " + (i + 1));
		for (const [value, name] of Object.entries(fields)) select.add(new Option(name, value));
		select.add(new Option("Custom text…", "custom"));
		select.value = Object.hasOwn(fields, row) ? row : "custom";
		input.value = row;
		input.hidden = select.value !== "custom";
		const update = () => {
			rows[i] = input.hidden ? select.value : input.value;
			settings[summary ? "summaryRows" : "sessionRows"] = rows;
			if (!rows.some(s => s.trim())) {
				el("connection").textContent = "Keep at least one line.";
				return;
			}
			save();
		};
		select.onchange = () => {
			input.hidden = select.value !== "custom";
			if (!input.hidden) { input.value = rows[i]; input.focus(); input.select(); preview(); }
			else update();
		};
		input.oninput = update;
		label.append("Line " + (i + 1), select, input);
		el("rows").append(label);
	});
	preview();
}

function render() {
	mode.value = settings.tileMode ?? "auto";
	tap.value = settings.summaryTap ?? "auto";
	if (mode.value !== "auto") summary = mode.value === "summary";
	document.querySelector("nav")!.hidden = mode.value !== "auto";
	editRows();
}

for (const id of ["summary", "session"]) el(id).onclick = () => { edited = true; summary = id === "summary"; editRows(); };
mode.onchange = () => { settings.tileMode = mode.value as TileSettings["tileMode"]; render(); save(); };
tap.onchange = () => { settings.summaryTap = tap.value as TileSettings["summaryTap"]; save(); };
el("reset").onclick = () => {
	delete settings[summary ? "summaryRows" : "sessionRows"];
	if (summary) delete settings.summaryTap;
	render();
	save();
};
el("rows").addEventListener("focusin", () => { edited = true; });

Object.assign(window, {
	connectElgatoStreamDeckSocket(port: number, uuid: string, registerEvent: string, info: string, actionInfo: string) {
		const data = JSON.parse(actionInfo);
		const host = JSON.parse(info);
		hub = new URLSearchParams(location.search).has("hubdeck") || host.devices?.some((d: { name: string }) => d.name === "HubDeck");
		version = host.plugin?.version ? " · v" + host.plugin.version : "";
		context = uuid;
		action = data.action;
		settings = data.payload?.settings ?? {};
		tap.options[0].text = hub ? "Auto · page / waiting" : "Auto · deck / back";
		render();
		ws = new WebSocket("ws://127.0.0.1:" + port);
		const request = () => ws.send(JSON.stringify({ event: "sendToPlugin", action, context, payload: { request: "status" } }));
		ws.onopen = () => {
			ws.send(JSON.stringify({ event: registerEvent, uuid }));
			el("connection").textContent = (hub ? "HubDeck" : "Stream Deck") + version + " · auto-save";
			request();
			const timer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) request(); }, 3000);
			ws.onclose = () => { clearInterval(timer); el("connection").textContent = "Disconnected · reopen settings"; };
		};
		ws.onmessage = event => {
			const { event: name, payload: p } = JSON.parse(event.data);
			if (name === "didReceiveSettings" && p?.settings) {
				settings = p.settings;
				render();
			}
			if (name !== "sendToPropertyInspector" || typeof p?.sessions !== "number") return;
			if (!edited && mode.value === "auto" && typeof p.summary === "boolean" && summary !== p.summary) {
				summary = p.summary;
				editRows();
			}
			el("live").textContent = p.error || `${p.claude} Claude · ${p.codexCli} Codex CLI · ${p.codexDesktop} Codex app`
				+ (p.itermOk ? "" : " · Check iTerm2 Automation");
		};
	},
});
render();
