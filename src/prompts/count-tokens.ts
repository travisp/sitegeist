#!/usr/bin/env tsx
/**
 * Count tokens in system prompts using Anthropic's token counter API
 */
import { pathToFileURL } from "node:url";
import {
	ARTIFACTS_RUNTIME_PROVIDER_DESCRIPTION_RO,
	ARTIFACTS_RUNTIME_PROVIDER_DESCRIPTION_RW,
	ATTACHMENTS_RUNTIME_DESCRIPTION,
} from "@earendil-works/pi-web-ui";
import {
	ARTIFACTS_TOOL_DESCRIPTION,
	EXTRACT_DOCUMENT_DESCRIPTION,
} from "../../node_modules/@earendil-works/pi-web-ui/dist/prompts/prompts.js";
import {
	ASK_USER_WHICH_ELEMENT_TOOL_DESCRIPTION,
	BROWSERJS_RUNTIME_PROVIDER_DESCRIPTION,
	NATIVE_INPUT_EVENTS_DESCRIPTION,
	NAVIGATE_RUNTIME_PROVIDER_DESCRIPTION,
	NAVIGATE_TOOL_DESCRIPTION,
	REPL_TOOL_DESCRIPTION,
	SKILL_TOOL_DESCRIPTION,
	SYSTEM_PROMPT,
} from "./prompts.js";

// Runtime provider descriptions with labels for logging
const runtimeProviders = [
	{ name: "ARTIFACTS_RW", description: ARTIFACTS_RUNTIME_PROVIDER_DESCRIPTION_RW },
	{ name: "ARTIFACTS_RO", description: ARTIFACTS_RUNTIME_PROVIDER_DESCRIPTION_RO },
	{ name: "ATTACHMENTS", description: ATTACHMENTS_RUNTIME_DESCRIPTION },
	{ name: "NATIVE_INPUT_EVENTS", description: NATIVE_INPUT_EVENTS_DESCRIPTION },
	{ name: "BROWSERJS", description: BROWSERJS_RUNTIME_PROVIDER_DESCRIPTION },
	{ name: "NAVIGATE", description: NAVIGATE_RUNTIME_PROVIDER_DESCRIPTION },
];

export interface AnthropicToolDefinition {
	name: string;
	description: string;
	input_schema: Record<string, unknown>;
}

// Tool definitions matching sidepanel.ts
export const TOOL_DEFINITIONS: AnthropicToolDefinition[] = [
	{
		name: "artifacts",
		description: ARTIFACTS_TOOL_DESCRIPTION([
			ARTIFACTS_RUNTIME_PROVIDER_DESCRIPTION_RO,
			ATTACHMENTS_RUNTIME_DESCRIPTION,
		]),
		input_schema: {
			type: "object",
			properties: {
				command: {
					type: "string",
					enum: ["create", "update", "rewrite", "get", "delete", "logs"],
					description: "Command to perform",
				},
				filename: {
					type: "string",
					description: "Filename of the artifact",
				},
				content: {
					type: "string",
					description: "Content of the artifact (for create/rewrite)",
				},
				old_str: {
					type: "string",
					description: "Existing string to replace (for update)",
				},
				new_str: {
					type: "string",
					description: "Replacement string (for update)",
				},
			},
			required: ["command", "filename"],
		},
	},
	{
		name: "navigate",
		description: NAVIGATE_TOOL_DESCRIPTION,
		input_schema: {
			type: "object",
			properties: {
				url: {
					type: "string",
					description: "URL to navigate to (in current tab or new tab if newTab is true)",
				},
				newTab: {
					type: "boolean",
					description: "Set to true to open URL in a new tab instead of current tab",
				},
				listTabs: {
					type: "boolean",
					description: "Set to true to list tabs in the working window",
				},
				switchToTab: {
					type: "number",
					description:
						"Tab ID in the working window (get IDs from listTabs); selects the tab without focusing the window",
				},
			},
		},
	},
	{
		name: "ask_user_which_element",
		description: ASK_USER_WHICH_ELEMENT_TOOL_DESCRIPTION,
		input_schema: {
			type: "object",
			properties: {
				message: {
					type: "string",
					description:
						"Optional message to show the user while they select the element (e.g., 'Please click the table you want to extract')",
				},
			},
		},
	},
	{
		name: "repl",
		description: REPL_TOOL_DESCRIPTION(runtimeProviders.map((p) => p.description)),
		input_schema: {
			type: "object",
			properties: {
				title: {
					type: "string",
					description:
						"Brief title describing what the code snippet tries to achieve in active form, e.g. 'Calculating sum'",
				},
				code: {
					type: "string",
					description: "JavaScript code to execute",
				},
			},
			required: ["title", "code"],
		},
	},
	{
		name: "read_raw_tool_result",
		description:
			"Read or search raw preserved output from a previous compacted REPL result or page research transcript.",
		input_schema: {
			type: "object",
			properties: {
				toolCallId: { type: "string" },
				query: { type: "string" },
				offset: { type: "number" },
				limit: { type: "number" },
			},
		},
	},
	{
		name: "research_page",
		description: "Inspect the current page in read-only mode to understand UI controls, dialogs, and structure.",
		input_schema: {
			type: "object",
			properties: {
				question: { type: "string", description: "What to investigate on the current page" },
			},
			required: ["question"],
		},
	},
	{
		name: "skill",
		description: SKILL_TOOL_DESCRIPTION,
		input_schema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["get", "list", "create", "rewrite", "update", "delete"],
					description: "Action to perform",
				},
				name: {
					type: "string",
					description: "Skill name",
				},
				url: {
					type: "string",
					description: "URL to filter skills by (for list action)",
				},
				includeLibraryCode: {
					type: "boolean",
					description: "Include library code in response (for get action)",
				},
				data: {
					type: "object",
					description: "Skill data (for create/rewrite actions)",
				},
				updates: {
					type: "object",
					description: "Field replacements to apply (for update action)",
				},
			},
			required: ["action"],
		},
	},
	{
		name: "extract_document",
		description: EXTRACT_DOCUMENT_DESCRIPTION,
		input_schema: {
			type: "object",
			properties: {
				url: {
					type: "string",
					description: "URL of the document to extract text from (PDF, DOCX, XLSX, or PPTX)",
				},
			},
			required: ["url"],
		},
	},
	{
		name: "extract_image",
		description: "Extract images from the current page via CSS selector or visible tab screenshot.",
		input_schema: {
			type: "object",
			properties: {
				mode: { type: "string", enum: ["selector", "screenshot"] },
				selector: { type: "string" },
				maxWidth: { type: "number" },
			},
			required: ["mode"],
		},
	},
];

