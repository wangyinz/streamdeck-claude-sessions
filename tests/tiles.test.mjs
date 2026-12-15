import assert from "node:assert/strict";
import test from "node:test";
import { sessions, tiles, codex } from "./runtime.mjs";

const now = Date.now();
const desktop = (project, status, age = 0) => ({
	id: project, project, detail: "Build", status, provider: "codex", source: "desktop",
	activityMs: now - age * 3600000, pid: 11, tty: "", cwd: project,
});

test("completed ≠ waiting, even without receipts and when falling back to rollout records", () => {
	assert.equal(codex.turnStatus("completed"), "done");
	assert.equal(codex.turnStatus("waitingForApproval"), "waiting");
	assert.equal(codex.rolloutStatus([{ type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer" } }]), "done");
	assert.equal(codex.rolloutStatus([{ type: "event_msg", payload: { type: "turn_aborted" } }]), "idle");
	const done = desktop("new", codex.turnStatus("completed"));
	const svg = tiles.renderSummary([done], {}, tiles.layout([{}, {}], 1));
	assert.match(svg, /0 waiting/);
	assert.match(svg, /1 done/);
});

test("five buttons show real prompts first, then running tasks by time; stale writers don't displace live work", () => {
	const items = [desktop("aaa", "idle"), desktop("old", "done", 1000), desktop("one", "working", 6),
		desktop("two", "working", 3), desktop("recent", "done"), desktop("zzz", "working", 1), desktop("prompt", "waiting", 30)];
	const visible = sessions.visibleSessions(items, now);
	assert.deepEqual(visible.map(s => s.project), ["prompt", "zzz", "two", "one", "recent", "aaa"]);
	const plan = tiles.layout([{}, {}, {}, {}, {}], visible.length);
	assert.deepEqual(plan.slots, [null, 0, 1, 2, 3]);
	assert.equal(plan.hidden, 2);
	assert.deepEqual(tiles.layout([{}, {}, {}, {}, {}], visible.length, 1).slots, [null, 4, 5, 6, 7]);
	const unread = { ...items[1], unread: true };
	assert.equal(sessions.visibleSessions([unread], now)[0].status, "done");
});

test("moving or removing the summary preserves every session slot in order", () => {
	assert.deepEqual(tiles.layout([{}, { tileMode: "summary" }, {}], 2).slots, [0, null, 1]);
	assert.deepEqual(tiles.layout([{ tileMode: "session" }, {}], 2).slots, [0, 1]);
	assert.deepEqual(tiles.layout([{ tileMode: "session" }], 1).slots, [0]);
	assert.deepEqual(tiles.layout([{}, {}], 1, 3).slots, [null, 0]);
});

test("per-key custom rows support non-ASCII, literals, hidden lines, escaping and combined counts", () => {
	const s = desktop("界<&", "working");
	const svg = tiles.renderSession(s, { sessionRows: ["{project}", "", "#{index} {status}", ""] }, 0, 1);
	assert.match(svg, /界&lt;&amp;/);
	assert.match(svg, /#1 working/);
	assert.doesNotMatch(svg, /CODEX|Build/);
	const summary = tiles.renderSummary([s], { summaryRows: ["C{claude} A{app}", "{working} of {total}", "", ""] }, tiles.layout([{}], 1));
	assert.match(summary, /C0 A1/);
	assert.match(summary, /1 of 1/);
	assert.equal(summary.match(/<text /g).length, 2);
});

function fontSize(svg, label) {
	const row = [...svg.matchAll(/<text ([^>]+)>([^<]*)<\/text>/g)].find(([, , text]) => text === label);
	assert.ok(row, 'expected visible label: ' + label);
	return Number(row[1].match(/font-size="([^"]+)"/)[1]);
}

test("hiding rows enlarges the surviving session label and summary count at every step", () => {
	const api = desktop("API", "working");
	const sizes = [], counts = [];
	for (const rows of [
		["{agent}", "{project}", "{title}", "{status}"],
		["{agent}", "{project}", "", "{status}"],
		["", "{project}", "", "{status}"],
		["", "{project}", "", ""],
	]) {
		sizes.push(fontSize(tiles.renderSession(api, { sessionRows: rows }, 0, 1), "API"));
		const summaryRows = rows.map(field => field === "{project}" ? "{total}" : field ? "test" : "");
		counts.push(fontSize(tiles.renderSummary([api], { summaryRows }, tiles.layout([{}], 1)), "1"));
	}
	for (const values of [sizes, counts]) {
		assert.ok(values.every((size, i) => i === 0 || size > values[i - 1]), values.join(", "));
		assert.ok(values.at(-1) > 2 * values[0]);
	}
});

test("empty WSL fields take no space; wider labels still fit on a single line", () => {
	const task = { ...desktop("API", "working"), pid: 0 };
	const render = (...sessionRows) => tiles.renderSession(task, { sessionRows }, 0, 1);
	const single = render("", "{project}", "", "");
	assert.equal(render("{pid}", "{project}", "", ""), single);
	const wide = render("", "devtools", "", "");
	assert.ok(fontSize(wide, "devtools") < fontSize(single, "API"));
	assert.ok(fontSize(wide, "devtools") > fontSize(render("{agent}", "devtools", "{title}", "{status}"), "devtools"));
	assert.match(render("", "W".repeat(80), "", ""), />W+…<\/text>/);
});
