/**
 * Canonicalizes an `http(s)` resource or issuer URL: lowercase scheme/host, default port stripped
 * by the URL parser, no trailing slash on the path, and no userinfo, query, fragment, or `//` in
 * the path. Returns `undefined` when `raw` does not satisfy these rules.
 */
export function tryCanonicalizeResourceUrl(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (trimmed.includes("?") || trimmed.includes("#")) return undefined;

	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		if (parsed.username || parsed.password) return undefined;
		const afterScheme = trimmed.slice(parsed.protocol.length + 2);
		const authority = afterScheme.split("/")[0];
		if (authority.includes("@")) return undefined;
		if (parsed.search || parsed.hash) return undefined;
		if (parsed.pathname.includes("//")) return undefined;
		const pathname = parsed.pathname.replace(/\/+$/, "");
		return `${parsed.protocol}//${parsed.host}${pathname}`;
	} catch {
		return undefined;
	}
}

/**
 * Canonicalizes an `http(s)` resource or issuer URL, throwing when `raw` is invalid.
 */
export function canonicalizeResourceUrl(raw: string): string {
	const canonical = tryCanonicalizeResourceUrl(raw);
	if (!canonical) {
		throw new Error(`Invalid resource URL: ${raw}`);
	}
	return canonical;
}
