import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publishOfflineTiles } from "../src/hubdeck-offline.mjs";

const token = "test-token";
const image = "data:image/svg+xml;base64,PHN2Zy8+";
const session = { action: "com.salikov.claude-sessions/com.salikov.claude-sessions.slot" };
const key = (context, device = "hubdeck") => ({ context, device });

async function api(t, handler) {
	const directory = await mkdtemp(join(tmpdir(), "hubdeck-offline-"));
	const calls = [];
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
		calls.push({ url: request.url, body });
		assert.equal(request.headers.authorization, `Bearer ${token}`);
		const [status, value] = await handler(request.url);
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify(value));
	});
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await rm(directory, { recursive: true, force: true });
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	await Promise.all([
		writeFile(join(directory, "api-http-port"), String(server.address().port)),
		writeFile(join(directory, "api-token"), token),
	]);
	return { directory, calls };
}

test("patches only visible, verified HubDeck session keys", async (t) => {
	const { directory, calls } = await api(t, (url) => {
		switch (url) {
			case "/api/state":
				return [200, { active: "profile", page: "second", playing: false }];
			case "/api/profiles/profile":
				return [200, { id: "profile", controls: {
					"keys.0": session,
					"second/keys.1": session,
					"second/keys.2": { action: "other/other.slot" },
					"second/keys.3:hold": session,
					"second/keys.4": session,
					"third/keys.1": session,
				} }];
			case "/api/setImage":
				return [202, {}];
			default:
				assert.fail(`Unexpected URL: ${url}`);
		}
	});
	await publishOfflineTiles([
		key("keys.0"), key("second/keys.1"), key("second/keys.1"), key("second/keys.2"),
		key("second/keys.3:hold"), key("second/keys.4", "elgato"), key("third/keys.1"),
	], image, new AbortController().signal, directory);
	assert.deepEqual(calls, [
		{ url: "/api/state", body: undefined },
		{ url: "/api/profiles/profile", body: undefined },
		{ url: "/api/state", body: undefined },
		{ url: "/api/setImage", body: { context: "second/keys.1", image } },
	]);
});

test("skips writes when the visible page changes during discovery", async (t) => {
	let requested = false;
	const { directory, calls } = await api(t, (url) => {
		if (url === "/api/profiles/profile") {
			return [200, { id: "profile", controls: { "keys.0": session } }];
		}
		assert.equal(url, "/api/state");
		const page = requested ? "second" : null;
		requested = true;
		return [200, { active: "profile", page }];
	});
	await publishOfflineTiles([key("keys.0")], image, new AbortController().signal, directory);
	assert.deepEqual(calls.map(({ url }) => url), ["/api/state", "/api/profiles/profile", "/api/state"]);
});

test("waits for a pending write on recovery and skips additional writes", async (t) => {
	const controller = new AbortController();
	let finishPost;
	let postStarted;
	const posted = new Promise((resolve) => { postStarted = resolve; });
	const admit = new Promise((resolve) => { finishPost = resolve; });
	const { directory, calls } = await api(t, (url) => {
		if (url === "/api/state") return [200, { active: "profile", page: null }];
		if (url === "/api/profiles/profile") {
			return [200, { id: "profile", controls: { "keys.0": session, "keys.1": session } }];
		}
		assert.equal(url, "/api/setImage");
		postStarted();
		return admit;
	});
	let settled = false;
	const result = publishOfflineTiles([key("keys.0"), key("keys.1")], image, controller.signal, directory)
		.then(() => { settled = true; });
	await Promise.race([posted, result]);
	assert.equal(settled, false);
	controller.abort();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(settled, false);
	finishPost([202, {}]);
	await result;
	assert.deepEqual(calls.filter(({ body }) => body), [{ url: "/api/setImage", body: { context: "keys.0", image } }]);
});
