import { errors } from "jose";

/**
 * Distinguishes JWKS retrieval/infrastructure outages (timeouts, invalid JWKS payloads,
 * non-200 JWKS responses, network/fetch errors) from invalid-token errors (bad signature,
 * expired token, malformed JWT, unknown `kid`).
 */
export function isJwksUnavailableError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = (error as { code?: unknown }).code;
	if (code === "ERR_JWKS_TIMEOUT" || code === "ERR_JWKS_INVALID") {
		return true;
	}
	if (code === "ERR_JOSE_GENERIC" && error.message.includes("JSON Web Key Set")) {
		return true;
	}
	return !(error instanceof errors.JOSEError);
}
