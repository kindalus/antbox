/**
 * Canonicalizes an `http(s)` resource or issuer URL: lowercase scheme/host, default port stripped
 * by the URL parser, no trailing slash on the path, and no fragment.
 * Returns `undefined` when `raw` is not a valid `http(s)` URL without a fragment.
 */
export function tryCanonicalizeResourceUrl(raw: string): string | undefined {
	try {
		const parsed = new URL(raw.trim());
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		if (parsed.hash) return undefined;
		const pathname = parsed.pathname.replace(/\/+$/, "");
		return `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}`;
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
