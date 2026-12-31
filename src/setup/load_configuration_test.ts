import { describe, it } from "bdd";
import { expect } from "expect";
import { join } from "node:path";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { stringify } from "smol-toml";
import type { TenantConfiguration } from "api/http_server_configuration.ts";
import { DEFAULT_MCP_MAX_REQUEST_BODY_BYTES } from "api/http_server_configuration.ts";
import { loadConfiguration } from "./load_configuration.ts";
import { TENANT_SAMPLE_FILE } from "./tenant_configuration_files.ts";

function tenant(name: string, storagePath?: string): TenantConfiguration {
	return {
		name,
		storage: storagePath
			? ["flat_file/flat_file_storage_provider.ts", storagePath]
			: ["inmem/inmem_storage_provider.ts"],
		database: ["inmem"],
		limits: { storage: 10, tokens: 0 },
	};
}

function tenantToml(name: string, storagePath?: string): string {
	return stringify({ ...tenant(name, storagePath) });
}

async function withConfigDir(
	config: Record<string, unknown>,
	run: (dir: string) => Promise<void>,
): Promise<void> {
	const dir = await fs.mkdtemp(join(tmpdir(), "antbox-config-test-"));
	try {
		await fs.writeFile(join(dir, "config.toml"), stringify(config));
		await run(dir);
	} finally {
		await fs.rm(dir, { recursive: true });
	}
}

