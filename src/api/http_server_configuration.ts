import { z } from "zod";
import { type ModelSelection, ModelSelectionSchema } from "domain/ai/model_selection.ts";
import type { TenantLimits } from "domain/metrics/tenant_limits.ts";
import { canonicalizeResourceUrl, tryCanonicalizeResourceUrl } from "shared/resource_url.ts";
import { tryCanonicalizeOrigin } from "./cors.ts";

export { canonicalizeResourceUrl, tryCanonicalizeResourceUrl };

export const ModuleConfigurationSchema = z.tuple([z.string()]).rest(z.string());

export const RootPasswordSchema = z.string().refine((password) => password.trim().length > 0, {
	message: "rootPasswd must not be blank",
});

export const TenantNameSchema = z.string().regex(
	/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
	"must contain only lowercase letters, numbers, and internal hyphens",
);

export const StorageLimitSchema = z.union([
	z.number().nonnegative(),
	z.literal("pay-as-you-go"),
]);

export const TokenLimitSchema = z.union([
	z.number().int().nonnegative(),
	z.literal("pay-as-you-go"),
]);

export const TenantLimitsSchema = z.object({
	storage: StorageLimitSchema,
	tokens: TokenLimitSchema,
});

export const AIConfigurationSchema = z.object({
	enabled: z.boolean(),
	defaultModel: ModelSelectionSchema,
	embeddingProvider: ModuleConfigurationSchema.optional(),
	ocrProvider: ModuleConfigurationSchema.optional(),
	skillsPath: z.string().optional(),
	modelsPath: z.string().trim().min(1).optional(),
	sessionsPath: z.string().trim().min(1).optional(),
});

const OptionalNonEmptyStringSchema = z.string().trim().min(1).optional();

export const DEFAULT_MCP_MAX_REQUEST_BODY_BYTES = 1048576;

export const McpAllowedOriginsSchema = z.array(z.string().trim().min(1));

export const McpMaxRequestBodyBytesSchema = z.number().int().positive();

export const McpHttpConfigurationSchema = z.object({
	mcpAllowedOrigins: McpAllowedOriginsSchema.optional(),
	mcpMaxRequestBodyBytes: McpMaxRequestBodyBytesSchema.optional(),
});

const CorsOriginSchema = z.string().trim().min(1).refine(
	(raw) => tryCanonicalizeOrigin(raw) !== undefined,
	"must be a valid http(s) origin (scheme://host[:port]) without path, query, fragment, or userinfo",
).transform((raw) => tryCanonicalizeOrigin(raw)!);

export const CorsAllowedOriginsSchema = z.array(CorsOriginSchema);

export const ServerCorsConfigurationSchema = z.object({
	corsAllowedOrigins: CorsAllowedOriginsSchema.optional(),
});

export const ExternalTokensConfigurationSchema = z.object({
	issuers: z.array(z.string().trim().min(1)).optional(),
	audiences: z.array(z.string().trim().min(1)).optional(),
	requireTenantClaim: z.boolean().optional(),
}).strict();

export const ServerExternalTokensConfigurationSchema = z.object({
	externalTokens: ExternalTokensConfigurationSchema.optional(),
});

const HttpUrlSchema = z.string().trim().min(1).refine(
	(raw) => tryCanonicalizeResourceUrl(raw) !== undefined,
	"must be a valid http(s) URL without userinfo, query, fragment, or '//' in path",
);

const McpResourceUrlSchema = HttpUrlSchema.refine((raw) => {
	const canonical = tryCanonicalizeResourceUrl(raw);
	return canonical !== undefined && new URL(canonical).pathname === "/mcp";
}, "resource URL path must be '/mcp'");

export const McpOAuthConfigurationSchema = z.object({
	resource: McpResourceUrlSchema,
	issuer: HttpUrlSchema,
	jwks: OptionalNonEmptyStringSchema,
}).strict();

