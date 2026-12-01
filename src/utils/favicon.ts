/**
 * Get favicon URL for a domain using Google's favicon service.
 * @param domainPattern Domain pattern (e.g., 'slack.com', 'github.com/*', '*.google.com')
 * @param size Favicon size in pixels (default: 32)
 * @returns URL to the favicon image
 */
export function getFaviconUrl(domainPattern: string, size: number = 32): string {
	// Extract base domain from pattern (remove scheme, wildcards, leading dots, and paths)
	const domain = domainPattern
		.trim()
		.replace(/^https?:\/\//i, "")
		.replace(/\*/g, "")
		.replace(/^\.+/, "")
		.split("/")[0];
	// Use Google's favicon service
	return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=${size}`;
}
