import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { WebSocketServer } from "ws";

for (const mode of ["disconnect", "missed heartbeat"]) {
	test(`HubDeck re-registers and exchanges events after a ${mode}`, { timeout: 10_000 }, t => checkReconnect(t, mode));
}

async function checkReconnect(t, mode) {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: mode === "disconnect" });
	t.after(() => {
		for (const socket of server.clients) socket.terminate();
		server.close();
	});
	await once(server, "listening");

	const port = server.address().port;
	const adapter = new URL("../src/host-websocket.mjs", import.meta.url);
	// Keep the adapter's retry timers and argument handling isolated from the test runner.
	const child = spawn(process.execPath, ["--input-type=module", "--eval", `
		import HostWebSocket, { observeHostConnection } from ${JSON.stringify(adapter.href)};
		const setIntervalOriginal = globalThis.setInterval;
		globalThis.setInterval = (callback, delay, ...args) =>
			setIntervalOriginal(callback, delay === 5000 ? 250 : delay, ...args);
		process.argv.push("-info", JSON.stringify({ devices: [{ name: "HubDeck" }] }));
		const socket = new HostWebSocket("ws://127.0.0.1:${port}");
		let opens = 0;
		const states = [];
		observeHostConnection(state => states.push(state));
		socket.onopen = () => {
			socket.send(JSON.stringify({ event: "registerPlugin", uuid: "test", opens: ++opens }));
		};
		socket.onmessage = ({ data }) => socket.send(JSON.stringify({ ...JSON.parse(data), states }));
	`], { stdio: "ignore" });
	const exited = once(child, "exit");
	t.after(async () => {
		child.kill();
		await exited;
	});

	const exchange = async () => {
		const [socket] = await once(server, "connection");
		const [registration] = await once(socket, "message");
		assert.deepEqual(JSON.parse(registration), { event: "registerPlugin", uuid: "test", opens: 1 });
		return socket;
	};

	const initial = await exchange();
	if (mode === "disconnect") initial.terminate();
	const reconnected = await exchange();
	const result = once(reconnected, "message");
	reconnected.send(JSON.stringify({ event: "willAppear", context: "test-key" }));
	const [reply] = await result;
	assert.deepEqual(JSON.parse(reply), {
		event: "willAppear", context: "test-key", states: ["offline", "reconnecting"],
	});
}
