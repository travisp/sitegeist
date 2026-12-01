import { artifactViewerUrl } from "./protocol.js";

const openingViewers = new Map<string, Promise<void>>();

/** Find viewers across all windows, including tabs the user has dragged out of the working window. */
export function openArtifactViewer(sessionId: string, filename: string, windowId: number): Promise<void> {
	const url = artifactViewerUrl(sessionId, filename);
	const inFlight = openingViewers.get(url);
	if (inFlight) return inFlight;

	const openPromise = (async () => {
		const tabs = await chrome.tabs.query({ url: `${chrome.runtime.getURL("artifact.html")}*` });
		const existing = tabs.find((tab) => (tab.url || tab.pendingUrl)?.split("#")[0] === url);
		if (existing?.id !== undefined) {
			await chrome.tabs.update(existing.id, { active: true });
			await chrome.windows.update(existing.windowId, { focused: true });
		} else {
			await chrome.tabs.create({ url, windowId, active: true });
		}
	})().finally(() => {
		if (openingViewers.get(url) === openPromise) {
			openingViewers.delete(url);
		}
	});

	openingViewers.set(url, openPromise);
	return openPromise;
}