/** External JWT validation policy (server-level default or per-tenant override). */
export interface ExternalTokensConfiguration {
	/** Accepted `iss` claim values; empty or omitted skips issuer validation. */
	issuers?: string[];
	/** Accepted `aud` claim values; empty or omitted skips audience validation. */
	audiences?: string[];
	/** When true, external tokens must carry a `tenant` claim matching the resolved tenant. */
	requireTenantClaim?: boolean;
}

/** Per-tenant OAuth resource-server configuration for `/mcp`. */
export interface McpOAuthConfiguration {
	/** Canonical MCP resource URL (e.g. `https://tenant.example/mcp`). */
	resource: string;
	/** Expected OAuth authorization server issuer URL. */
	issuer: string;
	/** Optional JWKS URL or path; defaults to the tenant/server `jwks`. */
	jwks?: string;
}

/** Resolved MCP HTTP boundary settings. */
export interface McpHttpOptions {
	/** Exact Origin allowlist. Empty means browser requests are rejected. */
	allowedOrigins?: string[];
	/** Maximum accepted request body size in bytes. */
	maxRequestBodyBytes?: number;
}

export const DATABASE_KINDS = ["postgres", "sqlite", "mongodb", "inmem"] as const;

export type DatabaseKind = (typeof DATABASE_KINDS)[number];

/** `[kind, ...params]`; every repository of that backend receives exactly these params. */
export type DatabaseConfiguration = [kind: DatabaseKind, ...params: string[]];

const DATABASE_PARAMETER_COUNTS: Record<DatabaseKind, readonly [min: number, max: number]> = {
	postgres: [0, 1],
	sqlite: [0, 1],
	mongodb: [2, 2],
	inmem: [0, 0],
};

export const DatabaseConfigurationSchema = z.tuple([
	z.enum(DATABASE_KINDS, { error: `kind must be one of ${DATABASE_KINDS.join(", ")}` }),
]).rest(z.string()).superRefine((value, ctx) => {
	const [min, max] = DATABASE_PARAMETER_COUNTS[value[0]] ?? [0, 0];
	const count = value.length - 1;
	if (count < min || count > max) {
		const expected = min === max ? `${min}` : `${min} or ${max}`;
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: `${value[0]} takes ${expected} parameter(s), got ${count}`,
		});
	}
});

const LEGACY_DATABASE_KEYS = ["repository", "configurationRepository", "eventStoreRepository"];

/**
 * Suggests the `database` entry replacing a legacy `repository` entry, when it can be derived.
 * Connection strings carry credentials and this text reaches logs and HTTP responses, so they
 * are never echoed.
 */
function suggestDatabase(repository: unknown): string | undefined {
	if (!Array.isArray(repository) || typeof repository[0] !== "string") return undefined;
	const [module, ...params] = repository as string[];
	const kind = module.split("/")[0];
	let database: string[];
	if (kind === "sqlite") {
		const folder = params[0]?.replace(/[\\/]+$/, "").replace(/(^|[\\/])repository$/, "");
		database = folder === undefined ? [kind] : [kind, folder || "."];
	} else if (kind === "inmem") {
		database = [kind];
	} else if (kind === "postgres") {
		database = [kind, "<connection string>"];
	} else if (kind === "mongodb") {
		database = [kind, "<url>", "<dbname>"];
	} else return undefined;
	return `[${database.map((item) => JSON.stringify(item)).join(", ")}]`;
}

/** Refuses the pre-`database` keys, which `z.object` would otherwise silently strip. */
const refuseLegacyDatabaseKeys = z.unknown().superRefine((value, ctx) => {
	if (typeof value !== "object" || value === null) return;
	const tenant = value as Record<string, unknown>;
	const found = LEGACY_DATABASE_KEYS.filter((key) => key in tenant);
	if (found.length === 0) return;
	const suggestion = suggestDatabase(tenant.repository);
	const replacement = suggestion
		? `database = ${suggestion}`
		: `database = ["<postgres|sqlite|mongodb|inmem>", ...]`;
	ctx.addIssue({
		code: z.ZodIssueCode.custom,
		message: `tenant "${tenant.name}" uses ${found.join(", ")}, which ${
			found.length === 1 ? "is" : "are"
		} no longer supported; use ${replacement} instead`,
	});
});

