import streamDeck from "@elgato/streamdeck";

import { SessionSlot } from "./actions/session";
import { observeHostConnection } from "./host-websocket.mjs";
import { publishOfflineTiles } from "./hubdeck-offline.mjs";
import { renderConnection } from "./tiles";

streamDeck.logger.setLevel("info");

const sessionSlot = new SessionSlot();
streamDeck.actions.registerAction(sessionSlot);

let transportGeneration = 0;
let offlineUpdate: Promise<void> = Promise.resolve();
let offlineAbort: AbortController | undefined;
const offlineImage = `data:image/svg+xml;base64,${Buffer.from(renderConnection("offline"), "utf-8").toString("base64")}`;

observeHostConnection(state => {
	const generation = ++transportGeneration;
	offlineAbort?.abort();
	if (state === "offline") {
		const keys = sessionSlot.hostConnectionChanged("offline");
		const controller = offlineAbort = new AbortController();
		offlineUpdate = offlineUpdate.then(() => publishOfflineTiles(keys, offlineImage, controller.signal))
			.catch(err => { streamDeck.logger.debug(`HubDeck offline update failed: ${err}`); });
	} else {
		void offlineUpdate.then(() => {
			if (generation === transportGeneration) sessionSlot.hostConnectionChanged("reconnecting");
		});
	}
});

streamDeck.connect();
