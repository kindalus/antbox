import { describe, it } from "bdd";
import { expect } from "expect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import http from "node:http";

import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { ApiKeysService } from "application/security/api_keys_service.ts";
import type { AuthenticationContext } from "application/security/authentication_context.ts";
import { ExternalLoginService } from "application/security/external_login_service.ts";
import { UsersService } from "application/security/users_service.ts";
import { ADMINS_GROUP_UUID } from "domain/configuration/builtin_groups.ts";
import { ANONYMOUS_USER_EMAIL, BUILTIN_USERS } from "domain/configuration/builtin_users.ts";
import type { AntboxTenant } from "./antbox_tenant.ts";
import { authenticationMiddleware } from "./authentication_middleware.ts";
import { getAuthenticationContext } from "./get_authentication_context.ts";
import { resolveTenantByName } from "./get_tenant.ts";
import { challengeHandler, externalLoginHandler } from "./login_handler.ts";

describe("login_handler (/v2/challenge and /v2/login)", () => {
	const adminCtx: AuthenticationContext = {
		tenant: "vsco",
		mode: "Action",
		principal: { email: "admin@example.com", groups: [ADMINS_GROUP_UUID] },
	};

	const tenantDescriptors = [{ name: "vsco" }, { name: "acme" }];
	const resolveTenantName = (claim: string) => resolveTenantByName(claim, tenantDescriptors)?.name;

	async function createFixture(options: { remoteJwksUrl?: string } = {}) {
		const repo = new InMemoryConfigurationRepository();
		const usersService = new UsersService(repo);
		const apiKeysService = new ApiKeysService(repo);
		const { publicKey, privateKey } = await generateKeyPair("RS256");
		const jwks = {
			keys: [{ ...(await exportJWK(publicKey)), alg: "RS256", kid: "ext-key" }],
		};

		const activeUser = await usersService.createUser(adminCtx, {
			email: "ana@example.com",
			title: "Ana Silva",
			group: "editors",
			groups: ["editors", "staff"],
			phone: "+351910000001",
			hasWhatsapp: false,
			active: true,
		});
		expect(activeUser.isRight()).toBe(true);

		const inactiveUser = await usersService.createUser(adminCtx, {
			email: "inactive@example.com",
			title: "Inactive User",
			group: "editors",
			groups: ["editors"],
			phone: "+351910000002",
			hasWhatsapp: false,
			active: false,
		});
		expect(inactiveUser.isRight()).toBe(true);

		for (const email of ["dup1@example.com", "dup2@example.com"]) {
			const dup = await usersService.createUser(adminCtx, {
				email,
				title: "Dup User",
				group: "editors",
				groups: ["editors"],
				phone: "+351910000099",
				hasWhatsapp: false,
				active: true,
			});
			expect(dup.isRight()).toBe(true);
		}

		const externalLoginService = new ExternalLoginService(
			usersService,
			options.remoteJwksUrl
				? { type: "remote", url: options.remoteJwksUrl }
				: { type: "local", jwks },
			{
				tenantName: "vsco",
				resolveTenantName,
				issuers: ["lightray"],
				audiences: ["antbox"],
				requireTenantClaim: false,
			},
		);

		const tenant = {
			name: "vsco",
			rootPasswd: "secret",
			symmetricKey: "test-symmetric-key",
			apiKeysService,
			usersService,
			externalLoginService,
		} as unknown as AntboxTenant;

		return {
			tenant,
			privateKey,
			challenge: challengeHandler([tenant]),
			login: externalLoginHandler([tenant]),
		};
	}

	async function signToken(
		privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"],
		claims: Record<string, unknown>,
		opts: {
			iss?: string;
			aud?: string;
			exp?: string | number;
		} = {},
	): Promise<string> {
		return new SignJWT(claims)
			.setProtectedHeader({ alg: "RS256", kid: "ext-key" })
			.setIssuedAt()
			.setIssuer(opts.iss ?? "lightray")
			.setAudience(opts.aud ?? "antbox")
			.setExpirationTime(opts.exp ?? "1h")
			.sign(privateKey);
	}

	function post(path: "/v2/challenge" | "/v2/login", token?: string): Request {
		return new Request(`http://localhost${path}`, {
			method: "POST",
			headers: token ? { Authorization: `Bearer ${token}` } : {},
		});
	}

	it("returns 204 on /v2/challenge and 200 with user profile on /v2/login for an active user", async () => {
		const { privateKey, challenge, login } = await createFixture();
		const token = await signToken(privateKey, {
			email: "ana@example.com",
			tenant: "vsco",
		});

		const challengeRes = await challenge(post("/v2/challenge", token));
		expect(challengeRes.status).toBe(204);

		const loginRes = await login(post("/v2/login", token));
		expect(loginRes.status).toBe(200);
		expect(await loginRes.json()).toEqual({
			email: "ana@example.com",
			name: "Ana Silva",
			groups: ["editors", "editors", "staff"],
		});
	});

	it("returns 401 on missing auth, malformed token, bad signature, exp, iss, aud, tenant, or token_use without leaking 403/404", async () => {
		const { privateKey, challenge, login } = await createFixture();
		const { privateKey: wrongKey } = await generateKeyPair("RS256");

		const cases: Array<string | undefined> = [
			undefined, // missing Authorization
			"not-a-jwt", // malformed
			// Invalid signature claiming inactive/nonexistent user must stay 401 (never leak 403/404)
			await signToken(wrongKey, { email: "inactive@example.com" }),
			await signToken(wrongKey, { email: "nobody@example.com" }),
			await signToken(privateKey, { email: "ana@example.com" }, {
				exp: Math.floor(Date.now() / 1000) - 60,
			}),
			await signToken(privateKey, { email: "ana@example.com" }, { iss: "evil" }),
			await signToken(privateKey, { email: "ana@example.com" }, { aud: "other" }),
			await signToken(privateKey, { email: "ana@example.com", tenant: "acme" }),
			await signToken(privateKey, { email: "ana@example.com", token_use: "id" }),
		];

		for (const token of cases) {
			expect((await challenge(post("/v2/challenge", token))).status).toBe(401);
			expect((await login(post("/v2/login", token))).status).toBe(401);
		}
	});

	it("returns 403 for inactive users (by email or phone) and builtin identities (including root)", async () => {
		const { privateKey, challenge, login } = await createFixture();

		const tokens = [
			await signToken(privateKey, { email: "inactive@example.com" }),
			await signToken(privateKey, { phone_number: "+351910000002" }),
			...await Promise.all(
				BUILTIN_USERS.map((u) => signToken(privateKey, { email: u.email })),
			),
		];

		for (const token of tokens) {
			expect((await challenge(post("/v2/challenge", token))).status).toBe(403);
			expect((await login(post("/v2/login", token))).status).toBe(403);
		}
	});

	it("returns 404 when no local user matches a verified identity", async () => {
		const { privateKey, challenge, login } = await createFixture();
		const token = await signToken(privateKey, { email: "missing@example.com" });

		expect((await challenge(post("/v2/challenge", token))).status).toBe(404);
		expect((await login(post("/v2/login", token))).status).toBe(404);
	});

	it("returns 401 for ambiguous phone matches and 400 when a verified token lacks email/phone", async () => {
		const { privateKey, challenge, login } = await createFixture();

		const ambiguousPhone = await signToken(privateKey, { phone_number: "+351910000099" });
		expect((await challenge(post("/v2/challenge", ambiguousPhone))).status).toBe(401);
		expect((await login(post("/v2/login", ambiguousPhone))).status).toBe(401);

		const noIdentity = await signToken(privateKey, { sub: "user-without-identity" });
		expect((await challenge(post("/v2/challenge", noIdentity))).status).toBe(400);
		expect((await login(post("/v2/login", noIdentity))).status).toBe(400);
	});

	it("returns 503 with Retry-After: 5 when JWKS cannot be fetched, while authenticationMiddleware still falls back to anonymous", async () => {
		const failingServer = http.createServer((_req, res) => {
			res.writeHead(503);
			res.end("Service Unavailable");
		});
		await new Promise<void>((resolve) => failingServer.listen(0, "127.0.0.1", resolve));
		const addr = failingServer.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;

		try {
			const { tenant, privateKey, challenge, login } = await createFixture({
				remoteJwksUrl: `http://127.0.0.1:${port}/.well-known/jwks.json`,
			});
			const token = await signToken(privateKey, { email: "ana@example.com" });

			const challengeRes = await challenge(post("/v2/challenge", token));
			expect(challengeRes.status).toBe(503);
			expect(challengeRes.headers.get("Retry-After")).toBe("5");

			const loginRes = await login(post("/v2/login", token));
			expect(loginRes.status).toBe(503);
			expect(loginRes.headers.get("Retry-After")).toBe("5");

			// Other routes using authenticationMiddleware still treat JWKS outages as anonymous
			const protectedRoute = authenticationMiddleware([tenant])(async (req) =>
				Response.json(getAuthenticationContext(req))
			);
			const routeRes = await protectedRoute(
				new Request("http://localhost/v2/nodes", {
					headers: { Authorization: `Bearer ${token}` },
				}),
			);
			expect(routeRes.status).toBe(200);
			expect((await routeRes.json()).principal.email).toBe(ANONYMOUS_USER_EMAIL);
		} finally {
			await new Promise<void>((resolve) => failingServer.close(() => resolve()));
		}
	});
});
