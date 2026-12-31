import { Logger } from "shared/logger.ts";
import {
	DEFAULT_MCP_MAX_REQUEST_BODY_BYTES,
	McpHttpConfigurationSchema,
	ServerConfiguration,
	ServerCorsConfigurationSchema,
	ServerExternalTokensConfigurationSchema,
} from "api/http_server_configuration.ts";
import { fileExistsSync } from "shared/os_helpers.ts";
import { PORT } from "./server_defaults.ts";
import { readTenantConfigurationState } from "./tenant_configuration_files.ts";
import { join, resolve } from "node:path";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import process from "node:process";
import { Buffer } from "node:buffer";
import {
	getDefaultDataDir,
	resolveConfigPath,
	resolveTenantConfigurationPaths,
} from "./configuration_paths.ts";
import { exportJWK, generateKeyPair } from "jose";

/**
 * Resolves the default configuration directory.
 * Unix: $HOME/.config/antbox
 * Windows: %USERPROFILE%/.config/antbox
 */
export function getDefaultConfigDir(): string {
	const home = process.env.HOME || process.env.USERPROFILE || "";
	return join(home, ".config", "antbox");
}

/**
 * Loads the server configuration from the given configuration directory.
 * If the directory or config files are missing, they will be auto-generated.
 *
 * @remarks
 * External setup:
 * - Provide a valid config directory path, or leave undefined for default.
 * - Ensure the process can read and write the config dir.
 *
 * @example
 * const config = await loadConfiguration("/var/lib/antbox");
 */
export async function loadConfiguration(
	configDir?: string,
	dataDir?: string,
): Promise<ServerConfiguration> {
	const dir = configDir || getDefaultConfigDir();
	const dataRoot = resolve(dataDir || getDefaultDataDir());

	if (!fileExistsSync(dir)) {
		fsSync.mkdirSync(dir, { recursive: true });
		Logger.info(`Created configuration directory: ${dir}`);
	}

	const configPath = join(dir, "config.toml");
	if (!fileExistsSync(configPath)) {
		const defaultConfig = `engine = "hono"
port = 7180
logLevel = "info"
rootPasswd = "${crypto.randomUUID()}"
key = "antbox.key"
jwks = "antbox.jwks"
corsAllowedOrigins = []
mcpAllowedOrigins = []
mcpMaxRequestBodyBytes = ${DEFAULT_MCP_MAX_REQUEST_BODY_BYTES}

[[tenants]]
name = "default"
storage = ["flat_file/flat_file_storage_provider.ts", "default/storage"]
database = ["sqlite", "default"]

[tenants.limits]
storage = "pay-as-you-go"
tokens = 0
`;
		await fs.writeFile(configPath, defaultConfig, { mode: 0o600 });
		Logger.info(`Created default configuration file: ${configPath}`);
	}

	const keyPath = join(dir, "antbox.key");
	if (!fileExistsSync(keyPath)) {
		const randomBytes = new Uint8Array(32);
		crypto.getRandomValues(randomBytes);
		await fs.writeFile(keyPath, Buffer.from(randomBytes).toString("base64"), { mode: 0o600 });
		Logger.info(`Generated new symmetric key at: ${keyPath}`);
	}

	const jwksPath = join(dir, "antbox.jwks");
	const privateJwkPath = join(dir, "antbox-private.jwk");
	if (!fileExistsSync(jwksPath) || !fileExistsSync(privateJwkPath)) {
		const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
		const pubJwk = { ...(await exportJWK(publicKey)), alg: "ES256", kid: "antbox-auto-key" };
		const privJwk = { ...(await exportJWK(privateKey)), alg: "ES256", kid: "antbox-auto-key" };

		await fs.writeFile(jwksPath, JSON.stringify({ keys: [pubJwk] }, null, 2));
		await fs.writeFile(privateJwkPath, JSON.stringify(privJwk, null, 2), { mode: 0o600 });
		Logger.info(`Generated new JWKS at: ${jwksPath}`);
	}

	const state = await readTenantConfigurationState(dir);
	const mcpValidation = McpHttpConfigurationSchema.safeParse(state.rawConfig);
	if (!mcpValidation.success) {
		const details = mcpValidation.error.issues.map((issue) => {
			const field = issue.path.length ? `${issue.path.join(".")}: ` : "";
			return `${field}${issue.message}`;
		}).join("; ");
		const error = new Error(`Invalid configuration at ${state.configPath}: ${details}`);
		Logger.error(error.message);
		throw error;
	}

	const externalTokensValidation = ServerExternalTokensConfigurationSchema.safeParse(
		state.rawConfig,
	);
	if (!externalTokensValidation.success) {
		const details = externalTokensValidation.error.issues.map((issue) => {
			const field = issue.path.length ? `${issue.path.join(".")}: ` : "";
			return `${field}${issue.message}`;
		}).join("; ");
		const error = new Error(`Invalid configuration at ${state.configPath}: ${details}`);
		Logger.error(error.message);
		throw error;
	}

	const corsValidation = ServerCorsConfigurationSchema.safeParse(state.rawConfig);
	if (!corsValidation.success) {
		const details = corsValidation.error.issues.map((issue) => {
			const field = issue.path.length ? `${issue.path.join(".")}: ` : "";
			return `${field}${issue.message}`;
		}).join("; ");
		const error = new Error(`Invalid configuration at ${state.configPath}: ${details}`);
		Logger.error(error.message);
		throw error;
	}

	const config = {
		...state.rawConfig,
		...(externalTokensValidation.data.externalTokens !== undefined
			? { externalTokens: externalTokensValidation.data.externalTokens }
			: {}),
		corsAllowedOrigins: corsValidation.data.corsAllowedOrigins ?? [],
		mcpAllowedOrigins: mcpValidation.data.mcpAllowedOrigins ?? [],
		mcpMaxRequestBodyBytes: mcpValidation.data.mcpMaxRequestBodyBytes ??
			DEFAULT_MCP_MAX_REQUEST_BODY_BYTES,
		tenants: structuredClone(state.effectiveTenants),
		adminTenantName: state.adminTenantName,
	} as unknown as ServerConfiguration;

	if (!config.port) config.port = PORT;

	if (config.logLevel && process.env.ANTBOX_LOG_LEVEL === undefined) {
		process.env.ANTBOX_LOG_LEVEL = config.logLevel;
	}

	if (config.key) config.key = resolveConfigPath(dir, config.key);
	else config.key = keyPath;

	if (config.jwks && !config.jwks.startsWith("http://") && !config.jwks.startsWith("https://")) {
		config.jwks = resolveConfigPath(dir, config.jwks);
	} else if (!config.jwks) {
		config.jwks = jwksPath;
	}

	for (const tenant of config.tenants) {
		resolveTenantConfigurationPaths(tenant, dir, dataRoot);
	}

	return config;
}
