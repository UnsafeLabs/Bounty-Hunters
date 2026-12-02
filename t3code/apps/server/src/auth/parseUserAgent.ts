import type { AuthClientMetadata } from "@t3tools/contracts";

export interface ParsedUserAgent {
	readonly deviceName: string;
	readonly os: string | null;
	readonly browser: string | null;
	readonly deviceType: AuthClientMetadata["deviceType"];
}

const BROWSERS: ReadonlyArray<{ pattern: RegExp; name: (v: string) => string }> = [
	{ pattern: /Edg(?:e|A|iOS)?\/([\d.]+)/, name: (v) => `Edge ${v.split(".")[0]}` },
	{ pattern: /OPR\/([\d.]+)/, name: (v) => `Opera ${v.split(".")[0]}` },
	{ pattern: /Firefox\/([\d.]+)/, name: (v) => `Firefox ${v.split(".")[0]}` },
	{ pattern: /Chrome\/([\d.]+)/, name: (v) => `Chrome ${v.split(".")[0]}` },
	{ pattern: /Version\/([\d.]+).*Safari/, name: (v) => `Safari ${v.split(".")[0]}` },
];

const OSES: ReadonlyArray<{ pattern: RegExp; name: string }> = [
	{ pattern: /Windows NT 10\.0/, name: "Windows" },
	{ pattern: /Windows/, name: "Windows" },
	{ pattern: /iPhone/, name: "iOS" },
	{ pattern: /iPad/, name: "iPadOS" },
	{ pattern: /Android ([\d.]+)/, name: "Android" },
	{ pattern: /Mac OS X ([\d_]+)/, name: "macOS" },
	{ pattern: /Macintosh/, name: "macOS" },
	{ pattern: /CrOS/, name: "ChromeOS" },
	{ pattern: /Linux/, name: "Linux" },
];

/**
 * Parses a raw User-Agent header into structured device metadata and a friendly
 * `deviceName` (e.g. "Chrome 131 · macOS"). Unknown/absent agents degrade
 * gracefully instead of throwing.
 */
export function parseUserAgent(userAgent: string | null | undefined): ParsedUserAgent {
	if (!userAgent || userAgent.trim() === "") {
		return { deviceName: "Unknown device", os: null, browser: null, deviceType: "unknown" };
	}

	let browser: string | null = null;
	for (const { pattern, name } of BROWSERS) {
		const match = userAgent.match(pattern);
		if (match) {
			browser = name(match[1]);
			break;
		}
	}

	let os: string | null = null;
	for (const { pattern, name } of OSES) {
		const match = userAgent.match(pattern);
		if (match) {
			os = match[1] ? name.replace(/([\d.]+)$/, match[1].replaceAll("_", ".")) : name;
			break;
		}
	}

	let deviceType: AuthClientMetadata["deviceType"] = "desktop";
	if (/Mobile|iPhone|Android.*Mobile/.test(userAgent)) {
		deviceType = "mobile";
	} else if (/iPad|Tablet|Android(?!.*Mobile)/.test(userAgent)) {
		deviceType = "tablet";
	} else if (/bot|crawler|spider|curl|wget|python-requests/i.test(userAgent)) {
		deviceType = "bot";
	}

	const parts = [browser, os].filter(Boolean) as string[];
	const deviceName = parts.length > 0 ? parts.join(" · ") : "Unknown device";

	return { deviceName, os, browser, deviceType };
}
