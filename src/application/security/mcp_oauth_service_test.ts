import { describe, it } from "bdd";
import { expect } from "expect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { resolveTenantByName } from "api/get_tenant.ts";
import { ADMINS_GROUP_UUID } from "domain/configuration/builtin_groups.ts";
import { Users } from "domain/users_groups/users.ts";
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
		const { publicKey, privateKey } = await generateKeyPair("RS256");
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

		return { privateKey, usersService, service };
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

		const emptyScope = await signAccessToken(privateKey, { scope: undefined });
		expect((await service.verifyAccessToken(emptyScope)).status).toBe("insufficient_scope");

		const multiScope = await signAccessToken(privateKey, { scope: "openid antbox:mcp email" });
		expect((await service.verifyAccessToken(multiScope)).status).toBe("ok");
	});
});
