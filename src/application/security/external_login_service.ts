import {
	createLocalJWKSet,
	createRemoteJWKSet,
	decodeJwt,
	type JSONWebKeySet,
	type JWTPayload,
	jwtVerify,
} from "jose";

import type { UserData } from "domain/configuration/user_data.ts";
import {
	type AntboxError,
	BadRequestError,
	ServiceUnavailableError,
	UnauthorizedError,
} from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { Logger } from "shared/logger.ts";
import { tryCanonicalizeResourceUrl } from "shared/resource_url.ts";
import { isJwksUnavailableError } from "./jwks_errors.ts";
import { UsersService } from "./users_service.ts";

export interface ExternalLoginResult {
	readonly email: string;
	readonly name: string;
	readonly groups: string[];
}

interface ExternalIdentity {
	readonly email?: string;
	readonly phone?: string;
}

export type ExternalJwksSource =
	| { readonly type: "remote"; readonly url: string }
	| { readonly type: "local"; readonly jwks: JSONWebKeySet };

export interface ExternalTokenValidationOptions {
	/** Resolved name of the tenant this service belongs to. */
	readonly tenantName?: string;
	/**
	 * Resolves a token's `tenant` claim to a configured tenant name using the same rule as
	 * request tenant resolution (`"default"` maps to the first tenant when no tenant is named
	 * `"default"`).
	 */
	readonly resolveTenantName?: (requested: string) => string | undefined;
	/** Accepted `iss` claim values; empty or omitted skips issuer validation. */
	readonly issuers?: readonly string[];
	/** Accepted `aud` claim values; empty or omitted skips audience validation. */
	readonly audiences?: readonly string[];
	/** When true, external tokens must carry a `tenant` claim matching `tenantName`. */
	readonly requireTenantClaim?: boolean;
	/**
	 * Canonical MCP resource URLs (`mcpOAuth.resource` across all tenants) that are forbidden as
	 * audiences on the REST API.
	 */
	readonly forbiddenAudiences?: readonly string[];
}

export class ExternalLoginService {
	readonly #jwks: ReturnType<typeof createRemoteJWKSet> | ReturnType<typeof createLocalJWKSet>;
	readonly #tenantName?: string;
	readonly #resolveTenantName: (requested: string) => string | undefined;
	readonly #issuers: readonly string[];
	readonly #audiences: readonly string[];
	readonly #requireTenantClaim: boolean;
	readonly #forbiddenAudiences: ReadonlySet<string>;

	constructor(
		private readonly usersService: UsersService,
		source: ExternalJwksSource,
		validation: ExternalTokenValidationOptions = {},
	) {
		this.#jwks = source.type === "remote"
			? createRemoteJWKSet(new URL(source.url))
			: createLocalJWKSet(source.jwks);
		this.#tenantName = validation.tenantName;
		this.#resolveTenantName = validation.resolveTenantName ?? ((claim) => claim);
		this.#issuers = [...(validation.issuers ?? [])];
		this.#audiences = [...(validation.audiences ?? [])];
		this.#requireTenantClaim = validation.requireTenantClaim === true;
		const forbidden = new Set<string>();
		for (const resource of validation.forbiddenAudiences ?? []) {
			forbidden.add(resource);
			const canonical = tryCanonicalizeResourceUrl(resource);
			if (canonical) forbidden.add(canonical);
		}
		this.#forbiddenAudiences = forbidden;
	}

	async challenge(token: string): Promise<Either<AntboxError, void>> {
		const userOrErr = await this.#resolveUserFromToken(token);
		if (userOrErr.isLeft()) {
			return left(userOrErr.value);
		}

		return right(undefined);
	}

	async login(token: string): Promise<Either<AntboxError, ExternalLoginResult>> {
		const userOrErr = await this.#resolveUserFromToken(token);
		if (userOrErr.isLeft()) {
			return left(userOrErr.value);
		}

		return right({
			email: userOrErr.value.email,
			name: userOrErr.value.title,
			groups: [userOrErr.value.group, ...userOrErr.value.groups],
		});
	}

	async resolvePrincipal(token: string): Promise<Either<AntboxError, UserData>> {
		return this.#resolveUserFromToken(token);
	}

	async #resolveUserFromToken(token: string): Promise<Either<AntboxError, UserData>> {
		const claimsOrErr = await this.#verifyExternalJwt(token);
		if (claimsOrErr.isLeft()) {
			return left(claimsOrErr.value);
		}

		const userOrErr = await this.usersService.findUserForAuthentication(claimsOrErr.value);
		if (userOrErr.isLeft()) {
			return left(userOrErr.value);
		}