const TenantObjectSchema = z.object({
	name: TenantNameSchema,
	rootPasswd: RootPasswordSchema.optional(),
	key: OptionalNonEmptyStringSchema,
	jwks: OptionalNonEmptyStringSchema,
	externalTokens: ExternalTokensConfigurationSchema.optional(),
	mcpOAuth: McpOAuthConfigurationSchema.optional(),
	storage: ModuleConfigurationSchema,
	database: DatabaseConfigurationSchema,
	ai: AIConfigurationSchema.optional(),
	limits: TenantLimitsSchema,
}).superRefine((value, ctx) => {
	const aiEnabled = value.ai?.enabled === true;

	if (!aiEnabled && value.limits.tokens !== 0) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			path: ["limits", "tokens"],
			message: "tokens limit must be 0 when AI is disabled",
		});
	}

	if (
		aiEnabled &&
		value.limits.tokens !== "pay-as-you-go" &&
		value.limits.tokens <= 0
	) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			path: ["limits", "tokens"],
			message: "tokens limit must be greater than 0 when AI is enabled",
		});
	}
});

export const TenantConfigurationSchema = refuseLegacyDatabaseKeys.pipe(TenantObjectSchema);

export const TenantsConfigurationSchema = z.array(TenantConfigurationSchema).min(1).superRefine(
	(tenants, ctx) => {
		const names = new Set<string>();
		const mcpResources = new Map<string, string>();
		for (const [index, tenant] of tenants.entries()) {
			if (names.has(tenant.name)) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: [index, "name"],
					message: `duplicate tenant name: ${tenant.name}`,
				});
			}
			names.add(tenant.name);

			if (tenant.mcpOAuth?.resource) {
				const canonical = canonicalizeResourceUrl(tenant.mcpOAuth.resource);
				const owner = mcpResources.get(canonical);
				if (owner !== undefined) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: [index, "mcpOAuth", "resource"],
						message:
							`duplicate mcpOAuth.resource '${canonical}' (already used by tenant '${owner}')`,
					});
				} else {
					mcpResources.set(canonical, tenant.name);
				}
			}
		}
	},
);

export interface ServerConfiguration {
	port?: number;
	engine?: string;
	logLevel?: string;
	rootPasswd?: string;
	key?: string;
	jwks?: string;
	externalTokens?: ExternalTokensConfiguration;
	tenants: TenantConfiguration[];
	/** Exact Origin allowlist for the MCP endpoint. Defaults to no allowed origins. */
	mcpAllowedOrigins?: string[];
	/** Maximum accepted MCP request body size in bytes. Defaults to 1048576. */
	mcpMaxRequestBodyBytes?: number;
	/** Canonical http(s) origins allowed to receive credentialed CORS responses. Defaults to empty. */
	corsAllowedOrigins?: string[];
	/** Derived at load time; not read from config.toml. Null means no administrative tenant. */
	adminTenantName?: string | null;
}

export type ModuleConfiguration = [modulePath: string, ...params: string[]];

export interface AIConfiguration {
	enabled: boolean;
	/** Pi model selection, e.g. ["google/gemini-2.5-flash", "medium"] */
	defaultModel: ModelSelection;
	/** Module configuration for EmbeddingsProvider adapter */
	embeddingProvider?: ModuleConfiguration;
	/** Module configuration for OCRProvider adapter */
	ocrProvider?: ModuleConfiguration;
	/** Path to extra skills directory (in addition to builtin skills) */
	skillsPath?: string;
	/** Optional Pi models.json for custom providers and models. */
	modelsPath?: string;
	/** Directory for persisted Pi sessions; relative paths resolve against dataDir. */
	sessionsPath?: string;
}

export interface TenantConfiguration {
	name: string;
	rootPasswd?: string;
	key?: string;
	jwks?: string;
	externalTokens?: ExternalTokensConfiguration;
	mcpOAuth?: McpOAuthConfiguration;
	storage: ModuleConfiguration;
	database: DatabaseConfiguration;
	ai?: AIConfiguration;
	limits: TenantLimits;
}
