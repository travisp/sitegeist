/**
 * Browser-based OAuth flows for Chrome extensions.
 *
 * Instead of spawning a local HTTP server, we:
 * 1. Open the auth URL in a new tab
 * 2. Watch for the tab to redirect to localhost (which fails to load)
 * 3. Extract code/state from the URL
 * 4. Exchange the code for tokens via fetch
 */

const DEFAULT_OAUTH_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_TIMEOUT_MS = 30_000;

/**
 * Open an auth URL in a new tab and wait for the redirect to the expected callback URL.
 * Returns the redirect URL with code/state params.
 */
export async function waitForOAuthRedirect(
	authUrl: string,
	expectedRedirect: string,
	options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<URL> {
	const { signal, timeoutMs = DEFAULT_OAUTH_TIMEOUT_MS } = options;
	signal?.throwIfAborted();

	const expectedUrl = expectedRedirect.includes("://") ? new URL(expectedRedirect) : null;
	const expectedHost = expectedUrl ? expectedUrl.host : expectedRedirect;

	const matchesRedirect = (rawUrl: string | undefined): URL | null => {
		if (!rawUrl) return null;
		let url: URL;
		try {
			url = new URL(rawUrl);
		} catch {
			return null;
		}
		if (expectedUrl) {
			if (
				url.protocol !== expectedUrl.protocol ||
				url.host !== expectedUrl.host ||
				url.pathname !== expectedUrl.pathname
			) {
				return null;
			}
		} else if (url.host !== expectedHost) {
			return null;
		}
		return url;
	};

	return new Promise<URL>((resolve, reject) => {
		let tabId: number | undefined;
		let settled = false;

		const cleanup = () => {
			clearTimeout(timeout);
			chrome.tabs.onUpdated.removeListener(onUpdated);
			chrome.tabs.onRemoved.removeListener(onRemoved);
			signal?.removeEventListener("abort", onAbort);
		};

		const finish = (url: URL) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (tabId !== undefined) chrome.tabs.remove(tabId).catch(() => {});
			resolve(url);
		};

		const fail = (error: Error, closeTab = false) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (closeTab && tabId !== undefined) chrome.tabs.remove(tabId).catch(() => {});
			reject(error);
		};

		const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.OnUpdatedInfo) => {
			if (tabId === undefined || updatedTabId !== tabId || !changeInfo.url) return;
			const matched = matchesRedirect(changeInfo.url);
			if (matched) finish(matched);
		};

		const onRemoved = (removedTabId: number) => {
			if (tabId === undefined || removedTabId !== tabId) return;
			fail(new Error("Auth tab was closed before completing login"));
		};

		const onAbort = () => {
			fail(new Error("OAuth login cancelled"), true);
		};

		const timeout = setTimeout(() => {
			fail(new Error("OAuth login timed out"), true);
		}, timeoutMs);

		// Attach listeners BEFORE creating the tab so fast SSO redirects cannot race past them.
		chrome.tabs.onUpdated.addListener(onUpdated);
		chrome.tabs.onRemoved.addListener(onRemoved);
		signal?.addEventListener("abort", onAbort, { once: true });

		chrome.tabs
			.create({ url: authUrl, active: true })
			.then((tab) => {
				if (settled) {
					if (tab.id !== undefined) chrome.tabs.remove(tab.id).catch(() => {});
					return;
				}
				if (tab.id === undefined) {
					fail(new Error("Failed to create auth tab"));
					return;
				}
				tabId = tab.id;
				const immediateMatch = matchesRedirect(tab.url || tab.pendingUrl);
				if (immediateMatch) finish(immediateMatch);
			})
			.catch((error) => {
				fail(error instanceof Error ? error : new Error(String(error)));
			});
	});
}

/**
 * Generate PKCE code verifier and challenge using Web Crypto API.
 */
export async function generatePKCE(): Promise<{ verifier: string; challenge: string }> {
	const verifierBytes = new Uint8Array(32);
	crypto.getRandomValues(verifierBytes);
	const verifier = base64urlEncode(verifierBytes);

	const data = new TextEncoder().encode(verifier);
	const hashBuffer = await crypto.subtle.digest("SHA-256", data);
	const challenge = base64urlEncode(new Uint8Array(hashBuffer));

	return { verifier, challenge };
}

/**
 * Generate a random state string.
 */
export function generateState(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return base64urlEncode(bytes);
}

function base64urlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

/**
 * Create a timeout-bounded AbortSignal optionally linked to an external signal.
 */
export function fetchWithTimeout(
	url: string,
	init: RequestInit,
	timeoutMs = DEFAULT_TOKEN_TIMEOUT_MS,
	externalSignal?: AbortSignal,
): Promise<Response> {
	const controller = new AbortController();
	const onExternalAbort = () => controller.abort(externalSignal?.reason);
	if (externalSignal) {
		if (externalSignal.aborted) {
			controller.abort(externalSignal.reason);
		} else {
			externalSignal.addEventListener("abort", onExternalAbort, { once: true });
		}
	}
	const timer = setTimeout(() => controller.abort(new Error("OAuth request timed out")), timeoutMs);
	return fetch(url, { ...init, signal: controller.signal }).finally(() => {
		clearTimeout(timer);
		externalSignal?.removeEventListener("abort", onExternalAbort);
	});
}

/**
 * Post a token request (JSON or application/x-www-form-urlencoded) with a request timeout.
 */
export async function postTokenRequest(
	url: string,
	body: Record<string, string>,
	options: { contentType?: "json" | "form"; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
	const { contentType = "json", signal, timeoutMs = DEFAULT_TOKEN_TIMEOUT_MS } = options;
	const response = await fetchWithTimeout(
		url,
		{
			method: "POST",
			headers: {
				"Content-Type": contentType === "form" ? "application/x-www-form-urlencoded" : "application/json",
			},
			body: contentType === "form" ? new URLSearchParams(body).toString() : JSON.stringify(body),
		},
		timeoutMs,
		signal,
	);

	if (!response.ok) {
		throw new Error(`Token request failed: ${response.status} ${await response.text()}`);
	}

	return response.json();
}
