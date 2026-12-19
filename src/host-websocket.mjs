import WebSocket from "ws";

const RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000, 5000];
const STABLE_CONNECTION_MS = 10_000;

function isHubDeck() {
	const index = process.argv.indexOf("-info");
	if (index < 0) return false;
	try {
		const info = JSON.parse(process.argv[index + 1]);
		return info.devices?.some(device => device.name === "HubDeck") === true;
	} catch {
		return false;
	}
}

/** Keep the SDK's socket and existing actions valid across a HubDeck transport interruption. */
class ReconnectingWebSocket {
	#url;
	#socket;
	#retries = 0;
	#registration;

	constructor(url) {
		this.#url = url;
		this.#connect();
	}

	send(message) {
		// The SDK sends its registration as the first message on initial connection.
		this.#registration ??= message;
		if (this.#socket.readyState === WebSocket.OPEN) this.#socket.send(message);
	}

	#connect() {
		const socket = this.#socket = new WebSocket(this.#url, { handshakeTimeout: 3000 });
		let openedAt;
		socket.on("error", () => {}); // Close handles handshake failures and transport errors.
		socket.onopen = event => {
			openedAt = Date.now();
			if (this.#registration === undefined) this.onopen?.(event);
			else socket.send(this.#registration);
		};
		socket.onmessage = event => this.onmessage?.(event);
		socket.onclose = () => {
			if (openedAt !== undefined && Date.now() - openedAt >= STABLE_CONNECTION_MS) this.#retries = 0;
			const delay = RETRY_DELAYS_MS[this.#retries++];
			if (delay === undefined) {
				console.error("HubDeck host connection did not recover");
				process.exit(1);
			}
			setTimeout(() => this.#connect(), delay);
		};
	}
}

// The SDK constructs this as a WebSocket. Other hosts keep the SDK's original transport.
export default function HostWebSocket(url) {
	return isHubDeck() ? new ReconnectingWebSocket(url) : new WebSocket(url);
}
