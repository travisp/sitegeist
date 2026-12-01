import type { SandboxRuntimeProvider } from "@earendil-works/pi-web-ui";

/** HTML viewers and downloaded apps read the snapshot applied at their last explicit reload. */
export class SnapshotArtifactsProvider implements SandboxRuntimeProvider {
	constructor(private readonly artifacts: Record<string, string>) {}

	getData(): { artifacts: Record<string, string>; __artifactEntries: Array<[string, string]> } {
		return {
			artifacts: this.artifacts,
			__artifactEntries: Object.entries(this.artifacts),
		};
	}

	getRuntime(): (sandboxId: string) => void {
		// The sandbox stringifies this function, so it must not reference the provider or module scope.
		return () => {
			const runtime = window as unknown as {
				artifacts: Record<string, string>;
				__artifactEntries?: Array<[string, string]>;
				listArtifacts: () => Promise<string[]>;
				getArtifact: (filename: string) => Promise<unknown>;
				createOrUpdateArtifact: (filename: string, content: unknown) => Promise<never>;
				deleteArtifact: (filename: string) => Promise<never>;
			};
			// Rebuild a null-prototype map from entries so own "__proto__" keys survive JS object literal evaluation.
			const map: Record<string, string> = Object.create(null);
			if (Array.isArray(runtime.__artifactEntries)) {
				for (const [name, content] of runtime.__artifactEntries) {
					map[name] = content;
				}
				delete runtime.__artifactEntries;
			} else if (runtime.artifacts) {
				for (const [name, content] of Object.entries(runtime.artifacts)) {
					map[name] = content;
				}
			}
			runtime.artifacts = map;
			runtime.listArtifacts = async () => Object.keys(runtime.artifacts);
			runtime.getArtifact = async (filename) => {
				if (!Object.hasOwn(runtime.artifacts, filename)) throw new Error(`Artifact not found: ${filename}`);
				const content = runtime.artifacts[filename];
				return filename.endsWith(".json") ? JSON.parse(content) : content;
			};
			const rejectWrite = async () => {
				throw new Error("Artifact viewers are read-only.");
			};
			runtime.createOrUpdateArtifact = rejectWrite;
			runtime.deleteArtifact = rejectWrite;
		};
	}

	async handleMessage(message: Record<string, unknown>, respond: (response: unknown) => void): Promise<void> {
		if (message.type !== "artifact-operation") return;
		if (message.action === "list") {
			respond({ success: true, result: Object.keys(this.artifacts) });
		} else if (message.action === "get") {
			if (typeof message.filename !== "string") {
				respond({ success: false, error: "Invalid artifact filename." });
				return;
			}
			const filename = message.filename;
			respond(
				Object.hasOwn(this.artifacts, filename)
					? { success: true, result: this.artifacts[filename] }
					: { success: false, error: `Artifact not found: ${filename}` },
			);
		} else {
			respond({ success: false, error: "Artifact viewers are read-only." });
		}
	}

	getDescription(): string {
		return "Read snapshot files with listArtifacts() and getArtifact(filename). JSON files are parsed automatically.";
	}
}
