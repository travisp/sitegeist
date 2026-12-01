import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	type ImageContent,
	type Static,
	StringEnum,
	type TextContent,
	type ToolResultMessage,
	Type,
} from "@earendil-works/pi-ai";
import {
	registerToolRenderer,
	renderHeader,
	type ToolRenderer,
	type ToolRenderResult,
} from "@earendil-works/pi-web-ui";
import { html } from "lit";
import { Image as ImageIcon } from "lucide";
import { browserTarget } from "./browser-target.js";

const EXTRACT_IMAGE_DESCRIPTION = `Extract images from the current page. Returns image data that you can see and analyze.

Modes:
- selector: Extract an image matching a CSS selector (e.g. "img.hero", "#logo", "img:nth-child(2)")
- screenshot: Capture the visible area of the current tab`;

const extractImageSchema = Type.Object({
	mode: StringEnum(["selector", "screenshot"], {
		description: "How to extract: 'selector' for a specific image, 'screenshot' for visible tab",
	}),
	selector: Type.Optional(
		Type.String({ description: "CSS selector for the image element (required for 'selector' mode)" }),
	),
	maxWidth: Type.Optional(
		Type.Number({ description: "Max width to resize image to (default 800). Reduces token usage." }),
	),
});

type ExtractImageParams = Static<typeof extractImageSchema>;

interface ExtractImageDetails {
	mode: string;
	selector?: string;
}

/**
 * Get image info from the page via userScripts.
 * Only reads the src/currentSrc URL or data URL from the DOM.
 * Does NOT try to draw or fetch anything in page context.
 */
async function getImageInfoFromPage(
	tabId: number,
	selector: string,
): Promise<{ src: string; width: number; height: number } | string> {
	const code = `(async () => {
		const sel = ${JSON.stringify(selector)};
		const el = document.querySelector(sel);
		if (!el) return { success: false, error: 'No element found for selector: ' + sel };

		const resolveBlobUrl = async (src) => {
			if (!src.startsWith('blob:')) return src;
			const response = await fetch(src);
			if (!response.ok) throw new Error('Failed to read blob URL: ' + response.status);
			const blob = await response.blob();
			return await new Promise((resolve, reject) => {
				const reader = new FileReader();
				reader.onload = () => resolve(String(reader.result));
				reader.onerror = () => reject(new Error('Failed to decode blob image'));
				reader.onabort = () => reject(new Error('Blob image read aborted'));
				reader.readAsDataURL(blob);
			});
		};

		try {
			if (el instanceof HTMLImageElement) {
				if (!el.complete) {
					await new Promise((resolve, reject) => {
						const timer = setTimeout(() => {
							cleanup();
							reject(new Error('Image load timeout'));
						}, 10000);
						const onLoad = () => {
							cleanup();
							resolve();
						};
						const onError = () => {
							cleanup();
							reject(new Error('Image failed to load'));
						};
						const cleanup = () => {
							clearTimeout(timer);
							el.removeEventListener('load', onLoad);
							el.removeEventListener('error', onError);
						};
						el.addEventListener('load', onLoad, { once: true });
						el.addEventListener('error', onError, { once: true });
					});
				}
				const rawSrc = el.currentSrc || el.src;
				if (!rawSrc) return { success: false, error: 'Image has no src' };
				const src = await resolveBlobUrl(rawSrc);
				return { success: true, src, width: el.naturalWidth, height: el.naturalHeight };
			}

			if (el instanceof HTMLCanvasElement) {
				try {
					const dataUrl = el.toDataURL('image/png');
					return { success: true, src: dataUrl, width: el.width, height: el.height };
				} catch (e) {
					return { success: false, error: 'Cannot read canvas: ' + e.message };
				}
			}

			// Check for background-image
			const bg = getComputedStyle(el).backgroundImage;
			if (bg && bg !== 'none') {
				const match = bg.match(/url\\(["']?(.+?)["']?\\)/);
				if (match) {
					const src = await resolveBlobUrl(match[1]);
					return { success: true, src, width: 0, height: 0 };
				}
			}

			return { success: false, error: 'Element <' + el.tagName.toLowerCase() + '> is not an image, canvas, or element with background-image' };
		} catch (e) {
			return { success: false, error: e instanceof Error ? e.message : String(e) };
		}
	})()`;

	try {
		await chrome.userScripts.configureWorld({
			worldId: "sitegeist-extract-image",
			messaging: true,
		});
	} catch {
		// Already configured
	}

	const results = await chrome.userScripts.execute({
		js: [{ code }],
		target: { tabId, allFrames: false },
		world: "USER_SCRIPT",
		worldId: "sitegeist-extract-image",
		injectImmediately: true,
	});

	const injection = results?.[0];
	if (!injection) return "Failed to execute script in page";
	if (injection.error !== undefined) return injection.error;
	const result = injection.result as
		| { success: true; src: string; width?: number; height?: number }
		| { success: false; error: string }
		| undefined;
	if (!result) return "Failed to execute script in page";
	if (!result.success) return result.error;
	return { src: result.src, width: result.width || 0, height: result.height || 0 };
}

