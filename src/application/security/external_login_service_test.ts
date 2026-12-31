import { describe, it } from "bdd";
import { expect } from "expect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { stub } from "shared/testing/stub.ts";

import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { Logger } from "shared/logger.ts";
import { UsersService } from "./users_service.ts";
import {
	ExternalLoginService,
	type ExternalTokenValidationOptions,
} from "./external_login_service.ts";
import type { AuthenticationContext } from "./authentication_context.ts";
import { resolveTenantByName } from "api/get_tenant.ts";
import { ADMINS_GROUP_UUID } from "domain/configuration/builtin_groups.ts";

describe("ExternalLoginService", () => {
	const adminCtx: AuthenticationContext = {
		tenant: "test",
		principal: {
			email: "admin@example.com",
			groups: [ADMINS_GROUP_UUID],
		},
		mode: "Action",
	};

	async function createFixture(validation: ExternalTokenValidationOptions = {}) {
		const repo = new InMemoryConfigurationRepository();
		const usersService = new UsersService(repo);
		const { publicKey, privateKey } = await generateKeyPair("RS256");
		const rawJwks = {
			keys: [{ ...(await exportJWK(publicKey)), alg: "RS256", kid: "test-key" }],
		};

		await usersService.createUser(adminCtx, {
			email: "john.doe@example.com",
			title: "John Doe",
			group: "developers",
			groups: ["developers", "staff"],
			phone: "+1234567890",
			hasWhatsapp: true,
			active: true,
		});

		const service = new ExternalLoginService(
			usersService,
			{ type: "local", jwks: rawJwks },
			validation,
		);

		return { privateKey, service };
	}

	async function signToken(
		privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"],
		claims: Record<string, unknown>,
		issuer: string | undefined = "external-idp",
	): Promise<string> {
		const jwt = new SignJWT(claims)
			.setProtectedHeader({ alg: "RS256", kid: "test-key" })
			.setIssuedAt()
			.setExpirationTime("1h");
		if (issuer !== undefined) {
			jwt.setIssuer(issuer);
		}
		return jwt.sign(privateKey);
	}

	it("challenge succeeds for a user found by email", async () => {
		const { privateKey, service } = await createFixture();
		const token = await signToken(privateKey, { email: "john.doe@example.com" });

		const result = await service.challenge(token);

		expect(result.isRight()).toBe(true);
	});

	it("challenge returns not found when no matching user exists", async () => {
		const { privateKey, service } = await createFixture();
		const token = await signToken(privateKey, { email: "missing@example.com" });

		const result = await service.challenge(token);

		expect(result.isLeft()).toBe(true);
		if (result.isLeft()) {
			expect(result.value.errorCode).toBe("NotFoundError");
		}
	});

	it("login resolves a user by phone when email is absent", async () => {
		const { privateKey, service } = await createFixture();
		const token = await signToken(privateKey, { phone_number: "+1234567890" });

		const result = await service.login(token);

		expect(result.isRight()).toBe(true);
		if (result.isRight()) {
			expect(result.value.email).toBe("john.doe@example.com");
			expect(result.value.name).toBe("John Doe");
			expect(result.value.groups).toEqual(expect.arrayContaining(["developers", "staff"]));
		}
	});

	it("prefers email when both email and phone claims are present", async () => {
		const { privateKey, service } = await createFixture();
		const token = await signToken(privateKey, {
			email: "john.doe@example.com",
			phone_number: "+0000000000",
		});

		const result = await service.login(token);

		expect(result.isRight()).toBe(true);
		if (result.isRight()) {
			expect(result.value.email).toBe("john.doe@example.com");
		}
	});

	it("rejects JWTs without email or phone claims", async () => {
		const { privateKey, service } = await createFixture();
		const token = await signToken(privateKey, { sub: "123" });

		const result = await service.login(token);

		expect(result.isLeft()).toBe(true);
		if (result.isLeft()) {
			expect(result.value.message).toContain("email or phone number");
		}
	});

	it("rejects identities the provider marks as unverified", async () => {
		const { privateKey, service } = await createFixture();
		for (
			const claims of [
				{ email: "john.doe@example.com", email_verified: false },
				{ phone_number: "+1234567890", phone_number_verified: false },
			]
		) {
			const result = await service.login(await signToken(privateKey, claims));
			expect(result.isLeft()).toBe(true);
			if (result.isLeft()) expect(result.value.errorCode).toBe("UnauthorizedError");
		}
	});

	it("requires external tokens to expire", async () => {
		const { privateKey, service } = await createFixture();
		const token = await new SignJWT({ email: "john.doe@example.com" })
			.setProtectedHeader({ alg: "RS256", kid: "test-key" })
			.setIssuer("external-idp")
			.sign(privateKey);
		const result = await service.login(token);
		expect(result.isLeft()).toBe(true);
		if (result.isLeft()) expect(result.value.errorCode).toBe("UnauthorizedError");
	});

	it("logs a warning when external JWT verification fails", async () => {
		const { service } = await createFixture();
		const { privateKey: otherPrivateKey } = await generateKeyPair("RS256");
		const token = await signToken(otherPrivateKey, { email: "john.doe@example.com" });
		const warnings: unknown[][] = [];
		const loggerWarn = stub(Logger, "warn", (...args: unknown[]) => {
			warnings.push(args);
		});

		try {
			const result = await service.resolvePrincipal(token);

			expect(result.isLeft()).toBe(true);
			expect(warnings).toHaveLength(1);
			expect(warnings[0][0]).toBe("External token JWT verification failed");
			expect(warnings[0][1]).toMatchObject({
				issuer: "external-idp",
			});
			expect((warnings[0][1] as { error: string }).error).toContain("signature verification");
		} finally {
			loggerWarn.restore();
		}
	});

	it("validates issuer and audience (string and array) when configured", async () => {
		const { privateKey, service } = await createFixture({
			issuers: ["lightray"],
			audiences: ["antbox"],
		});

		const validStringAud = await signToken(
			privateKey,
			{ email: "john.doe@example.com", aud: "antbox" },
			"lightray",
		);
		expect((await service.resolvePrincipal(validStringAud)).isRight()).toBe(true);

		const validArrayAud = await signToken(
			privateKey,
			{ email: "john.doe@example.com", aud: ["other", "antbox"] },
			"lightray",
		);
		expect((await service.resolvePrincipal(validArrayAud)).isRight()).toBe(true);

		const wrongIssuer = await signToken(
			privateKey,
			{ email: "john.doe@example.com", aud: "antbox" },
			"other-idp",
		);
		expect((await service.resolvePrincipal(wrongIssuer)).isLeft()).toBe(true);

		const missingIssuer = await signToken(
			privateKey,
			{ email: "john.doe@example.com", aud: "antbox" },
			undefined,
		);
		expect((await service.resolvePrincipal(missingIssuer)).isLeft()).toBe(true);

		const wrongAud = await signToken(
			privateKey,
			{ email: "john.doe@example.com", aud: "some-oauth-client" },
			"lightray",
		);
		expect((await service.resolvePrincipal(wrongAud)).isLeft()).toBe(true);

		const missingAud = await signToken(
			privateKey,
			{ email: "john.doe@example.com" },
			"lightray",
		);
		expect((await service.resolvePrincipal(missingAud)).isLeft()).toBe(true);
	});

	it("accepts token_use absent or 'access' and rejects 'id' or other values", async () => {
		const { privateKey, service } = await createFixture({
			issuers: ["lightray"],
			audiences: ["antbox"],
		});

		const accessToken = await signToken(
			privateKey,
			{ email: "john.doe@example.com", aud: "antbox", token_use: "access" },
			"lightray",
		);
		expect((await service.resolvePrincipal(accessToken)).isRight()).toBe(true);

		for (const tokenUse of ["id", "refresh", "", 123]) {
			const rejected = await signToken(
				privateKey,
				{ email: "john.doe@example.com", aud: "antbox", token_use: tokenUse },
				"lightray",
			);
			const res = await service.resolvePrincipal(rejected);
			expect(res.isLeft()).toBe(true);
			if (res.isLeft()) expect(res.value.errorCode).toBe("UnauthorizedError");
		}
	});

	it("validates tenant claim using resolved tenant semantics ('default' maps to first tenant)", async () => {
		const tenants = [{ name: "vsco" }, { name: "acme" }];
		const resolveTenantName = (claim: string) => resolveTenantByName(claim, tenants)?.name;

		const vsco = await createFixture({
			tenantName: "vsco",
			resolveTenantName,
			issuers: ["lightray"],
			audiences: ["antbox"],
			requireTenantClaim: false,
		});
		const acme = await createFixture({
			tenantName: "acme",
			resolveTenantName,
			issuers: ["lightray"],
			audiences: ["antbox"],
			requireTenantClaim: true,
		});

		// Missing tenant is allowed when requireTenantClaim is false
		const noTenant = await signToken(
			vsco.privateKey,
			{ email: "john.doe@example.com", aud: "antbox" },
			"lightray",
		);
		expect((await vsco.service.resolvePrincipal(noTenant)).isRight()).toBe(true);

		// Missing tenant is rejected when requireTenantClaim is true
		const noTenantAcme = await signToken(
			acme.privateKey,
			{ email: "john.doe@example.com", aud: "antbox" },
			"lightray",
		);
		expect((await acme.service.resolvePrincipal(noTenantAcme)).isLeft()).toBe(true);

		// tenant: "default" resolves to first tenant ("vsco") -> accepted on vsco, rejected on acme
		const defaultForVsco = await signToken(
			vsco.privateKey,
			{ email: "john.doe@example.com", aud: "antbox", tenant: "default" },
			"lightray",
		);
		expect((await vsco.service.resolvePrincipal(defaultForVsco)).isRight()).toBe(true);

		const defaultForAcme = await signToken(
			acme.privateKey,
			{ email: "john.doe@example.com", aud: "antbox", tenant: "default" },
			"lightray",
		);
		expect((await acme.service.resolvePrincipal(defaultForAcme)).isLeft()).toBe(true);

		// Wrong tenant is rejected even when requireTenantClaim is false
		const acmeTokenOnVsco = await signToken(
			vsco.privateKey,
			{ email: "john.doe@example.com", aud: "antbox", tenant: "acme" },
			"lightray",
		);
		expect((await vsco.service.resolvePrincipal(acmeTokenOnVsco)).isLeft()).toBe(true);

		// Exact match on second tenant succeeds
		const acmeTokenOnAcme = await signToken(
			acme.privateKey,
			{ email: "john.doe@example.com", aud: "antbox", tenant: "acme" },
			"lightray",
		);
		expect((await acme.service.resolvePrincipal(acmeTokenOnAcme)).isRight()).toBe(true);
	});

	it("rejects tokens whose audience matches any configured MCP resource URL even without externalTokens config", async () => {
		const { privateKey, service } = await createFixture({
			forbiddenAudiences: ["https://vsco.lightray.example/mcp"],
		});

		for (
			const aud of [
				"https://vsco.lightray.example/mcp",
				"https://VSCO.lightray.example/mcp/",
				["antbox", "https://vsco.lightray.example/mcp"],
			]
		) {
			const mcpToken = await signToken(
				privateKey,
				{ email: "john.doe@example.com", aud, token_use: "access" },
				"https://vsco.lightray.example",
			);
			const res = await service.resolvePrincipal(mcpToken);
			expect(res.isLeft()).toBe(true);
			if (res.isLeft()) expect(res.value.errorCode).toBe("UnauthorizedError");
		}

		// Regular REST token still passes when externalTokens is unconfigured
		const restToken = await signToken(
			privateKey,
			{ email: "john.doe@example.com", aud: "antbox" },
			"lightray",
		);
		expect((await service.resolvePrincipal(restToken)).isRight()).toBe(true);
	});
});