describe("loadConfiguration", () => {
	it("generates a private random root password and preserves it on reload", async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), "antbox-credentials-test-"));
		try {
			const configDir = join(dir, "first");
			const first = await loadConfiguration(configDir);
			const second = await loadConfiguration(join(dir, "second"));
			expect(first.rootPasswd).toMatch(/^[0-9a-f-]{36}$/);
			expect(first.rootPasswd).not.toBe(second.rootPasswd);
			expect((await loadConfiguration(configDir)).rootPasswd).toBe(first.rootPasswd);
			if (process.platform !== "win32") {
				for (const filename of ["config.toml", "antbox.key", "antbox-private.jwk"]) {
					const stat = await fs.stat(join(configDir, filename));
					expect(stat.mode! & 0o777).toBe(0o600);
				}
			}
		} finally {
			await fs.rm(dir, { recursive: true });
		}
	});

	it("generates default tenant paths under dataDir", async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), "antbox-default-config-test-"));
		const dataDir = join(dir, "runtime-data");
		try {
			const config = await loadConfiguration(join(dir, "config"), dataDir);
			const tenant = config.tenants[0];
			expect(tenant.storage[1]).toBe(join(dataDir, "default/storage"));
			expect(tenant.database).toEqual(["sqlite", join(dataDir, "default")]);
			await expect(fs.stat(dataDir)).rejects.toThrow();
		} finally {
			await fs.rm(dir, { recursive: true });
		}
	});

	it("does not create an unused data directory", async () => {
		await withConfigDir({ tenants: [tenant("default")] }, async (dir) => {
			const dataDir = join(dir, "runtime-data");
			await loadConfiguration(dir, dataDir);
			await expect(fs.stat(dataDir)).rejects.toThrow();
		});
	});

	it("merges tenant files in canonical order and lets files override inline tenants", async () => {
		await withConfigDir(
			{ engine: "oak", tenants: [tenant("default"), tenant("zeta")] },
			async (dir) => {
				const tenantsDir = join(dir, "tenants.d");
				await fs.mkdir(tenantsDir);
				await fs.writeFile(
					join(tenantsDir, "default.toml"),
					tenantToml("default", "./external-storage"),
				);
				await fs.writeFile(
					join(tenantsDir, "beta.toml"),
					tenantToml("beta"),
				);
				await fs.writeFile(
					join(tenantsDir, "alpha.toml"),
					tenantToml("alpha"),
				);
				await fs.writeFile(join(tenantsDir, "ignored.txt"), "not toml");

				const dataDir = join(dir, "runtime-data");
				const config = await loadConfiguration(dir, dataDir);

				expect(config.tenants.map(({ name }) => name)).toEqual([
					"default",
					"zeta",
					"alpha",
					"beta",
				]);
				expect(config.tenants[0].storage[1]).toBe(join(dataDir, "external-storage"));
				expect(config.adminTenantName).toBe("default");
				expect(await fs.stat(join(tenantsDir, TENANT_SAMPLE_FILE))).toBeDefined();
			},
		);
	});

	it("resolves the default and configured session paths against dataDir", async () => {
		const base = tenant("default");
		base.ai = { enabled: true, defaultModel: ["google/gemini-2.5-flash"] };
		base.limits.tokens = 1;
		const custom = tenant("custom");
		custom.ai = {
			enabled: true,
			defaultModel: ["google/gemini-2.5-flash", "medium"],
			sessionsPath: "sessions/custom",
		};
		custom.limits.tokens = 1;
		await withConfigDir({ tenants: [base, custom] }, async (dir) => {
			const dataDir = join(dir, "runtime-data");
			const config = await loadConfiguration(dir, dataDir);
			expect(config.tenants[0].ai?.sessionsPath).toBe(join(dataDir, "default/ai-sessions"));
			expect(config.tenants[1].ai?.sessionsPath).toBe(join(dataDir, "sessions/custom"));
		});
	});

	it("uses a tenant named default as admin even when it is not first", async () => {
		await withConfigDir({ tenants: [tenant("company"), tenant("default")] }, async (dir) => {
			const config = await loadConfiguration(dir);
			expect(config.adminTenantName).toBe("default");
		});
	});

	it("uses the first inline tenant as admin when no tenant is named default", async () => {
		await withConfigDir({ tenants: [tenant("company-b"), tenant("company-a")] }, async (dir) => {
			const config = await loadConfiguration(dir);
			expect(config.adminTenantName).toBe("company-b");
		});
	});

	it("does not select an admin tenant when all tenants come from tenant files", async () => {
		await withConfigDir({}, async (dir) => {
			const tenantsDir = join(dir, "tenants.d");
			await fs.mkdir(tenantsDir);
			await fs.writeFile(
				join(tenantsDir, "company.toml"),
				tenantToml("company"),
			);

			const config = await loadConfiguration(dir);
			expect(config.adminTenantName).toBeNull();
		});
	});

	it("rejects traversing data paths", async () => {
		await withConfigDir(
			{ tenants: [tenant("default", "../outside")] },
			async (dir) => {
				await expect(loadConfiguration(dir, join(dir, "runtime-data"))).rejects.toThrow(
					"must not contain '..'",
				);
			},
		);
	});

	it("rejects tenant files whose names do not match their tenant", async () => {
		await withConfigDir({ tenants: [tenant("default")] }, async (dir) => {
			const tenantsDir = join(dir, "tenants.d");
			await fs.mkdir(tenantsDir);
			await fs.writeFile(
				join(tenantsDir, "wrong.toml"),
				tenantToml("company"),
			);

			await expect(loadConfiguration(dir)).rejects.toThrow("must match filename wrong");
		});
	});

	it("rejects malformed tenant TOML", async () => {
		await withConfigDir({ tenants: [tenant("default")] }, async (dir) => {
			const tenantsDir = join(dir, "tenants.d");
			await fs.mkdir(tenantsDir);
			await fs.writeFile(join(tenantsDir, "broken.toml"), "name = [");

			await expect(loadConfiguration(dir)).rejects.toThrow("invalid TOML");
		});
	});

	it("rejects an existing tenants.d path that is not a readable directory", async () => {
		await withConfigDir({ tenants: [tenant("default")] }, async (dir) => {
			await fs.writeFile(join(dir, "tenants.d"), "not a directory");
			await expect(loadConfiguration(dir)).rejects.toThrow("is not a directory");
		});
	});

	it("rejects configurations without tenants", async () => {
		await withConfigDir({}, async (dir) => {
			await expect(loadConfiguration(dir)).rejects.toThrow("at least one tenant is required");
		});
	});

	it("defaults the MCP HTTP security settings", async () => {
		await withConfigDir({ tenants: [tenant("default")] }, async (dir) => {
			const config = await loadConfiguration(dir);
			expect(config.corsAllowedOrigins).toEqual([]);
			expect(config.mcpAllowedOrigins).toEqual([]);
			expect(config.mcpMaxRequestBodyBytes).toBe(DEFAULT_MCP_MAX_REQUEST_BODY_BYTES);
			expect(DEFAULT_MCP_MAX_REQUEST_BODY_BYTES).toBe(1048576);
		});
	});

	it("canonicalizes valid corsAllowedOrigins and rejects invalid origins", async () => {
		await withConfigDir({
			corsAllowedOrigins: [
				"HTTPS://Portal.Example.COM:443",
				"http://LOCALHOST:80",
				"https://app.example.com:8443",
			],
			tenants: [tenant("default")],
		}, async (dir) => {
			const config = await loadConfiguration(dir);
			expect(config.corsAllowedOrigins).toEqual([
				"https://portal.example.com",
				"http://localhost",
				"https://app.example.com:8443",
			]);
		});

		for (
			const badOrigin of [
				"",
				"null",
				"*",
				"https://portal.example.com/",
				"https://portal.example.com/path",
				"https://portal.example.com?a=1",
				"https://portal.example.com#frag",
				"https://user@portal.example.com",
				"ftp://portal.example.com",
			]
		) {
			await withConfigDir(
				{ corsAllowedOrigins: [badOrigin], tenants: [tenant("default")] },
				async (dir) => {
					await expect(loadConfiguration(dir)).rejects.toThrow("corsAllowedOrigins");
				},
			);
		}
	});

	it("honors explicit MCP HTTP security settings", async () => {
		await withConfigDir({
			mcpAllowedOrigins: ["https://app.example"],
			mcpMaxRequestBodyBytes: 2048,
			tenants: [tenant("default")],
		}, async (dir) => {
			const config = await loadConfiguration(dir);
			expect(config.mcpAllowedOrigins).toEqual(["https://app.example"]);
			expect(config.mcpMaxRequestBodyBytes).toBe(2048);
		});
	});

	it("rejects invalid MCP HTTP security settings", async () => {
		await withConfigDir(
			{ mcpMaxRequestBodyBytes: 0, tenants: [tenant("default")] },
			async (dir) => {
				await expect(loadConfiguration(dir)).rejects.toThrow("mcpMaxRequestBodyBytes");
			},
		);

		await withConfigDir(
			{ mcpMaxRequestBodyBytes: 1.5, tenants: [tenant("default")] },
			async (dir) => {
				await expect(loadConfiguration(dir)).rejects.toThrow("mcpMaxRequestBodyBytes");
			},
		);

		await withConfigDir(
			{ mcpAllowedOrigins: [""], tenants: [tenant("default")] },
			async (dir) => {
				await expect(loadConfiguration(dir)).rejects.toThrow("mcpAllowedOrigins");
			},
		);
	});

	it("refuses legacy repository keys in config.toml and names the replacement", async () => {
		const { database: _database, ...base } = tenant("acme");
		const legacy = {
			...base,
			repository: ["sqlite/sqlite_node_repository.ts", "acme/repository"],
			configurationRepository: ["sqlite/sqlite_configuration_repository.ts", "acme/config"],
			eventStoreRepository: ["sqlite/sqlite_event_store_repository.ts", "acme/events"],
		};
		await withConfigDir({ tenants: [legacy] }, async (dir) => {
			await expect(loadConfiguration(dir)).rejects.toThrow(
				`Invalid configuration at ${join(dir, "config.toml")} tenant 0: tenant "acme" uses ` +
					"repository, configurationRepository, eventStoreRepository, which are no longer " +
					'supported; use database = ["sqlite", "acme"] instead',
			);
		});
	});

	it("refuses legacy repository keys in tenant files", async () => {
		await withConfigDir({ tenants: [tenant("default")] }, async (dir) => {
			const tenantsDir = join(dir, "tenants.d");
			await fs.mkdir(tenantsDir);
			const { database: _database, ...base } = tenant("company");
			await fs.writeFile(
				join(tenantsDir, "company.toml"),
				stringify({
					...base,
					repository: ["sqlite/sqlite_node_repository.ts", "company/repository"],
				}),
			);

			await expect(loadConfiguration(dir)).rejects.toThrow(
				`Invalid configuration at ${join(tenantsDir, "company.toml")}: tenant "company" uses ` +
					'repository, which is no longer supported; use database = ["sqlite", "company"] instead',
			);
		});
	});

	it("rejects flat_file as a database kind", async () => {
		await withConfigDir(
			{ tenants: [{ ...tenant("default"), database: ["flat_file", "x"] }] },
			async (dir) => {
				await expect(loadConfiguration(dir)).rejects.toThrow("kind must be one of");
			},
		);
	});

	it("loads server/tenant externalTokens and tenant mcpOAuth configuration", async () => {
		await withConfigDir({
			externalTokens: {
				issuers: ["lightray"],
				audiences: ["antbox"],
				requireTenantClaim: false,
			},
			tenants: [
				{
					...tenant("vsco"),
					externalTokens: { requireTenantClaim: true },
					mcpOAuth: {
						resource: "https://vsco.lightray.example/mcp",
						issuer: "https://vsco.lightray.example",
						jwks: "mcp.jwks",
					},
				},
			],
		}, async (dir) => {
			const config = await loadConfiguration(dir);
			expect(config.externalTokens).toEqual({
				issuers: ["lightray"],
				audiences: ["antbox"],
				requireTenantClaim: false,
			});
			expect(config.tenants[0].externalTokens).toEqual({ requireTenantClaim: true });
			expect(config.tenants[0].mcpOAuth).toEqual({
				resource: "https://vsco.lightray.example/mcp",
				issuer: "https://vsco.lightray.example",
				jwks: join(dir, "mcp.jwks"),
			});
		});

		await withConfigDir({
			externalTokens: { issuers: [""] },
			tenants: [tenant("default")],
		}, async (dir) => {
			await expect(loadConfiguration(dir)).rejects.toThrow("externalTokens");
		});

		await withConfigDir({
			tenants: [
				{
					...tenant("default"),
					mcpOAuth: {
						resource: "not-a-url",
						issuer: "https://vsco.lightray.example",
					},
				},
			],
		}, async (dir) => {
			await expect(loadConfiguration(dir)).rejects.toThrow("mcpOAuth");
		});

		await withConfigDir({
			tenants: [
				{
					...tenant("vsco"),
					mcpOAuth: {
						resource: "https://shared.lightray.example/mcp",
						issuer: "https://shared.lightray.example",
					},
				},
				{
					...tenant("acme"),
					mcpOAuth: {
						resource: "HTTPS://SHARED.LIGHTRAY.EXAMPLE:443/mcp/",
						issuer: "https://shared.lightray.example",
					},
				},
			],
		}, async (dir) => {
			await expect(loadConfiguration(dir)).rejects.toThrow("duplicate mcpOAuth.resource");
		});
	});
});
