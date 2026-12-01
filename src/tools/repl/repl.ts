import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { obj, type Static, str } from "@earendil-works/pi-schema";
import {
	type Attachment,
	registerToolRenderer,
	renderCollapsibleHeader,
	renderHeader,
	type SandboxFile,
	SandboxIframe,
	type SandboxResult,
	type SandboxRuntimeProvider,
	type ToolRenderer,
	type ToolRenderResult,
} from "@earendil-works/pi-web-ui";
import { i18n } from "@mariozechner/mini-lit";
import { html } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { Code } from "lucide";
import { REPL_TOOL_DESCRIPTION } from "../../prompts/prompts.js";
import "../../utils/i18n-extension.js";
import { browserTarget } from "../browser-target.js";
import { injectOverlay, removeOverlay } from "./overlay-inject.js";

// Execute JavaScript code with attachments using SandboxedIframe
async function executeJavaScript(
	code: string,
	runtimeProviders: SandboxRuntimeProvider[],
	taskName: string,
	signal?: AbortSignal,
	sandboxUrlProvider?: () => string,
): Promise<{ output: string; files?: SandboxFile[] }> {
	if (!code) {
		throw new Error("Code parameter is required");
	}

	// Check for restricted navigation patterns in code
	const restrictedPatterns = [
		/window\.location\.href\s*=/i,
		/window\.location\.assign/i,
		/window\.location\.replace/i,
		/window\.location\s*=/i,
		/location\.href\s*=/i,
		/location\.assign/i,
		/location\.replace/i,
		/location\s*=\s*['"`]/i,
	];

	for (const pattern of restrictedPatterns) {
		if (pattern.test(code)) {
			throw new Error(
				"Direct navigation via window.location is not allowed. Use the navigate() function in browserjs() code, or use the navigate tool instead.",
			);
		}
	}

	// Check for abort before starting
	if (signal?.aborted) {
		throw new Error("Execution aborted");
	}

	// Remember the injection tab: navigation can change the target before cleanup.
	let overlayTabId: number | undefined;
	if (/\bbrowserjs(?:\s*\(|\.(?:frames|inFrame)\s*\()/.test(code)) {
		overlayTabId = (await browserTarget.get()).id;
		await injectOverlay(overlayTabId, taskName);
	}

	// Create a SandboxedIframe instance for execution
	const sandbox = new SandboxIframe();
	if (sandboxUrlProvider) {
		sandbox.sandboxUrlProvider = sandboxUrlProvider;
	}
	sandbox.style.display = "none";
	document.body.appendChild(sandbox);

	try {
		const sandboxId = `repl-${Date.now()}-${Math.random().toString(36).substring(7)}`;

		// Pass providers to execute (router handles all message routing)
		// No additional consumers needed - execute() has its own internal consumer
		const result: SandboxResult = await sandbox.execute(sandboxId, code, runtimeProviders, [], signal);

		// Build plain text response
		let output = "";

		// Add console output - result.console contains { type: string, text: string } from sandbox.js
		if (result.console && result.console.length > 0) {
			for (const entry of result.console) {
				output += entry.text + "\n";
			}
		}

		// Add error if execution failed
		if (!result.success) {
			if (output) output += "\n";
			output += `Error: ${result.error?.message || "Unknown error"}\n${result.error?.stack || ""}`;

			// Throw error so tool call is marked as failed
			throw new Error(output.trim());
		}

		// Add return value if present
		if (result.returnValue !== undefined) {
			if (output) output += "\n";
			output += `=> ${typeof result.returnValue === "object" ? JSON.stringify(result.returnValue, null, 2) : result.returnValue}`;
		}

		// Add file notifications
		if (result.files && result.files.length > 0) {
			output += `\n[Files returned: ${result.files.length}]\n`;
			for (const file of result.files) {
				output += `  - ${file.fileName} (${file.mimeType})\n`;
			}
		} else {
			// Explicitly note when no files were returned (helpful for debugging)
			if (code.includes("returnFile")) {
				output += "\n[No files returned - check async operations]";
			}
		}

		return {
			output: output.trim() || "Code executed successfully (no output)",
			files: result.files,
		};
	} finally {
		sandbox.remove();
		if (overlayTabId !== undefined) {
			await removeOverlay(overlayTabId);
		}
	}
}

const REPL_LARGE_OUTPUT_THRESHOLD_CHARS = 20_000;
const REPL_MODEL_OUTPUT_HEAD_CHARS = 6_000;
const REPL_MODEL_OUTPUT_TAIL_CHARS = 3_000;

function compactReplOutputForModel(output: string, toolCallId: string): { text: string; wasCompacted: boolean } {
	if (output.length <= REPL_LARGE_OUTPUT_THRESHOLD_CHARS) {
		return { text: output, wasCompacted: false };
	}

	const head = output.slice(0, REPL_MODEL_OUTPUT_HEAD_CHARS);
	const tail = output.slice(-REPL_MODEL_OUTPUT_TAIL_CHARS);
	const omittedChars = output.length - head.length - tail.length;

	return {
		wasCompacted: true,
		text: `Large REPL output compacted.

Full output size: ${output.length} chars.
Tool call id: ${toolCallId}
The full output is preserved in tool-result details for UI/session export, but it is not included in model context.

Important accuracy instruction:
Do not infer missing details from this preview. If exact data, selectors, rows, or DOM structure matter, run a narrower REPL query that extracts only the needed fields.

--- BEGIN OUTPUT PREVIEW: FIRST ${head.length} CHARS ---
${head}
--- END FIRST PREVIEW ---

--- OMITTED ${omittedChars} CHARS ---

--- BEGIN OUTPUT PREVIEW: LAST ${tail.length} CHARS ---
${tail}
--- END LAST PREVIEW ---`,
	};
}

export type ReplToolResult = {
	files?:
		| {
				fileName: string;
				contentBase64: string;
				mimeType: string;
				size: number;
		  }[]
		| undefined;
	rawOutput?: string;
};

const replSchema = obj({
	title: str({
		description:
			"Brief title describing what the code snippet tries to achieve in active form, e.g. 'Calculating sum'",
	}),
	code: str({ description: "JavaScript code to execute" }),
});

export type ReplParams = Static<typeof replSchema>;

type ReplTool = AgentTool<typeof replSchema, ReplToolResult> & {
	runtimeProvidersFactory: () => SandboxRuntimeProvider[];
	sandboxUrlProvider?: () => string;
};

export function createReplTool(): ReplTool {
	const tool: ReplTool = {
		label: "JavaScript REPL",
		name: "repl",
		runtimeProvidersFactory: () => [],
		get description() {
			// Dynamically get provider descriptions
			const runtimeProviderDescriptions = tool
				.runtimeProvidersFactory()
				.map((provider) => provider.getDescription())
				.filter((description) => description.trim().length > 0);
			// Inject into template
			return REPL_TOOL_DESCRIPTION(runtimeProviderDescriptions);
		},
		parameters: replSchema,
		execute: async (toolCallId, args, signal) => {
			const result = await executeJavaScript(
				args.code,
				tool.runtimeProvidersFactory(),
				args.title,
				signal,
				tool.sandboxUrlProvider,
			);
			// Convert files to JSON-serializable with base64 payloads
			const files = (result.files ?? []).map((file) => {
				const bytes = typeof file.content === "string" ? new TextEncoder().encode(file.content) : file.content;
				let binary = "";
				// Chunk the spread to stay below JavaScript's argument-count limit for large files.
				const chunkSize = 0x8000;
				for (let i = 0; i < bytes.length; i += chunkSize) {
					binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
				}
				return {
					fileName: file.fileName,
					mimeType: file.mimeType,
					size: bytes.length,
					contentBase64: btoa(binary),
				};
			});
			const modelOutput = compactReplOutputForModel(result.output, toolCallId);

			return {
				content: [{ type: "text", text: modelOutput.text }],
				details: {
					files,
					rawOutput: modelOutput.wasCompacted ? result.output : undefined,
				},
			};
		},
	};
	return tool;
}

export const javascriptReplRenderer: ToolRenderer<ReplParams, ReplToolResult> = {
	render(
		params: ReplParams | undefined,
		result: ToolResultMessage<ReplToolResult> | undefined,
		isStreaming?: boolean,
	): ToolRenderResult {
		// Determine status
		const state = result ? (result.isError ? "error" : "complete") : isStreaming ? "inprogress" : "complete";

		// Create refs for collapsible code section
		const codeContentRef = createRef<HTMLDivElement>();
		const codeChevronRef = createRef<HTMLSpanElement>();

		// With result: show params + result
		if (result && params) {
			const modelOutput = result.content.find((c) => c.type === "text")?.text || "";
			const rawOutput = result.details?.rawOutput;
			const output = rawOutput ?? modelOutput;
			const files = result.details?.files || [];

			const attachments: Attachment[] = files.map((f, i) => {
				// Decode base64 content for text files to show in overlay
				let extractedText: string | undefined;
				const isTextBased =
					f.mimeType?.startsWith("text/") ||
					f.mimeType === "application/json" ||
					f.mimeType === "application/javascript" ||
					f.mimeType?.includes("xml");

				if (isTextBased && f.contentBase64) {
					try {
						const binary = atob(f.contentBase64);
						const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
						extractedText = new TextDecoder().decode(bytes);
					} catch (_e) {
						console.warn("Failed to decode base64 content for", f.fileName);
					}
				}

				return {
					id: `repl-${Date.now()}-${i}`,
					type: f.mimeType?.startsWith("image/") ? "image" : "document",
					fileName: f.fileName || `file-${i}`,
					mimeType: f.mimeType || "application/octet-stream",
					size: f.size ?? 0,
					content: f.contentBase64,
					preview: f.mimeType?.startsWith("image/") ? f.contentBase64 : undefined,
					extractedText,
				};
			});

			return {
				content: html`
					<div>
						${renderCollapsibleHeader(state, Code, params.title ? params.title : "Executing JavaScript", codeContentRef, codeChevronRef, false)}
						<div ${ref(codeContentRef)} class="max-h-0 overflow-hidden transition-all duration-300 space-y-3">
							<code-block .code=${params.code || ""} language="javascript"></code-block>
							${
								rawOutput
									? html`<div class="text-xs text-muted-foreground">
										Model context received a compact preview. Full output shown below for UI/debug.
									  </div>`
									: ""
							}
							${output ? html`<console-block .content=${output} .variant=${result.isError ? "error" : "default"}></console-block>` : ""}
						</div>
						${
							attachments.length
								? html`<div class="flex flex-wrap gap-2 mt-3">
									${attachments.map((att) => html`<attachment-tile .attachment=${att}></attachment-tile>`)}
							  </div>`
								: ""
						}
					</div>
				`,
				isCustom: false,
			};
		}

		// Just params (streaming or waiting for result)
		if (params) {
			return {
				content: html`
					<div>
						${renderCollapsibleHeader(state, Code, params.title ? params.title : "Executing JavaScript", codeContentRef, codeChevronRef, false)}
						<div ${ref(codeContentRef)} class="max-h-0 overflow-hidden transition-all duration-300">
							${params.code ? html`<code-block .code=${params.code} language="javascript"></code-block>` : ""}
						</div>
					</div>
				`,
				isCustom: false,
			};
		}

		// No params or result yet
		return { content: renderHeader(state, Code, i18n("Preparing JavaScript...")), isCustom: false };
	},
};

// Auto-register the renderer (using "browser_repl" name)
registerToolRenderer("repl", javascriptReplRenderer);