interface TokenCountRequest {
	model: string;
	system: string;
	messages: Array<{ role: "user"; content: string }>;
	tools?: AnthropicToolDefinition[];
}

interface TokenCountResponse {
	input_tokens: number;
}

const DEFAULT_MODEL = "claude-sonnet-4-6";
const PROBE_MESSAGE = "test";

async function countTokens(
	apiKey: string,
	system: string,
	message = PROBE_MESSAGE,
	tools?: AnthropicToolDefinition[],
): Promise<number> {
	const body: TokenCountRequest = {
		model: DEFAULT_MODEL,
		system,
		messages: [
			{
				role: "user",
				content: message,
			},
		],
	};

	if (tools && tools.length > 0) {
		body.tools = tools;
	}

	const response = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-api-key": apiKey,
			"anthropic-version": "2023-06-01",
		},
		body: JSON.stringify(body),
	});

	if (!response.ok) {
		const error = await response.text();
		throw new Error(`API error: ${response.status} ${error}`);
	}

	const data = (await response.json()) as TokenCountResponse;
	return data.input_tokens;
}

async function main() {
	const apiKey = process.env.ANTHROPIC_API_KEY;
	if (!apiKey) {
		console.error("Error: ANTHROPIC_API_KEY environment variable not set");
		process.exitCode = 1;
		return;
	}

	console.log(`Counting tokens in prompts using ${DEFAULT_MODEL}...\n`);
	console.log("NOTE: These counts reflect base token usage.");
	console.log("Actual production usage may be higher due to:");
	console.log("- Prompt caching overhead (reported as cache writes)");
	console.log("- Additional message context and metadata\n");

	// Tool definitions match actual tools used in sidepanel.ts
	const tools = TOOL_DEFINITIONS;

	console.log("=== System Prompt ===");
	const systemTokens = await countTokens(apiKey, SYSTEM_PROMPT, PROBE_MESSAGE);
	console.log(`SYSTEM_PROMPT: ${systemTokens.toLocaleString()} tokens\n`);

	console.log("=== System + Tools ===");
	const systemPlusToolsTokens = await countTokens(apiKey, SYSTEM_PROMPT, PROBE_MESSAGE, tools);
	console.log(`SYSTEM_PROMPT + all tools: ${systemPlusToolsTokens.toLocaleString()} tokens`);
	console.log(`Tools overhead: ${(systemPlusToolsTokens - systemTokens).toLocaleString()} tokens\n`);

	console.log("=== Individual Tool Descriptions ===");
	for (const tool of tools) {
		const tokens = await countTokens(apiKey, tool.description);
		console.log(`${tool.name}: ${tokens.toLocaleString()} tokens`);
	}

	console.log("\n=== Runtime Provider Descriptions ===");
	for (const provider of runtimeProviders) {
		const tokens = await countTokens(apiKey, provider.description);
		console.log(`${provider.name}: ${tokens.toLocaleString()} tokens`);
	}

	console.log("\n=== Total ===");
	console.log(`Complete agent setup: ${systemPlusToolsTokens.toLocaleString()} tokens`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error) => {
		console.error("Token count failed:", error);
		process.exitCode = 1;
	});
}
