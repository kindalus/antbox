import { describe, it } from "bdd";
import { expect } from "expect";
import { exportJWK, exportSPKI, generateKeyPair, SignJWT } from "jose";
import http from "node:http";

import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { resolveTenantByName } from "api/get_tenant.ts";
import { ADMINS_GROUP_UUID } from "domain/configuration/builtin_groups.ts";
import { BUILTIN_USERS } from "domain/configuration/builtin_users.ts";
import { Users } from "domain/users_groups/users.ts";
import { Logger } from "shared/logger.ts";
import { tryCanonicalizeResourceUrl } from "shared/resource_url.ts";
import { stub } from "shared/testing/stub.ts";
import type { AuthenticationContext } from "./authentication_context.ts";
import { MCP_OAUTH_SCOPE, McpOAuthService } from "./mcp_oauth_service.ts";
import { UsersService } from "./users_service.ts";

describe("McpOAuthService", () => {
	const adminCtx: AuthenticationContext = {
		tenant: "vsco",
		mode: "Action",
		principal: { email: "admin@example.com", groups: [ADMINS_GROUP_UUID] },
	};

	const tenants = [{ name: "vsco" }, { name: "acme" }];
	const resolveTenantName = (claim: string) => resolveTenantByName(claim, tenants)?.name;

	async function createFixture(tenantName = "vsco") {
		const repo = new InMemoryConfigurationRepository();
		const usersService = new UsersService(repo);
		const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
		const jwks = {
			keys: [{ ...(await exportJWK(publicKey)), alg: "RS256", kid: "oauth-key" }],
		};

		const created = await usersService.createUser(adminCtx, {
			email: "ana@example.com",
			title: "Ana Silva",
			group: "editors",
			groups: ["editors", "finance"],
			hasWhatsapp: false,
			active: true,
		});
		expect(created.isRight()).toBe(true);

		const service = new McpOAuthService(
			usersService,
			{ type: "local", jwks },
			{
				tenantName,
				resource: `https://${tenantName}.lightray.example/mcp/`,
				issuer: `https://${tenantName}.lightray.example/`,
				resolveTenantName,
			},
		);

		return { publicKey, privateKey, usersService, service };
	}

	async function signAccessToken(
		privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"],
		overrides: Record<string, unknown> = {},
		options: { exp?: string | number; iss?: string | null; aud?: string | string[] | null } = {},
	): Promise<string> {
		const claims: Record<string, unknown> = {
			sub: "user-1",
			email: "ana@example.com",
			name: "Ana Silva",
			tenant: "vsco",
			scope: MCP_OAUTH_SCOPE,
			token_use: "access",
			client_id: "https://client.example/oauth/client.json",
			...overrides,
		};
		const jwt = new SignJWT(claims)
			.setProtectedHeader({ alg: "RS256", kid: "oauth-key" })
			.setIssuedAt()
			.setExpirationTime(options.exp ?? "1h");
		if (options.iss !== null) {
			jwt.setIssuer(options.iss ?? "https://vsco.lightray.example");
		}
		if (options.aud !== null) {
			jwt.setAudience(options.aud ?? "https://vsco.lightray.example/mcp");
		}
		return jwt.sign(privateKey);
	}

	it("canonicalizes resource/issuer and builds RFC 9728 metadata and WWW-Authenticate headers", async () => {
		const { service } = await createFixture("vsco");

		expect(service.protectedResourceMetadata()).toEqual({
			resource: "https://vsco.lightray.example/mcp",
			authorization_servers: ["https://vsco.lightray.example"],
			scopes_supported: ["antbox:mcp"],
			bearer_methods_supported: ["header"],
			resource_name: "Antbox (vsco)",
		});
		expect(service.wwwAuthenticateChallenge()).toBe(
			'Bearer resource_metadata="https://vsco.lightray.example/.well-known/oauth-protected-resource/mcp", scope="antbox:mcp"',
		);
		expect(service.wwwAuthenticateInvalidToken()).toBe(
			'Bearer error="invalid_token", resource_metadata="https://vsco.lightray.example/.well-known/oauth-protected-resource/mcp"',
		);
		expect(service.wwwAuthenticateInsufficientScope()).toBe(
			'Bearer error="insufficient_scope", scope="antbox:mcp", resource_metadata="https://vsco.lightray.example/.well-known/oauth-protected-resource/mcp"',
		);
	});

	it("accepts a valid RS256 access token (string or array aud) and resolves the stored Antbox user", async () => {
		const { privateKey, service } = await createFixture("vsco");

		const token = await signAccessToken(privateKey);
		const result = await service.verifyAccessToken(token);
		expect(result.status).toBe("ok");
		if (result.status === "ok") {
			expect(result.user.email).toBe("ana@example.com");
			expect(result.user.groups).toEqual(["editors", "finance"]);
		}

		const arrayAudToken = await signAccessToken(privateKey, {}, {
			aud: ["https://other.example/mcp", "https://vsco.lightray.example/mcp"],
		});
		expect((await service.verifyAccessToken(arrayAudToken)).status).toBe("ok");
	});

	it("resolves tenant 'default' to the first configured tenant and rejects it on other tenants", async () => {
		const vsco = await createFixture("vsco");
		const acme = await createFixture("acme");

		const vscoDefault = await signAccessToken(vsco.privateKey, { tenant: "default" });
		expect((await vsco.service.verifyAccessToken(vscoDefault)).status).toBe("ok");

		const acmeDefault = await signAccessToken(
			acme.privateKey,
			{ tenant: "default" },
			{
				iss: "https://acme.lightray.example",
				aud: "https://acme.lightray.example/mcp",
			},
		);
		expect((await acme.service.verifyAccessToken(acmeDefault)).status).toBe("invalid_token");
	});

	it("rejects REST aud, wrong issuer, wrong tenant, non-access token_use, expired, non-RS256, root, unknown/inactive user", async () => {
		const { privateKey, usersService, service } = await createFixture("vsco");

		// REST API audience
		expect(
			(await service.verifyAccessToken(await signAccessToken(privateKey, {}, { aud: "antbox" })))
				.status,
		).toBe("invalid_token");

		// Wrong issuer
		expect(
			(await service.verifyAccessToken(
				await signAccessToken(privateKey, {}, { iss: "https://evil.example" }),
			)).status,
		).toBe("invalid_token");

		// Wrong tenant
		expect(
			(await service.verifyAccessToken(await signAccessToken(privateKey, { tenant: "acme" })))
				.status,
		).toBe("invalid_token");

		// token_use: "id" and missing token_use
		expect(
			(await service.verifyAccessToken(await signAccessToken(privateKey, { token_use: "id" })))
				.status,
		).toBe("invalid_token");
		expect(
			(await service.verifyAccessToken(
				await signAccessToken(privateKey, { token_use: undefined }),
			))
				.status,
		).toBe("invalid_token");

		// Expired token
		expect(
			(await service.verifyAccessToken(
				await signAccessToken(privateKey, {}, { exp: Math.floor(Date.now() / 1000) - 60 }),
			)).status,
		).toBe("invalid_token");

		// Non-RS256 algorithm (ES256 key in JWKS must still be rejected)
		const esKeys = await generateKeyPair("ES256");
		const esService = new McpOAuthService(
			usersService,
			{
				type: "local",
				jwks: {
					keys: [{ ...(await exportJWK(esKeys.publicKey)), alg: "ES256", kid: "es-key" }],
				},
			},
			{
				tenantName: "vsco",
				resource: "https://vsco.lightray.example/mcp",
				issuer: "https://vsco.lightray.example",
				resolveTenantName,
			},
		);
		const esToken = await new SignJWT({
			email: "ana@example.com",
			tenant: "vsco",
			scope: MCP_OAUTH_SCOPE,
			token_use: "access",
		})
			.setProtectedHeader({ alg: "ES256", kid: "es-key" })
			.setIssuedAt()
			.setIssuer("https://vsco.lightray.example")
			.setAudience("https://vsco.lightray.example/mcp")
			.setExpirationTime("1h")
			.sign(esKeys.privateKey);
		expect((await esService.verifyAccessToken(esToken)).status).toBe("invalid_token");

		// Root email is ALWAYS rejected (Adenda 5)
		expect(
			(await service.verifyAccessToken(
				await signAccessToken(privateKey, { email: Users.ROOT_USER_EMAIL }),
			)).status,
		).toBe("invalid_token");

		// Unknown user
		expect(
			(await service.verifyAccessToken(
				await signAccessToken(privateKey, { email: "nobody@example.com" }),
			)).status,
		).toBe("invalid_token");

		// Inactive user
		await usersService.updateUser(adminCtx, "ana@example.com", { active: false });
		expect((await service.verifyAccessToken(await signAccessToken(privateKey))).status).toBe(
			"invalid_token",
		);
	});

	it("returns insufficient_scope when antbox:mcp scope is missing", async () => {
		const { privateKey, service } = await createFixture("vsco");

		const noScope = await signAccessToken(privateKey, { scope: "openid profile" });
		expect((await service.verifyAccessToken(noScope)).status).toBe("insufficient_scope");

		const prefixLookalike = await signAccessToken(privateKey, { scope: "antbox:mcpx" });
		expect((await service.verifyAccessToken(prefixLookalike)).status).toBe("insufficient_scope");

		const emptyScope = await signAccessToken(privateKey, { scope: undefined });
		expect((await service.verifyAccessToken(emptyScope)).status).toBe("insufficient_scope");

		const multiScope = await signAccessToken(privateKey, { scope: "openid antbox:mcp email" });
		expect((await service.verifyAccessToken(multiScope)).status).toBe("ok");
	});

	it("enforces exp - iat <= 3600, rejects future iat and missing iat (A3-1)", async () => {
		const { privateKey, service } = await createFixture("vsco");
		const now = Math.floor(Date.now() / 1000);

		// exp +10 years (violates exp - iat <= 3600)
		const tenYearToken = await new SignJWT({
			email: "ana@example.com",
			tenant: "vsco",
			scope: MCP_OAUTH_SCOPE,
			token_use: "access",
		})
			.setProtectedHeader({ alg: "RS256", kid: "oauth-key" })
			.setIssuedAt(now)
			.setIssuer("https://vsco.lightray.example")
			.setAudience("https://vsco.lightray.example/mcp")
			.setExpirationTime(now + 10 * 365 * 24 * 3600)
			.sign(privateKey);
		expect((await service.verifyAccessToken(tenYearToken)).status).toBe("invalid_token");

		// iat in the future (+10 minutes)
		const futureIat = now + 600;
		const futureIatToken = await new SignJWT({
			email: "ana@example.com",
			tenant: "vsco",
			scope: MCP_OAUTH_SCOPE,
			token_use: "access",
		})
			.setProtectedHeader({ alg: "RS256", kid: "oauth-key" })
			.setIssuedAt(futureIat)
			.setIssuer("https://vsco.lightray.example")
			.setAudience("https://vsco.lightray.example/mcp")
			.setExpirationTime(futureIat + 1800)
			.sign(privateKey);
		expect((await service.verifyAccessToken(futureIatToken)).status).toBe("invalid_token");

		// missing iat
		const missingIatToken = await new SignJWT({
			email: "ana@example.com",
			tenant: "vsco",
			scope: MCP_OAUTH_SCOPE,
			token_use: "access",
		})
			.setProtectedHeader({ alg: "RS256", kid: "oauth-key" })
			.setIssuer("https://vsco.lightray.example")
			.setAudience("https://vsco.lightray.example/mcp")
			.setExpirationTime(now + 1800)
			.sign(privateKey);
		expect((await service.verifyAccessToken(missingIatToken)).status).toBe("invalid_token");
	});

	it("enforces strict aud array, rejects malformed resource URLs, alg:none, HS256-with-public-key, email_verified:false, other tenant resource, and all builtin users (A3-2, A3-6, A3-8)", async () => {
		const { publicKey, privateKey, service } = await createFixture("vsco");

		// Canonicalizer rejects userinfo, query, fragment, and '//' in path
		for (
			const badUrl of [
				"https://user@vsco.lightray.example/mcp",
				"https://user:pass@vsco.lightray.example/mcp",
				"https://@vsco.lightray.example/mcp",
				"https://vsco.lightray.example/mcp?foo=bar",
				"https://vsco.lightray.example/mcp?",
				"https://vsco.lightray.example/mcp#frag",
				"https://vsco.lightray.example/mcp#",
				"https://vsco.lightray.example//mcp",
			]
		) {
			expect(tryCanonicalizeResourceUrl(badUrl)).toBeUndefined();
		}

		// Non-string element inside aud array must fail
		const mixedAudToken = await new SignJWT({
			email: "ana@example.com",
			tenant: "vsco",
			scope: MCP_OAUTH_SCOPE,
			token_use: "access",
			aud: ["https://vsco.lightray.example/mcp", 123 as unknown as string],
		})
			.setProtectedHeader({ alg: "RS256", kid: "oauth-key" })
			.setIssuedAt()
			.setIssuer("https://vsco.lightray.example")
			.setExpirationTime("1h")
			.sign(privateKey);
		expect((await service.verifyAccessToken(mixedAudToken)).status).toBe("invalid_token");

		// aud with another tenant's resource URL
		const otherResourceAud = await signAccessToken(privateKey, {}, {
			aud: "https://acme.lightray.example/mcp",
		});
		expect((await service.verifyAccessToken(otherResourceAud)).status).toBe("invalid_token");

		// email_verified: false
		const unverifiedEmail = await signAccessToken(privateKey, { email_verified: false });
		expect((await service.verifyAccessToken(unverifiedEmail)).status).toBe("invalid_token");

		// All builtin users + API_KEY_USER_EMAIL rejected explicitly
		for (const email of [...BUILTIN_USERS.map((u) => u.email), Users.API_KEY_USER_EMAIL]) {
			const builtinToken = await signAccessToken(privateKey, { email });
			expect((await service.verifyAccessToken(builtinToken)).status).toBe("invalid_token");
		}

		// alg: none unsigned JWT
		const now = Math.floor(Date.now() / 1000);
		const b64url = (obj: unknown) =>
			btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		const algNoneToken = `${b64url({ alg: "none", typ: "JWT" })}.${
			b64url({
				iss: "https://vsco.lightray.example",
				aud: "https://vsco.lightray.example/mcp",
				email: "ana@example.com",
				tenant: "vsco",
				scope: MCP_OAUTH_SCOPE,
				token_use: "access",
				iat: now,
				exp: now + 3600,
			})
		}.`;
		expect((await service.verifyAccessToken(algNoneToken)).status).toBe("invalid_token");

		// HS256 signed using the RSA public key PEM (key-confusion attack)
		const spkiPem = await exportSPKI(publicKey);
		const hs256Token = await new SignJWT({
			email: "ana@example.com",
			tenant: "vsco",
			scope: MCP_OAUTH_SCOPE,
			token_use: "access",
		})
			.setProtectedHeader({ alg: "HS256", kid: "oauth-key" })
			.setIssuedAt()
			.setIssuer("https://vsco.lightray.example")
			.setAudience("https://vsco.lightray.example/mcp")
			.setExpirationTime("1h")
			.sign(new TextEncoder().encode(spkiPem));
		expect((await service.verifyAccessToken(hs256Token)).status).toBe("invalid_token");
	});

	it("logs malformed tokens at debug (not warn) and returns jwks_unavailable when remote JWKS fails (A3-7)", async () => {
		const { privateKey, usersService, service } = await createFixture("vsco");

		// Malformed/random token -> Logger.debug, NOT Logger.warn
		const warns: unknown[][] = [];
		const debugs: unknown[][] = [];
		const warnStub = stub(Logger, "warn", (...args: unknown[]) => warns.push(args));
		const debugStub = stub(Logger, "debug", (...args: unknown[]) => debugs.push(args));
		try {
			const res = await service.verifyAccessToken("random-garbage-bearer");
			expect(res.status).toBe("invalid_token");
			expect(warns).toHaveLength(0);
			expect(debugs.length).toBeGreaterThanOrEqual(1);
		} finally {
			warnStub.restore();
			debugStub.restore();
		}

		// Remote JWKS returning 503 -> status: "jwks_unavailable"
		const failingServer = http.createServer((_req, res) => {
			res.writeHead(503);
			res.end("Service Unavailable");
		});
		await new Promise<void>((resolve) => failingServer.listen(0, "127.0.0.1", resolve));
		const address = failingServer.address();
		const port = typeof address === "object" && address ? address.port : 0;
		try {
			const remoteService = new McpOAuthService(
				usersService,
				{ type: "remote", url: `http://127.0.0.1:${port}/.well-known/jwks.json` },
				{
					tenantName: "vsco",
					resource: "https://vsco.lightray.example/mcp",
					issuer: "https://vsco.lightray.example",
					resolveTenantName,
				},
			);
			const validToken = await signAccessToken(privateKey);
			const result = await remoteService.verifyAccessToken(validToken);
			expect(result.status).toBe("jwks_unavailable");
		} finally {
			await new Promise<void>((resolve) => failingServer.close(() => resolve()));
		}
	});
});