/**
 * Fetch an image URL from the extension context (has host_permissions),
 * resize it, and return as base64 ImageContent.
 */
async function fetchAndResizeImage(src: string, maxWidth: number, signal?: AbortSignal): Promise<ImageContent> {
	signal?.throwIfAborted();
	let blob: Blob;

	if (src.startsWith("data:")) {
		const response = await fetch(src, { signal });
		blob = await response.blob();
	} else {
		const response = await fetch(src, { credentials: "include", signal });
		if (!response.ok) throw new Error(`Failed to fetch image: ${response.status}`);
		blob = await response.blob();
	}

	signal?.throwIfAborted();
	const img = await createImageBitmap(blob);
	let outBlob: Blob;
	try {
		let w = img.width;
		let h = img.height;

		if (w > maxWidth) {
			h = Math.max(1, Math.round(h * (maxWidth / w)));
			w = Math.max(1, Math.round(maxWidth));
		} else {
			w = Math.max(1, w);
			h = Math.max(1, h);
		}

		const canvas = new OffscreenCanvas(w, h);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Failed to acquire 2D canvas context");
		ctx.drawImage(img, 0, 0, w, h);

		outBlob = await canvas.convertToBlob({ type: "image/png" });
	} finally {
		img.close();
	}

	const reader = new FileReader();
	const base64 = await new Promise<string>((resolve, reject) => {
		reader.onload = () => resolve((reader.result as string).split(",")[1]);
		reader.onerror = () => reject(reader.error || new Error("Failed to encode image as base64"));
		reader.onabort = () => reject(new Error("Image encoding aborted"));
		reader.readAsDataURL(outBlob);
	});

	return { type: "image", data: base64, mimeType: "image/png" };
}

async function captureScreenshot(maxWidth: number, windowId: number, signal?: AbortSignal): Promise<ImageContent> {
	signal?.throwIfAborted();
	const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
	return fetchAndResizeImage(dataUrl, maxWidth, signal);
}

export class ExtractImageTool implements AgentTool<typeof extractImageSchema, ExtractImageDetails> {
	name = "extract_image";
	label = "Extract Image";
	description = EXTRACT_IMAGE_DESCRIPTION;
	parameters = extractImageSchema;

	async execute(
		_toolCallId: string,
		params: unknown,
		signal?: AbortSignal,
	): Promise<AgentToolResult<ExtractImageDetails>> {
		signal?.throwIfAborted();
		const args = params as ExtractImageParams;
		if (args.maxWidth !== undefined && (!Number.isFinite(args.maxWidth) || args.maxWidth <= 0)) {
			throw new Error("maxWidth must be a positive number");
		}
		const maxWidth = args.maxWidth ?? 800;
		const content: (TextContent | ImageContent)[] = [];
		const details: ExtractImageDetails = { mode: args.mode, selector: args.selector };

		if (args.mode === "screenshot") {
			// Chrome can capture the selected tab in an unfocused window without stealing focus.
			const tab = await browserTarget.requireSelected();
			const image = await captureScreenshot(maxWidth, tab.windowId, signal);
			if ((await browserTarget.requireSelected()).id !== tab.id)
				throw new Error("Target changed during screenshot; retry.");
			content.push(image);
			content.push({ type: "text", text: `Screenshot captured (max ${maxWidth}px width)` });
		} else if (args.mode === "selector") {
			if (!args.selector) throw new Error("selector is required for 'selector' mode");
			const tab = await browserTarget.get();

			const info = await getImageInfoFromPage(tab.id, args.selector);
			if (typeof info === "string") throw new Error(info);

			const image = await fetchAndResizeImage(info.src, maxWidth, signal);
			content.push(image);
			content.push({
				type: "text",
				text: `Image extracted from "${args.selector}" (${info.width}x${info.height}, resized to max ${maxWidth}px)`,
			});
		} else {
			throw new Error(`Unknown extract_image mode: ${String(args.mode)}`);
		}

		return { content, details };
	}
}

// Renderer
const extractImageRenderer: ToolRenderer<ExtractImageParams, ExtractImageDetails> = {
	render(
		params: ExtractImageParams | undefined,
		result: ToolResultMessage<ExtractImageDetails> | undefined,
	): ToolRenderResult {
		const mode = params?.mode || "unknown";
		const selector = params?.selector || "";
		const label = mode === "screenshot" ? "Screenshot" : `Image: ${selector}`;
		const state = result ? (result.isError ? "error" : "complete") : "inprogress";

		const hasImage = result?.content?.some((c) => c.type === "image");

		return {
			content: html`
				${renderHeader(state, ImageIcon, label)}
				${
					hasImage
						? html`<div class="p-2">
							${result?.content
								?.filter((c) => c.type === "image")
								.map(
									(c) =>
										html`<img
											src="data:${(c as ImageContent).mimeType};base64,${(c as ImageContent).data}"
											class="max-w-full rounded"
										/>`,
								)}
						</div>`
						: ""
				}
			`,
			isCustom: false,
		};
	},
};

export function registerExtractImageRenderer() {
	registerToolRenderer("extract_image", extractImageRenderer);
}
