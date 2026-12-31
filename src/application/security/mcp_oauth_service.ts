import { createLocalJWKSet, createRemoteJWKSet, errors, type JWTPayload, jwtVerify } from "jose";

import { BUILTIN_USERS } from "domain/configuration/builtin_users.ts";
import type { UserData } from "domain/configuration/user_data.ts";
import { Users } from "domain/users_groups/users.ts";
import { Logger } from "shared/logger.ts";
import { canonicalizeResourceUrl, tryCanonicalizeResourceUrl } from "shared/resource_url.ts";
import type { ExternalJwksSource } from "./external_login_service.ts";
import type { UsersService } from "./users_service.ts";

export const MCP_OAUTH_SCOPE = "antbox:mcp";

const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 3600;
const IAT_CLOCK_SKEW_SECONDS = 60;

export interface OAuthProtectedResourceMetadata {
	readonly resource: string;
	readonly authorization_servers: readonly string[];
	readonly scopes_supported: readonly string[];
	readonly bearer_methods_supported: readonly string[];
	readonly resource_name: string;
}

export interface McpOAuthServiceOptions {
	/** Resolved name of the tenant this service belongs to. */
	readonly tenantName: string;
	/** Canonical MCP resource URL (e.g. `https://vsco.lightray.example/mcp`). */
	readonly resource: string;
	/** Expected OAuth authorization server issuer URL (e.g. `https://vsco.lightray.example`). */
	readonly issuer: string;
	/**
	 * Resolves a token's `tenant` claim using the same rule as request tenant resolution
	 * (`"default"` maps to the first configured tenant when no tenant is named `"default"`).
	 */
	readonly resolveTenantName?: (requested: string) => string | undefined;
}

export type McpOAuthVerificationResult =
	| { readonly status: "ok"; readonly user: UserData }
	| { readonly status: "invalid_token"; readonly reason: string }
	| { readonly status: "insufficient_scope"; readonly reason: string }
	| { readonly status: "jwks_unavailable"; readonly reason: string };

const DISALLOWED_MCP_EMAILS = new Set(
	BUILTIN_USERS.map((u) => u.email.toLowerCase()).concat(Users.API_KEY_USER_EMAIL.toLowerCase()),
);

/**
 * Validates OAuth 2.1 Bearer access tokens for `/mcp` and serves RFC 9728 Protected Resource
 * Metadata for a tenant with `[tenants.mcpOAuth]` enabled.
 */
export class McpOAuthService {
	readonly #jwks: ReturnType<typeof createRemoteJWKSet> | ReturnType<typeof createLocalJWKSet>;
	readonly #tenantName: string;
	readonly #resource: string;
	readonly #issuer: string;
	readonly #resourceMetadataUrl: string;
	readonly #resolveTenantName: (requested: string) => string | undefined;

