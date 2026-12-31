export const REST_CORS_ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
export const REST_CORS_ALLOW_HEADERS = "Content-Type, Authorization, X-Tenant";
export const WEBDAV_CORS_ALLOW_METHODS =
	"OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, MKCOL, COPY, MOVE, LOCK, UNLOCK";
export const WEBDAV_CORS_ALLOW_HEADERS =
	"Authorization, Content-Type, Depth, Destination, If, If-Modified-Since, If-None-Match, If-Match, Lock-Token, Overwrite, Timeout, User-Agent, X-File-Name, X-Requested-With";
export const CORS_MAX_AGE = "86400";

/**
 * Canonicalizes an `http(s)` origin (`scheme://host[:port]`): lowercase scheme and host,
 * default ports (`:80` for http, `:443` for https) stripped, and rejects paths (including
 * trailing `/`), queries, fragments, userinfo, whitespace, or non-http(s) schemes (including
 * `"null"` and `"*"`).
 */
export function tryCanonicalizeOrigin(raw: string): string | undefined {
	if (!raw || /\s/.test(raw)) return undefined;
	if (!/^https?:\/\//i.test(raw)) return undefined;
	if (raw.includes("?") || raw.includes("#") || raw.includes("@")) return undefined;

	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		if (parsed.username || parsed.password) return undefined;
		const afterScheme = raw.slice(parsed.protocol.length + 2);
		if (!afterScheme || afterScheme.includes("/") || afterScheme.includes("\\")) {
			return undefined;
		}
		if (parsed.origin === "null") return undefined;
		return parsed.origin;
	} catch {
		return undefined;
	}
}

export function buildAllowedOriginSet(origins?: readonly string[]): ReadonlySet<string> {
	const set = new Set<string>();
	if (!origins) return set;
	for (const origin of origins) {
		const canonical = tryCanonicalizeOrigin(origin.trim());
		if (canonical) set.add(canonical);
	}
	return set;
}

export function appendVaryHeader(headers: Headers, token: string): void {
	const existing = headers.get("Vary");
	if (!existing) {
		headers.set("Vary", token);
		return;
	}
	const parts = existing.split(",").map((part) => part.trim()).filter(Boolean);
	if (!parts.some((part) => part.toLowerCase() === token.toLowerCase())) {
		parts.push(token);
		headers.set("Vary", parts.join(", "));
	}
}

export interface ResolvedCorsOrigin {
	allowOrigin: string;
	allowCredentials: boolean;
	varyByOrigin: boolean;
}

/**
 * Resolves the CORS origin policy for a request.
 *
 * - Origin in allowlist -> echoes the validated origin with `Access-Control-Allow-Credentials: true`
 *   and `Vary: Origin`.
 * - Origin outside allowlist or absent -> `Access-Control-Allow-Origin: *` without credentials;
 *   still sets `Vary: Origin` whenever the allowlist is non-empty (because the response varies on
 *   `Origin`).
 */
export function resolveCorsOrigin(
	origin: string | null,
	allowedOrigins: ReadonlySet<string>,
): ResolvedCorsOrigin {
	const varyByOrigin = allowedOrigins.size > 0;
	if (origin) {
		const canonical = tryCanonicalizeOrigin(origin);
		if (canonical && allowedOrigins.has(canonical)) {
			return {
				allowOrigin: origin,
				allowCredentials: true,
				varyByOrigin: true,
			};
		}
	}

	return {
		allowOrigin: "*",
		allowCredentials: false,
		varyByOrigin,
	};
}

export function applyCorsOriginHeaders(
	headers: Headers,
	origin: string | null,
	allowedOrigins: ReadonlySet<string>,
): void {
	const resolved = resolveCorsOrigin(origin, allowedOrigins);
	headers.set("Access-Control-Allow-Origin", resolved.allowOrigin);
	if (resolved.allowCredentials) {
		headers.set("Access-Control-Allow-Credentials", "true");
	} else {
		headers.delete("Access-Control-Allow-Credentials");
	}
	if (resolved.varyByOrigin) {
		appendVaryHeader(headers, "Origin");
	}
}

export function applyRestCorsHeaders(
	headers: Headers,
	origin: string | null,
	allowedOrigins: ReadonlySet<string>,
	preflight = false,
): void {
	applyCorsOriginHeaders(headers, origin, allowedOrigins);
	headers.set("Access-Control-Allow-Methods", REST_CORS_ALLOW_METHODS);
	headers.set("Access-Control-Allow-Headers", REST_CORS_ALLOW_HEADERS);
	if (preflight) {
		headers.set("Access-Control-Max-Age", CORS_MAX_AGE);
	}
}

export function applyWebdavCorsHeaders(
	headers: Headers,
	origin: string | null,
	allowedOrigins: ReadonlySet<string>,
	preflight = false,
): void {
	applyCorsOriginHeaders(headers, origin, allowedOrigins);
	headers.set("Access-Control-Allow-Methods", WEBDAV_CORS_ALLOW_METHODS);
	headers.set("Access-Control-Allow-Headers", WEBDAV_CORS_ALLOW_HEADERS);
	if (preflight) {
		headers.set("Access-Control-Max-Age", CORS_MAX_AGE);
	}
}
