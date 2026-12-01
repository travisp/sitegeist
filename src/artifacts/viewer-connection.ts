import type { ArtifactViewer } from "./ArtifactViewer.js";
import { type ArtifactSnapshot, type ArtifactViewerMessage, artifactChannelName } from "./protocol.js";

/** A live reply wins over a delayed IndexedDB baseline, including a reply deleting a file. */
export class ArtifactViewerConnection {
	private readonly channel: BroadcastChannel;
	private liveReceived = false;
	private closed = false;
	private missingGraceTimer?: ReturnType<typeof setTimeout>;

	constructor(viewer: ArtifactViewer, sessionId: string, loadSaved: () => Promise<ArtifactSnapshot | null>) {
		this.channel = new BroadcastChannel(artifactChannelName(sessionId));
		this.channel.onmessage = (event: MessageEvent<ArtifactViewerMessage>) => {
			if (event.data.type !== "snapshot") return;
			this.liveReceived = true;
			clearTimeout(this.missingGraceTimer);
			this.missingGraceTimer = undefined;
			viewer.applySnapshot(event.data.snapshot);
		};
		this.channel.postMessage({ type: "request" } satisfies ArtifactViewerMessage);
		void loadSaved().then(
			(snapshot) => {
				if (this.closed || this.liveReceived) return;
				if (snapshot) {
					viewer.applySnapshot(snapshot, { baseline: true });
				} else {
					// Give a live BroadcastChannel reply a brief window before flashing a missing-session error.
					this.missingGraceTimer = setTimeout(() => {
						this.missingGraceTimer = undefined;
						if (this.closed || this.liveReceived) return;
						viewer.showError(
							"No saved artifact is available. Open its conversation in Sitegeist to view live output.",
						);
					}, 100);
				}
			},
			(error: unknown) => {
				if (this.closed || this.liveReceived) return;
				viewer.showError(`Could not load this artifact: ${error instanceof Error ? error.message : String(error)}`);
			},
		);
	}

	close(): void {
		this.closed = true;
		clearTimeout(this.missingGraceTimer);
		this.missingGraceTimer = undefined;
		this.channel.close();
	}
}