	constructor(
		private readonly usersService: UsersService,
		source: ExternalJwksSource,
		options: McpOAuthServiceOptions,
	) {
		this.#jwks = source.type === "remote"
			? createRemoteJWKSet(new URL(source.url))
			: createLocalJWKSet(source.jwks);
		this.#tenantName = options.tenantName;
		this.#resource = canonicalizeResourceUrl(options.resource);
		this.#issuer = canonicalizeResourceUrl(options.issuer);
		const parsedResource = new URL(this.#resource);
		const resourcePath = parsedResource.pathname === "/" ? "" : parsedResource.pathname;
		this.#resourceMetadataUrl =
			`${parsedResource.origin}/.well-known/oauth-protected-resource${resourcePath}`;
		this.#resolveTenantName = options.resolveTenantName ?? ((claim) => claim);
	}

	get resource(): string {
		return this.#resource;
	}

	get issuer(): string {
		return this.#issuer;
	}

	get resourceMetadataUrl(): string {
		return this.#resourceMetadataUrl;
	}

	protectedResourceMetadata(): OAuthProtectedResourceMetadata {
		return {
			resource: this.#resource,
			authorization_servers: [this.#issuer],
			scopes_supported: [MCP_OAUTH_SCOPE],
			bearer_methods_supported: ["header"],
			resource_name: `Antbox (${this.#tenantName})`,
		};
	}

	wwwAuthenticateChallenge(): string {
		return `Bearer resource_metadata="${this.#resourceMetadataUrl}", scope="${MCP_OAUTH_SCOPE}"`;
	}

	wwwAuthenticateInvalidToken(): string {
		return `Bearer error="invalid_token", resource_metadata="${this.#resourceMetadataUrl}"`;
	}

	wwwAuthenticateInsufficientScope(): string {
		return `Bearer error="insufficient_scope", scope="${MCP_OAUTH_SCOPE}", resource_metadata="${this.#resourceMetadataUrl}"`;
	}

	async verifyAccessToken(token: string): Promise<McpOAuthVerificationResult> {
		let payload: JWTPayload;
		try {
			const verified = await jwtVerify(token, this.#jwks, {
				algorithms: ["RS256"],
				requiredClaims: ["exp", "iat"],
				maxTokenAge: `${MAX_ACCESS_TOKEN_LIFETIME_SECONDS}s`,
			});
			payload = verified.payload;
		} catch (error) {
			const message = error instanceof Error ? error.message : "JWT verification failed";
			if (isJwksUnavailableError(error)) {
				Logger.warn("MCP OAuth JWKS unavailable", {
					tenant: this.#tenantName,
					error: message,
				});
				return { status: "jwks_unavailable", reason: message };
			}
			Logger.debug("MCP OAuth JWT verification failed", {
				tenant: this.#tenantName,
				error: message,
			});
			return { status: "invalid_token", reason: message };
		}

		if (
			typeof payload.exp !== "number" ||
			typeof payload.iat !== "number" ||
			payload.exp <= payload.iat ||
			payload.exp - payload.iat > MAX_ACCESS_TOKEN_LIFETIME_SECONDS
		) {
			return { status: "invalid_token", reason: "token lifetime exceeds 3600s" };
		}

		const nowSeconds = Math.floor(Date.now() / 1000);
		if (payload.iat > nowSeconds + IAT_CLOCK_SKEW_SECONDS) {
			return { status: "invalid_token", reason: "iat is in the future" };
		}

		if (typeof payload.iss !== "string" || payload.iss !== this.#issuer) {
			return { status: "invalid_token", reason: "issuer mismatch" };
		}

		if (!matchesResourceAudience(payload.aud, this.#resource)) {
			return { status: "invalid_token", reason: "audience mismatch" };
		}

		if (payload.token_use !== "access") {
			return { status: "invalid_token", reason: "token_use must be access" };
		}

		if (typeof payload.tenant !== "string" || payload.tenant.trim().length === 0) {
			return { status: "invalid_token", reason: "missing tenant claim" };
		}

		const resolvedTenant = this.#resolveTenantName(payload.tenant.trim());
		if (resolvedTenant !== this.#tenantName) {
			return { status: "invalid_token", reason: "tenant claim mismatch" };
		}

		const email = typeof payload.email === "string" ? payload.email.trim() : "";
		if (!email) {
			return { status: "invalid_token", reason: "missing email claim" };
		}

		if (payload.email_verified !== undefined && payload.email_verified !== true) {
			return { status: "invalid_token", reason: "unverified email" };
		}

		if (DISALLOWED_MCP_EMAILS.has(email.toLowerCase())) {
			return {
				status: "invalid_token",
				reason: "builtin users cannot authenticate via MCP OAuth",
			};
		}

		const userOrErr = await this.usersService.findUserForAuthentication({ email });
		if (userOrErr.isLeft()) {
			return { status: "invalid_token", reason: "user not found or inactive" };
		}

		const user = userOrErr.value;
		if (DISALLOWED_MCP_EMAILS.has(user.email.toLowerCase()) || !user.active) {
			return { status: "invalid_token", reason: "user not permitted" };
		}

		if (!hasScope(payload.scope, MCP_OAUTH_SCOPE)) {
			return {
				status: "insufficient_scope",
				reason: `missing required scope ${MCP_OAUTH_SCOPE}`,
			};
		}

		return { status: "ok", user };
	}
}

function isJwksUnavailableError(error: unknown): boolean {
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

function matchesResourceAudience(aud: unknown, expectedResource: string): boolean {
	if (typeof aud === "string") {
		return tryCanonicalizeResourceUrl(aud) === expectedResource;
	}
	if (Array.isArray(aud)) {
		if (aud.length === 0 || !aud.every((item) => typeof item === "string")) {
			return false;
		}
		return aud.some((item) => tryCanonicalizeResourceUrl(item) === expectedResource);
	}
	return false;
}

function hasScope(scopeClaim: unknown, requiredScope: string): boolean {
	if (typeof scopeClaim !== "string") return false;
	return scopeClaim.trim().split(/\s+/).includes(requiredScope);
}
