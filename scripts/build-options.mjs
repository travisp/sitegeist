import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// pi-web-ui 0.75 imports legacy pi-ai globals that moved to the compat entry point.
const piWebUiCompatPlugin = {
	name: "pi-web-ui-compat",
	setup(build) {
		build.onResolve({ filter: /^@earendil-works\/pi-ai$/ }, (args) => {
			if (!args.importer.includes("@earendil-works/pi-web-ui")) return;

			return build.resolve("@earendil-works/pi-ai/compat", {
				kind: args.kind,
				resolveDir: args.resolveDir,
			});
		});
		// Sandboxed HTML may open websites, never privileged extension pages or executable URL schemes.
		// Also track and remove window message listeners when the sandbox reloads or disconnects.
		build.onLoad({ filter: /\/SandboxedIframe\.js$/ }, async (args) => {
			if (!args.path.includes("/@earendil-works/pi-web-ui/dist/")) return;
			let source = await readFile(args.path, "utf8");
			const condition = 'e.data.type === "open-external-url" && e.source === this.iframe?.contentWindow';
			if (source.split(condition).length !== 3) {
				throw new Error(`Expected two sandbox URL handlers in ${args.path}; review the pinned web UI adaptation`);
			}
			source = source.replaceAll(
				condition,
				`${condition} && typeof e.data.url === "string" && /^https?:\\/\\//i.test(e.data.url)`,
			);
			const disconnectRemove = "        this.iframe?.remove();\n    }\n    /**";
			if (source.split(disconnectRemove).length !== 2) {
				throw new Error(`Expected disconnectedCallback in ${args.path}; review the pinned web UI adaptation`);
			}
			source = source.replace(
				disconnectRemove,
				"        this._sitegeistCleanupListeners?.();\n        this._sitegeistCleanupListeners = undefined;\n        this.iframe?.remove();\n    }\n    /**",
			);
			const sandboxUrlAttach =
				'        window.addEventListener("message", readyHandler);\n        window.addEventListener("message", errorHandler);';
			if (source.split(sandboxUrlAttach).length !== 2) {
				throw new Error(
					`Expected loadViaSandboxUrl listeners in ${args.path}; review the pinned web UI adaptation`,
				);
			}
			source = source.replace(
				'        window.addEventListener("message", externalUrlHandler);\n        // Listen for sandbox-ready',
				'        this._sitegeistCleanupListeners?.();\n        window.addEventListener("message", externalUrlHandler);\n        // Listen for sandbox-ready',
			);
			source = source.replace(
				sandboxUrlAttach,
				`${sandboxUrlAttach}\n        this._sitegeistCleanupListeners = () => {\n            window.removeEventListener("message", externalUrlHandler);\n            window.removeEventListener("message", readyHandler);\n            window.removeEventListener("message", errorHandler);\n        };`,
			);
			const srcdocAttach =
				'        window.addEventListener("message", externalUrlHandler);\n        this.appendChild(this.iframe);';
			if (source.split(srcdocAttach).length !== 2) {
				throw new Error(`Expected loadViaSrcdoc listener in ${args.path}; review the pinned web UI adaptation`);
			}
			source = source.replace(
				srcdocAttach,
				'        this._sitegeistCleanupListeners?.();\n        window.addEventListener("message", externalUrlHandler);\n        this._sitegeistCleanupListeners = () => {\n            window.removeEventListener("message", externalUrlHandler);\n        };\n        this.appendChild(this.iframe);',
			);
			return {
				contents: source,
				loader: "js",
			};
		});
		// Artifact commands report validation errors as text; do not replay those failures on session restore.
		build.onLoad({ filter: /\/artifacts\.js$/ }, async (args) => {
			if (!args.path.includes("/@earendil-works/pi-web-ui/dist/tools/artifacts/")) return;
			const source = await readFile(args.path, "utf8");
			const condition = 'm.role === "toolResult" && m.toolName === artifactToolName && !m.isError';
			if (source.split(condition).length !== 2) {
				throw new Error(
					`Expected one artifact replay condition in ${args.path}; review the pinned web UI adaptation`,
				);
			}
			return {
				contents: source.replace(
					condition,
					`${condition} && !m.content.some((block) => block.type === "text" && block.text.startsWith("Error:"))`,
				),
				loader: "js",
			};
		});
		// Expand file picker accepted types in MessageEditor to include CSV and common text/code/config files.
		build.onLoad({ filter: /\/MessageEditor\.js$/ }, async (args) => {
			if (!args.path.includes("/@earendil-works/pi-web-ui/dist/components/")) return;
			const source = await readFile(args.path, "utf8");
			const originalAccept =
				'this.acceptedTypes = "image/*,application/pdf,.docx,.pptx,.xlsx,.xls,.txt,.md,.json,.xml,.html,.css,.js,.ts,.jsx,.tsx,.yml,.yaml";';
			if (source.split(originalAccept).length !== 2) {
				throw new Error(`Expected acceptedTypes default in ${args.path}; review the pinned web UI adaptation`);
			}
			const expandedAccept = [
				"image/*",
				"text/*",
				"application/pdf",
				"application/json",
				"application/xml",
				".docx,.pptx,.xlsx,.xls",
				".csv,.tsv,.txt,.md,.markdown,.mdx,.json,.jsonl,.ndjson,.xml,.svg,.html,.htm,.css,.scss,.sass,.less",
				".js,.mjs,.cjs,.ts,.mts,.cts,.jsx,.tsx,.vue,.svelte,.astro",
				".yml,.yaml,.toml,.ini,.cfg,.conf,.env,.log,.sql,.graphql,.gql,.proto,.diff,.patch",
				".sh,.bash,.zsh,.py,.rb,.go,.rs,.java,.kt,.swift,.c,.cpp,.h,.hpp,.cs,.php,.r,.lua,.zig,.tf,.hcl,.nix",
			].join(",");
			return {
				contents: source.replace(originalAccept, `this.acceptedTypes = ${JSON.stringify(expandedAccept)};`),
				loader: "js",
			};
		});
		// PDF.js 6 moved document destruction to its loading task. Adapt the pinned web UI's three callers,
		// and expand attachment-utils.js to accept CSV, code/config extensions, and generic UTF-8 text files.
		build.onLoad({ filter: /\/(attachment-utils|AttachmentOverlay|PdfArtifact)\.js$/ }, async (args) => {
			if (!args.path.includes("/@earendil-works/pi-web-ui/dist/")) return;
			let source = await readFile(args.path, "utf8");
			if (source.split("pdf.destroy();").length !== 2) {
				throw new Error(`Expected one PDF cleanup call in ${args.path}; review the pinned web UI adaptation`);
			}
			source = source.replace("pdf.destroy();", "await pdf.loadingTask.destroy();");

			if (args.path.endsWith("/attachment-utils.js")) {
				const excelCondition =
					'    if (excelMimeTypes.includes(mimeType) ||\n        detectedFileName.toLowerCase().endsWith(".xlsx") ||\n        detectedFileName.toLowerCase().endsWith(".xls")) {';
				if (source.split(excelCondition).length !== 2) {
					throw new Error(`Expected Excel MIME check in ${args.path}; review the pinned web UI adaptation`);
				}
				source = source.replace(
					excelCondition,
					'    const lowerName = detectedFileName.toLowerCase();\n    const isCsvOrTsv = lowerName.endsWith(".csv") || lowerName.endsWith(".tsv");\n    if (!isCsvOrTsv && (excelMimeTypes.includes(mimeType) || lowerName.endsWith(".xlsx") || lowerName.endsWith(".xls"))) {',
				);

				const imageCondition = '    if (mimeType.startsWith("image/")) {';
				if (source.split(imageCondition).length !== 2) {
					throw new Error(`Expected image MIME check in ${args.path}; review the pinned web UI adaptation`);
				}
				source = source.replace(
					imageCondition,
					'    if (mimeType.startsWith("image/") && mimeType !== "image/svg+xml" && !lowerName.endsWith(".svg")) {',
				);

				const textBlock = `    // Check if it's a text document
    const textExtensions = [
        ".txt",
        ".md",
        ".json",
        ".xml",
        ".html",
        ".css",
        ".js",
        ".ts",
        ".jsx",
        ".tsx",
        ".yml",
        ".yaml",
    ];
    const isTextFile = mimeType.startsWith("text/") || textExtensions.some((ext) => detectedFileName.toLowerCase().endsWith(ext));
    if (isTextFile) {
        const decoder = new TextDecoder();
        const text = decoder.decode(arrayBuffer);
        return {
            id,
            type: "document",
            fileName: detectedFileName,
            mimeType: mimeType.startsWith("text/") ? mimeType : "text/plain",
            size,
            content: base64Content,
            extractedText: text,
        };
    }
    throw new Error(\`Unsupported file type: \${mimeType}\`);`;

				if (source.split(textBlock).length !== 2) {
					throw new Error(`Expected text attachment block in ${args.path}; review the pinned web UI adaptation`);
				}

				const expandedTextBlock = `    // Check if it's a text-like document (CSV, TSV, config, source code, or valid UTF-8 text)
    const textExtensions = [
        ".txt", ".md", ".markdown", ".mdx", ".csv", ".tsv",
        ".json", ".jsonl", ".ndjson", ".xml", ".svg", ".html", ".htm",
        ".css", ".scss", ".sass", ".less",
        ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx", ".vue", ".svelte", ".astro",
        ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf", ".env", ".log",
        ".sql", ".graphql", ".gql", ".proto", ".diff", ".patch",
        ".sh", ".bash", ".zsh", ".fish", ".ps1", ".bat", ".cmd",
        ".py", ".rb", ".go", ".rs", ".java", ".kt", ".kts", ".swift",
        ".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".cs", ".php", ".pl", ".r", ".lua", ".zig",
        ".ex", ".exs", ".erl", ".hs", ".scala", ".clj", ".dart",
        ".tf", ".tfvars", ".hcl", ".nix", ".dockerfile", ".gitignore", ".gitattributes", ".editorconfig", ".npmrc", ".prettierrc", ".eslintrc",
    ];
    const textMimeTypes = new Set([
        "application/json",
        "application/ld+json",
        "application/xml",
        "application/xhtml+xml",
        "application/javascript",
        "application/x-javascript",
        "application/typescript",
        "application/x-yaml",
        "application/yaml",
        "application/toml",
        "application/sql",
        "application/csv",
        "application/x-sh",
        "image/svg+xml",
    ]);
    const baseMime = mimeType.split(";", 1)[0].trim().toLowerCase();
    const matchesKnownText = baseMime.startsWith("text/") || textMimeTypes.has(baseMime) || textExtensions.some((ext) => lowerName.endsWith(ext));
    let decodedText;
    if (matchesKnownText) {
        decodedText = new TextDecoder().decode(arrayBuffer);
    } else if (!uint8Array.includes(0)) {
        try {
            const candidate = new TextDecoder("utf-8", { fatal: true }).decode(uint8Array);
            const sampleLen = Math.min(candidate.length, 4096);
            let suspiciousControls = 0;
            for (let i = 0; i < sampleLen; i++) {
                const code = candidate.charCodeAt(i);
                if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c && code !== 0x08) {
                    suspiciousControls++;
                }
            }
            if (sampleLen === 0 || suspiciousControls / sampleLen < 0.02) {
                decodedText = candidate;
            }
        } catch {
            // Not valid UTF-8 text; fall through to unsupported file error.
        }
    }
    if (decodedText !== undefined) {
        const resolvedMimeType = lowerName.endsWith(".csv")
            ? "text/csv"
            : lowerName.endsWith(".tsv")
                ? "text/tab-separated-values"
                : lowerName.endsWith(".md") || lowerName.endsWith(".markdown")
                    ? "text/markdown"
                    : lowerName.endsWith(".json")
                        ? "application/json"
                        : baseMime.startsWith("text/")
                            ? baseMime
                            : "text/plain";
        return {
            id,
            type: "document",
            fileName: detectedFileName,
            mimeType: resolvedMimeType,
            size,
            content: base64Content,
            extractedText: decodedText,
        };
    }
    throw new Error(\`Unsupported file type: \${mimeType}\`);`;

				source = source.replace(textBlock, expandedTextBlock);
			}

			return { contents: source, loader: "js" };
		});
	},
};