		return userOrErr;
	}

	async #verifyExternalJwt(token: string): Promise<Either<AntboxError, ExternalIdentity>> {
		const decoded = decodeJwtSafe(token);
		if (decoded.isLeft()) {
			return left(decoded.value);
		}

		if (decoded.value.iss === "urn:antbox") {
			return left(new UnauthorizedError());
		}

		const verification = await verifyToken(this.#jwks, token);
		if (verification.isLeft()) {
			if (isJwksUnavailableError(verification.value)) {
				Logger.warn("External token JWKS unavailable", {
					issuer: decoded.value.iss,
					error: verification.value.message,
				});
				return left(
					new ServiceUnavailableError("Authentication service temporarily unavailable"),
				);
			}
			Logger.warn("External token JWT verification failed", {
				issuer: decoded.value.iss,
				error: verification.value.message,
			});
			return left(new UnauthorizedError());
		}

		const payload = verification.value.payload;
		const policyError = this.#validateClaims(payload);
		if (policyError) {
			Logger.warn("External token rejected by claim policy", {
				issuer: payload.iss,
				reason: policyError,
			});
			return left(new UnauthorizedError());
		}

		const identity = extractIdentity(payload);
		if (
			(identity.email && payload.email_verified !== undefined &&
				payload.email_verified !== true) ||
			(identity.phone && payload.phone_number_verified !== undefined &&
				payload.phone_number_verified !== true)
		) {
			return left(new UnauthorizedError());
		}
		if (!identity.email && !identity.phone) {
			return left(new BadRequestError("JWT must contain email or phone number claim"));
		}

		return right(identity);
	}

	#validateClaims(payload: JWTPayload): string | undefined {
		if (this.#issuers.length > 0) {
			if (typeof payload.iss !== "string" || !this.#issuers.includes(payload.iss)) {
				return "untrusted issuer";
			}
		}

		const tokenAudiences = extractAudiences(payload.aud);
		if (
			tokenAudiences === undefined &&
			(this.#audiences.length > 0 || this.#forbiddenAudiences.size > 0)
		) {
			return "malformed audience";
		}

		if (this.#forbiddenAudiences.size > 0 && tokenAudiences) {
			for (const aud of tokenAudiences) {
				const canonical = tryCanonicalizeResourceUrl(aud);
				if (
					this.#forbiddenAudiences.has(aud) ||
					(canonical !== undefined && this.#forbiddenAudiences.has(canonical))
				) {
					return "MCP resource token cannot be used on REST API";
				}
			}
		}

		if (this.#audiences.length > 0) {
			if (!tokenAudiences || !tokenAudiences.some((aud) => this.#audiences.includes(aud))) {
				return "untrusted audience";
			}
		}

		if (payload.token_use !== undefined && payload.token_use !== "access") {
			return `unsupported token_use '${String(payload.token_use)}'`;
		}

		if (payload.tenant === undefined) {
			if (this.#requireTenantClaim) {
				return "missing tenant claim";
			}
		} else {
			if (typeof payload.tenant !== "string" || payload.tenant.trim().length === 0) {
				return "malformed tenant claim";
			}
			if (this.#tenantName !== undefined) {
				const resolvedClaim = this.#resolveTenantName(payload.tenant.trim());
				if (resolvedClaim !== this.#tenantName) {
					return "tenant claim mismatch";
				}
			}
		}

		return undefined;
	}
}

function extractAudiences(aud: unknown): string[] | undefined {
	if (aud === undefined) return [];
	if (typeof aud === "string") return aud.length > 0 ? [aud] : undefined;
	if (Array.isArray(aud)) {
		const result: string[] = [];
		for (const item of aud) {
			if (typeof item !== "string" || item.length === 0) return undefined;
			result.push(item);
		}
		return result;
	}
	return undefined;
}

function extractIdentity(payload: JWTPayload): ExternalIdentity {
	const email = typeof payload.email === "string" ? payload.email : undefined;
	const phoneNumber = typeof payload.phone_number === "string" ? payload.phone_number : undefined;
	const phone = typeof payload.phone === "string" ? payload.phone : undefined;

	return {
		email,
		phone: email ? undefined : phoneNumber ?? phone,
	};
}

function decodeJwtSafe(token: string): Either<AntboxError, JWTPayload> {
	try {
		return right(decodeJwt(token));
	} catch {
		return left(new UnauthorizedError());
	}
}

function verifyToken(
	jwks: ReturnType<typeof createRemoteJWKSet> | ReturnType<typeof createLocalJWKSet>,
	token: string,
): Promise<Either<Error, { payload: JWTPayload }>> {
	return jwtVerify(token, jwks, { requiredClaims: ["exp"] })
		.then((payload) => right(payload))
		.catch((error) => left(error)) as Promise<Either<Error, { payload: JWTPayload }>>;
}
