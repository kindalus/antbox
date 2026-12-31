import { describe, it } from "bdd";
import { expect } from "expect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import fs from "node:fs/promises";
import process from "node:process";
import { tempPath } from "shared/temp_path.ts";
import { Logger } from "shared/logger.ts";
import { stub } from "shared/testing/stub.ts";

import type { AuthenticationContext } from "application/security/authentication_context.ts";
import { ADMINS_GROUP_UUID } from "domain/configuration/builtin_groups.ts";
import type { ServerConfiguration, TenantConfiguration } from "api/http_server_configuration.ts";
import { stringify } from "smol-toml";
import { loadConfiguration } from "./load_configuration.ts";
import { setupTenants } from "./setup_tenants.ts";
import { loadPiCodingAgent } from "application/ai/pi_coding_agent.ts";

await loadPiCodingAgent();

describe("setupTenants", () => {
	function createAdminContext(tenant: string): AuthenticationContext {
		return {
			tenant,
			mode: "Action",
			principal: {
				email: "admin@example.com",
				groups: [ADMINS_GROUP_UUID],
			},
		};
	}

	async function createJwksFile() {
		const { publicKey, privateKey } = await generateKeyPair("RS256");
		const jwksPath = tempPath(tmpdir(), "antbox-") + ".jwks.json";
		await fs.writeFile(
			jwksPath,
			JSON.stringify({
				keys: [{ ...(await exportJWK(publicKey)), alg: "RS256", kid: "test-key" }],
			}),
		);

		return { jwksPath, privateKey };
	}

	async function createStorageProviderModule() {
		const adaptersDir = `${process.cwd()}/src/adapters`;
		const modulePath = tempPath(adaptersDir, ".tmp-storage-provider-") + ".ts";
		const relativeModulePath = `./${basename(modulePath)}`;

		await fs.writeFile(
			modulePath,
			[
				'import { right } from "../shared/either.ts";',
				"",
				"let listenerRegistered = false;",
				"",
				"export function wasListenerRegistered() {",
				"\treturn listenerRegistered;",
				"}",
				"",
				"export default function buildStorageProvider() {",
				"\treturn Promise.resolve(right({",
				"\t\tdelete: async () => right(undefined),",
				"\t\tmkdir: async () => right(undefined),",
				"\t\trmdir: async () => right(undefined),",
				"\t\twrite: async () => right(undefined),",
				'\t\tread: async () => right(new File([], "test.txt")),',
				"\t\tstartListeners: (subscribe) => {",
				'\t\t\tlistenerRegistered = typeof subscribe === "function";',
				"\t\t},",
				"\t\tprovideCDN: () => false,",
				"\t\tgetCDNUrl: () => undefined,",
				"\t}));",
				"}",
			].join("\n"),
		);

		return { modulePath, relativeModulePath };
	}

	async function signExternalToken(
		privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"],
		email: string,
	): Promise<string> {
		return new SignJWT({ email })
			.setProtectedHeader({ alg: "RS256", kid: "test-key" })
			.setIssuedAt()
			.setIssuer("external-idp")
			.setExpirationTime("1h")
			.sign(privateKey);
	}

	function createTenantConfig(name: string): TenantConfiguration {
		return {
			name,
			storage: ["inmem/inmem_storage_provider.ts"],
			database: ["inmem"],
			limits: {
				storage: 10,
				tokens: 0,
			},
		};
	}

	it("sets up multiple tenants that share adapter modules", async () => {
		const { jwksPath } = await createJwksFile();

		try {
			const config: ServerConfiguration = {
				rootPasswd: "global-root",
				key: "c2VydmVyLXNlY3JldA==",
				jwks: jwksPath,
				tenants: [
					createTenantConfig("tenant-a"),
					createTenantConfig("tenant-b"),
				],
			};

			const tenants = await setupTenants(config);
			expect(tenants.map(({ name }) => name)).toEqual(["tenant-a", "tenant-b"]);
		} finally {
			await fs.unlink(jwksPath);
		}
	});

	it("requires an explicit nonempty root password globally or for each tenant", async () => {
		const { jwksPath } = await createJwksFile();
		try {
			for (const rootPasswd of [undefined, "", "   "]) {
				await expect(setupTenants({
					rootPasswd,
					key: "c2VydmVyLXNlY3JldA==",
					jwks: jwksPath,
					tenants: [createTenantConfig("tenant-a")],
				})).rejects.toThrow("rootPasswd");
			}
			await expect(setupTenants({
				rootPasswd: "global-root",
				key: "c2VydmVyLXNlY3JldA==",
				jwks: jwksPath,
				tenants: [{
					...createTenantConfig("tenant-a"),
					rootPasswd: "",
				}],
			})).rejects.toThrow("rootPasswd");
		} finally {
			await fs.unlink(jwksPath);
		}
	});

	it("inherits global rootPasswd, key, and jwks when tenant values are absent", async () => {
		const { jwksPath, privateKey } = await createJwksFile();

		try {
			const config: ServerConfiguration = {
				rootPasswd: "global-root",
				key: "c2VydmVyLXNlY3JldA==",
				jwks: jwksPath,
				tenants: [createTenantConfig("tenant-a")],
			};

			const [tenant] = await setupTenants(config);
			expect(tenant.isAdminTenant).toBe(true);
			expect(tenant.rootPasswd).toBe("global-root");
			expect(tenant.symmetricKey).toBe("c2VydmVyLXNlY3JldA==");
			expect(tenant.limits).toEqual({ storage: 10, tokens: 0 });

			await tenant.usersService.createUser(createAdminContext(tenant.name), {
				email: "john.doe@example.com",
				title: "John Doe",
				group: "developers",
				groups: ["developers", "staff"],
				hasWhatsapp: false,
				active: true,
			});

			const token = await signExternalToken(privateKey, "john.doe@example.com");
			const principalOrErr = await tenant.externalLoginService.resolvePrincipal(token);

			expect(principalOrErr.isRight()).toBe(true);
			if (principalOrErr.isRight()) {
				expect(principalOrErr.value.email).toBe("john.doe@example.com");
			}
		} finally {
			await fs.unlink(jwksPath);
		}
	});

	it("registers storage provider listeners during tenant setup", async () => {
		const { jwksPath } = await createJwksFile();
		const { modulePath: storageModulePath, relativeModulePath: storageModule } =
			await createStorageProviderModule();

		try {
			const config: ServerConfiguration = {
				rootPasswd: "global-root",
				key: "c2VydmVyLXNlY3JldA==",
				jwks: jwksPath,
				tenants: [{
					...createTenantConfig("tenant-storage-listeners"),
					storage: [storageModule],
				}],
			};

			await setupTenants(config);

			const storageModuleExports = await import(`file://${storageModulePath}`);
			expect(storageModuleExports.wasListenerRegistered()).toBe(true);
		} finally {
			await fs.unlink(storageModulePath);
			await fs.unlink(jwksPath);
		}
	});

	it("rejects non-zero token limits when AI is disabled", async () => {
		const { jwksPath } = await createJwksFile();

		try {
			const config: ServerConfiguration = {
				rootPasswd: "global-root",
				key: "c2VydmVyLXNlY3JldA==",
				jwks: jwksPath,
				tenants: [{
					...createTenantConfig("tenant-invalid-ai-disabled"),
					limits: {
						storage: 10,
						tokens: 1,
					},
				}],
			};

			await expect(setupTenants(config)).rejects.toThrow(
				"Tenant tenant-invalid-ai-disabled: tokens limit must be 0 when AI is disabled",
			);
		} finally {
			await fs.unlink(jwksPath);
		}
	});

	it("rejects zero token limits when AI is enabled", async () => {
		const { jwksPath } = await createJwksFile();

		try {
			const config: ServerConfiguration = {
				rootPasswd: "global-root",
				key: "c2VydmVyLXNlY3JldA==",
				jwks: jwksPath,
				tenants: [{
					...createTenantConfig("tenant-invalid-ai-enabled"),
					ai: {
						enabled: true,
						defaultModel: ["google/gemini-2.5-flash"],
					},
					limits: {
						storage: 10,
						tokens: 0,
					},
				}],
			};

			await expect(setupTenants(config)).rejects.toThrow(
				"Tenant tenant-invalid-ai-enabled: tokens limit must be greater than 0 when AI is enabled",
			);
		} finally {
			await fs.unlink(jwksPath);
		}
	});

	it("prefers tenant auth values over global ones", async () => {
		const globalJwks = await createJwksFile();
		const tenantJwks = await createJwksFile();

		try {
			const config: ServerConfiguration = {
				rootPasswd: "global-root",
				key: "Z2xvYmFsLXNlY3JldA==",
				jwks: globalJwks.jwksPath,
				tenants: [{
					...createTenantConfig("tenant-b"),
					rootPasswd: "tenant-root",
					key: "dGVuYW50LXNlY3JldA==",
					jwks: tenantJwks.jwksPath,
				}],
			};

			const [tenant] = await setupTenants(config);
			expect(tenant.rootPasswd).toBe("tenant-root");
			expect(tenant.symmetricKey).toBe("dGVuYW50LXNlY3JldA==");

			await tenant.usersService.createUser(createAdminContext(tenant.name), {
				email: "john.doe@example.com",
				title: "John Doe",
				group: "developers",
				groups: ["developers", "staff"],
				hasWhatsapp: false,
				active: true,
			});

			const tenantToken = await signExternalToken(tenantJwks.privateKey, "john.doe@example.com");
			const tenantPrincipalOrErr = await tenant.externalLoginService.resolvePrincipal(
				tenantToken,
			);
			expect(tenantPrincipalOrErr.isRight()).toBe(true);

			const globalToken = await signExternalToken(globalJwks.privateKey, "john.doe@example.com");
			const globalPrincipalOrErr = await tenant.externalLoginService.resolvePrincipal(
				globalToken,
			);
			expect(globalPrincipalOrErr.isLeft()).toBe(true);
		} finally {
			await fs.unlink(globalJwks.jwksPath);
			await fs.unlink(tenantJwks.jwksPath);
		}
	});

	it("boots a sqlite tenant from config.toml with all three databases in one folder", async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), "antbox-sqlite-e2e-"));
		try {
			const configDir = join(dir, "config");
			const dataDir = join(dir, "data");
			await fs.mkdir(configDir);
			await fs.writeFile(
				join(configDir, "config.toml"),
				stringify({
					rootPasswd: "root",
					tenants: [{
						name: "default",
						storage: ["inmem/inmem_storage_provider.ts"],
						database: ["sqlite", "db"],
						limits: { storage: 10, tokens: 0 },
					}],
				}),
			);

			const config = await loadConfiguration(configDir, dataDir);
			expect(config.tenants[0].database).toEqual(["sqlite", join(dataDir, "db")]);
			await setupTenants(config);

			expect((await fs.readdir(join(dataDir, "db"))).filter((f) => f.endsWith(".db")).sort())
				.toEqual(["config.db", "events.db", "nodes.db"]);
		} finally {
			await fs.rm(dir, { recursive: true });
		}
	});

	it("refuses to start on a legacy sqlite layout without touching it", async () => {
		const { jwksPath } = await createJwksFile();
		const folder = await fs.mkdtemp(join(tmpdir(), "antbox-legacy-"));
		try {
			await fs.mkdir(join(folder, "repository"));
			await fs.writeFile(join(folder, "repository", "nodes.db"), "x");

			await expect(setupTenants({
				rootPasswd: "global-root",
				key: "c2VydmVyLXNlY3JldA==",
				jwks: jwksPath,
				tenants: [{ ...createTenantConfig("legacy"), database: ["sqlite", folder] }],
			})).rejects.toThrow(`mv ${folder}/repository/nodes.db* ${folder}/`);
			expect((await fs.readdir(folder, { recursive: true })).sort())
				.toEqual(["repository", "repository/nodes.db"]);
		} finally {
			await fs.rm(folder, { recursive: true });
			await fs.unlink(jwksPath);
		}
	});

	it("warns once per startup when externalTokens is unconfigured and wires policy + mcpOAuth forbidden audiences", async () => {
		const { jwksPath, privateKey } = await createJwksFile();
		try {
			// 1. Two tenants without externalTokens -> exactly ONE warning
			const warnings: string[] = [];
			const warnStub = stub(Logger, "warn", (msg: unknown) => {
				if (typeof msg === "string" && msg.includes("External tokens do not verify")) {
					warnings.push(msg);
				}
			});
			try {
				await setupTenants({
					rootPasswd: "global-root",
					key: "c2VydmVyLXNlY3JldA==",
					jwks: jwksPath,
					tenants: [createTenantConfig("vsco"), createTenantConfig("acme")],
				});
			} finally {
				warnStub.restore();
			}
			expect(warnings).toHaveLength(1);

			// 2. Configured externalTokens (with per-tenant override and mcpOAuth) -> 0 startup warnings
			const configuredWarnings: string[] = [];
			const warnStub2 = stub(Logger, "warn", (msg: unknown) => {
				if (typeof msg === "string" && msg.includes("External tokens do not verify")) {
					configuredWarnings.push(msg);
				}
			});
			let tenants: Awaited<ReturnType<typeof setupTenants>>;
			try {
				tenants = await setupTenants({
					rootPasswd: "global-root",
					key: "c2VydmVyLXNlY3JldA==",
					jwks: jwksPath,
					externalTokens: {
						issuers: ["lightray"],
						audiences: ["antbox"],
					},
					tenants: [
						{
							...createTenantConfig("vsco"),
							mcpOAuth: {
								resource: "https://vsco.lightray.example/mcp",
								issuer: "https://vsco.lightray.example",
							},
						},
						{
							...createTenantConfig("acme"),
							externalTokens: {
								requireTenantClaim: true,
							},
						},
					],
				});
			} finally {
				warnStub2.restore();
			}
			expect(configuredWarnings).toHaveLength(0);

			const [vsco, acme] = tenants;
			for (const t of [vsco, acme]) {
				const createdUser = await t.usersService.createUser(createAdminContext(t.name), {
					email: "ana@example.com",
					title: "Ana Silva",
					group: "editors",
					groups: ["editors"],
					hasWhatsapp: false,
					active: true,
				});
				expect(createdUser.isRight()).toBe(true);
			}

			// Token with tenant: "default" resolves to first tenant (vsco), rejected on acme
			const defaultToken = await new SignJWT({ email: "ana@example.com", tenant: "default" })
				.setProtectedHeader({ alg: "RS256", kid: "test-key" })
				.setIssuedAt()
				.setIssuer("lightray")
				.setAudience("antbox")
				.setExpirationTime("1h")
				.sign(privateKey);
			expect((await vsco.externalLoginService.resolvePrincipal(defaultToken)).isRight()).toBe(
				true,
			);
			expect((await acme.externalLoginService.resolvePrincipal(defaultToken)).isLeft()).toBe(
				true,
			);

			// acme inherits server issuers/audiences and enforces its requireTenantClaim: true override (A2-3)
			const evilIssuerToken = await new SignJWT({ email: "ana@example.com", tenant: "acme" })
				.setProtectedHeader({ alg: "RS256", kid: "test-key" })
				.setIssuedAt()
				.setIssuer("evil")
				.setAudience("antbox")
				.setExpirationTime("1h")
				.sign(privateKey);
			expect((await acme.externalLoginService.resolvePrincipal(evilIssuerToken)).isLeft()).toBe(
				true,
			);

			const noTenantToken = await new SignJWT({ email: "ana@example.com" })
				.setProtectedHeader({ alg: "RS256", kid: "test-key" })
				.setIssuedAt()
				.setIssuer("lightray")
				.setAudience("antbox")
				.setExpirationTime("1h")
				.sign(privateKey);
			expect((await acme.externalLoginService.resolvePrincipal(noTenantToken)).isLeft()).toBe(
				true,
			);

			// Token with vsco's MCP resource audience (including non-canonical uppercase/port/slash) is rejected on acme's REST API
			for (
				const aud of [
					"https://vsco.lightray.example/mcp",
					"HTTPS://VSCO.LIGHTRAY.EXAMPLE:443/mcp/",
				]
			) {
				const mcpToken = await new SignJWT({
					email: "ana@example.com",
					tenant: "acme",
					token_use: "access",
				})
					.setProtectedHeader({ alg: "RS256", kid: "test-key" })
					.setIssuedAt()
					.setIssuer("lightray")
					.setAudience(aud)
					.setExpirationTime("1h")
					.sign(privateKey);
				expect((await acme.externalLoginService.resolvePrincipal(mcpToken)).isLeft()).toBe(
					true,
				);
			}

			// Tenant override with issuers: [] disables issuer check for that tenant (A2-3)
			const [openTenant] = await setupTenants({
				rootPasswd: "global-root",
				key: "c2VydmVyLXNlY3JldA==",
				jwks: jwksPath,
				externalTokens: { issuers: ["lightray"], audiences: ["antbox"] },
				tenants: [{
					...createTenantConfig("open"),
					externalTokens: { issuers: [] },
				}],
			});
			const openUser = await openTenant.usersService.createUser(createAdminContext("open"), {
				email: "ana@example.com",
				title: "Ana Silva",
				group: "editors",
				groups: ["editors"],
				hasWhatsapp: false,
				active: true,
			});
			expect(openUser.isRight()).toBe(true);
			const anyIssuerToken = await new SignJWT({ email: "ana@example.com", tenant: "open" })
				.setProtectedHeader({ alg: "RS256", kid: "test-key" })
				.setIssuedAt()
				.setIssuer("other-idp")
				.setAudience("antbox")
				.setExpirationTime("1h")
				.sign(privateKey);
			expect((await openTenant.externalLoginService.resolvePrincipal(anyIssuerToken)).isRight())
				.toBe(true);

			// vsco has mcpOAuth wired using server jwks fallback; acme does not
			expect(vsco.mcpOAuth).toBeDefined();
			expect(acme.mcpOAuth).toBeUndefined();
			const validMcpOAuthToken = await new SignJWT({
				email: "ana@example.com",
				tenant: "vsco",
				scope: "antbox:mcp",
				token_use: "access",
			})
				.setProtectedHeader({ alg: "RS256", kid: "test-key" })
				.setIssuedAt()
				.setIssuer("https://vsco.lightray.example")
				.setAudience("https://vsco.lightray.example/mcp")
				.setExpirationTime("1h")
				.sign(privateKey);
			expect((await vsco.mcpOAuth!.verifyAccessToken(validMcpOAuthToken)).status).toBe("ok");
		} finally {
			await fs.unlink(jwksPath);
		}
	});

	it("wraps configured multimodal OCR providers with deterministic converters automatically", async () => {
		const { jwksPath } = await createJwksFile();
		const adaptersDir = `${process.cwd()}/src/adapters`;
		const ocrModulePath = tempPath(adaptersDir, ".tmp-ocr-provider-") + ".ts";
		const relativeOcrModule = `./${basename(ocrModulePath)}`;

		await fs.writeFile(
			ocrModulePath,
			[
				'import { right } from "../shared/either.ts";',
				"",
				"export const seenMimetypes: string[] = [];",
				"",
				"export default function buildOcrProvider() {",
				"\treturn Promise.resolve(right({",
				"\t\tocr: async (file: File) => {",
				"\t\t\tseenMimetypes.push(file.type);",
				'\t\t\treturn right({ text: "fallback-ocr-output" });',
				"\t\t},",
				"\t}));",
				"}",
			].join("\n"),
		);

		try {
			const [tenant] = await setupTenants({
				rootPasswd: "global-root",
				key: "c2VydmVyLXNlY3JldA==",
				jwks: jwksPath,
				tenants: [{
					...createTenantConfig("tenant-composite-ocr"),
					limits: { storage: 10, tokens: 1 },
					ai: {
						enabled: true,
						defaultModel: ["google/gemini-2.5-flash"],
						embeddingProvider: ["embeddings/deterministic_embeddings_provider.ts", "128"],
						ocrProvider: [relativeOcrModule],
					},
				}],
			});

			const adminCtx = createAdminContext("tenant-composite-ocr");
			const folder = await tenant.nodeService.create(adminCtx, {
				uuid: "json-folder",
				title: "Docs",
				mimetype: "application/vnd.antbox.folder",
				parent: "--root--",
			});
			expect(folder.isRight()).toBe(true);

			const created = await tenant.nodeService.createFile(
				adminCtx,
				new File(['{"hello":"world"}'], "data.json", { type: "application/json" }),
				{
					uuid: "json-doc",
					title: "data.json",
					mimetype: "application/json",
					parent: "json-folder",
				},
			);
			expect(created.isRight()).toBe(true);
			expect(tenant.ragService).toBeDefined();

			// Wait for the RAG indexing queue to process the created JSON file
			let contentMd: string | undefined;
			for (let i = 0; i < 40; i++) {
				const mdOrErr = await tenant.nodeService.getContentMd(adminCtx, "json-doc");
				if (mdOrErr.isRight() && mdOrErr.value.includes("```json")) {
					contentMd = mdOrErr.value;
					break;
				}
				await new Promise((r) => setTimeout(r, 25));
			}

			expect(contentMd).toBe('```json\n{"hello":"world"}\n```');
			const ocrModuleExports = await import(`file://${ocrModulePath}`);
			expect(ocrModuleExports.seenMimetypes).toEqual([]);
		} finally {
			await fs.unlink(ocrModulePath);
			await fs.unlink(jwksPath);
		}
	});
});