// Shared by the extension build and the browser integration tests.
export function createBuildOptions(isWatch = false) {
	return {
		absWorkingDir: packageRoot,
		entryPoints: {
			sidepanel: join(packageRoot, "src/sidepanel.ts"),
			artifact: join(packageRoot, "src/artifact.ts"),
			debug: join(packageRoot, "src/debug.ts"),
			icons: join(packageRoot, "src/icons.ts"),
			background: join(packageRoot, "src/background.ts"),
		},
		bundle: true,
		outdir: join(packageRoot, "dist-chrome"),
		format: "esm",
		target: ["chrome120"],
		platform: "browser",
		sourcemap: isWatch ? "inline" : true,
		entryNames: "[name]",
		loader: { ".ts": "ts", ".tsx": "tsx" },
		define: {
			"process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? (isWatch ? "development" : "production")),
			"process.env.TARGET_BROWSER": JSON.stringify("chrome"),
			global: "globalThis",
		},
		inject: [join(packageRoot, "scripts/process-shim.js")],
		plugins: [piWebUiCompatPlugin],
		// Force all mini-lit and lit imports to resolve to sitegeist's node_modules.
		alias: {
			process: join(packageRoot, "scripts/process-shim.js"),
			"@mariozechner/mini-lit": join(packageRoot, "node_modules/@mariozechner/mini-lit"),
			lit: join(packageRoot, "node_modules/lit"),
			"lit/decorators.js": join(packageRoot, "node_modules/lit/decorators.js"),
			"lit/directives/class-map.js": join(packageRoot, "node_modules/lit/directives/class-map.js"),
			"lit/directives/unsafe-html.js": join(packageRoot, "node_modules/lit/directives/unsafe-html.js"),
		},
	};
}
