import { Logger } from "shared/logger.ts";
import { canonicalizeResourceUrl } from "shared/resource_url.ts";
import { InMemoryEventBus } from "adapters/inmem/inmem_event_bus.ts";

import type { AntboxTenant } from "api/antbox_tenant.ts";
import { resolveTenantByName } from "api/get_tenant.ts";
import {
	CorsAllowedOriginsSchema,
	type ExternalTokensConfiguration,
	type ModuleConfiguration,
	RootPasswordSchema,
	type ServerConfiguration,
	type TenantConfiguration,
} from "api/http_server_configuration.ts";
import { NodeService } from "application/nodes/node_service.ts";
import type { StorageProvider } from "application/nodes/storage_provider.ts";
import type { NodeRepository } from "domain/nodes/node_repository.ts";
import type { EventStoreRepository } from "domain/audit/event_store_repository.ts";
import type { ConfigurationRepository } from "domain/configuration/configuration_repository.ts";
import { assertNoLegacySqliteLayout, databaseModules } from "./database_configuration.ts";
import { providerFrom } from "adapters/module_configuration_parser.ts";
import { FeaturesService } from "application/features/features_service.ts";
import { FeaturesEngine } from "application/features/features_engine.ts";
import { ArticleService } from "application/articles/article_service.ts";
import { AuditLoggingService } from "application/audit/audit_logging_service.ts";
import { GroupsService } from "application/security/groups_service.ts";
import { UsersService } from "application/security/users_service.ts";
import { ApiKeysService } from "application/security/api_keys_service.ts";
import { AspectsService } from "application/aspects/aspects_service.ts";
import { AspectHierarchy } from "application/aspects/aspect_hierarchy.ts";
import { PropertyExtractionService } from "application/aspects/property_extraction_service.ts";
import { NodeAspectRules } from "application/nodes/node_aspect_rules.ts";
import { createRootFolder } from "application/nodes/root_folder.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import type { NodeLike } from "domain/node_like.ts";
import type { NodeFilters } from "domain/nodes/node_filter.ts";
import { right } from "shared/either.ts";
import { WorkflowsService } from "application/workflows/workflows_service.ts";
import { WorkflowInstancesService } from "application/workflows/workflow_instances_service.ts";
import { WorkflowInstancesEngine } from "application/workflows/workflow_instances_engine.ts";
import { AgentsService } from "application/ai/agents_service.ts";
import { AgentsEngine } from "application/ai/agents_engine.ts";
import { createModelRuntime } from "application/ai/resolve_model.ts";
import { PiAgentSessionRunner } from "application/ai/pi_agent_session.ts";
import { SessionWorkspaceStore } from "application/ai/session_workspace.ts";
import { NotificationsService } from "application/notifications/notifications_service.ts";
import { UserPreferencesService } from "application/preferences/user_preferences_service.ts";
import { ExternalLoginService } from "application/security/external_login_service.ts";
import { McpOAuthService } from "application/security/mcp_oauth_service.ts";
import { RAGService } from "application/ai/rag_service.ts";
import { MetricsService } from "application/metrics/metrics_service.ts";
import { TenantLimitsGuard } from "application/metrics/tenant_limits_guard.ts";
import { loadSkills } from "application/ai/skills_loader.ts";
import type { EmbeddingsProvider } from "domain/ai/embeddings_provider.ts";
import type { OCRProvider } from "domain/ai/ocr_provider.ts";
import type { TenantLimits } from "domain/metrics/tenant_limits.ts";
import { CompositeOCRProvider } from "adapters/ocr/composite_ocr_provider.ts";
import { defaultMarkdownConverters } from "adapters/ocr/converters/index.ts";
import { DeterministicOCRProvider } from "adapters/ocr/deterministic_ocr_provider.ts";
import { NullOCRProvider } from "adapters/ocr/null_ocr_provider.ts";

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import { registerCacheInvalidationHandlers } from "integration/webdav/webdav_cache_invalidation_handler.ts";

const BUILTIN_SKILLS_DIR = fileURLToPath(
	new URL("../application/ai/builtin_skills", import.meta.url),
);

/**
 * Builds tenant services and engines from the server configuration.
 *
 * @remarks
 * External setup:
 * - Configure repository/storage/event store adapters in `ServerConfiguration`.
 * - Ensure JWKS and symmetric key paths or URLs are reachable.
 * - Grant permissions for file, env, and network access required by adapters.
 *
 * @example
 * const tenants = await setupTenants(config);
 */
export async function setupTenants(
	cfg: ServerConfiguration,
	load: typeof providerFrom = providerFrom,
): Promise<AntboxTenant[]> {
	const adminTenantName = cfg.adminTenantName === undefined
		? cfg.tenants.find((tenant) => tenant.name === "default")?.name ?? cfg.tenants[0]?.name
		: cfg.adminTenantName;
	const tenantDescriptors = cfg.tenants.map((tenant) => ({ name: tenant.name }));
	const resolveTenantName = (claim: string): string | undefined =>
		resolveTenantByName(claim, tenantDescriptors)?.name;
	const mcpResourceAudiences = cfg.tenants
		.map((tenant) => tenant.mcpOAuth?.resource)
		.filter((resource): resource is string => typeof resource === "string" && resource.length > 0)
		.map((resource) => canonicalizeResourceUrl(resource));

	const unverifiedIssuers: string[] = [];
	const unverifiedAudiences: string[] = [];
	for (const tenantCfg of cfg.tenants) {
		const effective = resolveExternalTokensConfig(cfg, tenantCfg);
		if (!effective.issuers || effective.issuers.length === 0) {
			unverifiedIssuers.push(tenantCfg.name);
		}
		if (!effective.audiences || effective.audiences.length === 0) {
			unverifiedAudiences.push(tenantCfg.name);
		}
	}
	if (unverifiedIssuers.length > 0 || unverifiedAudiences.length > 0) {
		const missing: string[] = [];
		if (unverifiedIssuers.length > 0) missing.push("issuer");
		if (unverifiedAudiences.length > 0) missing.push("audience");
		Logger.warn(
			`External tokens do not verify ${
				missing.join(" or ")
			}; configure [externalTokens] issuers and audiences to enforce validation`,
		);
	}

	const corsAllowedOriginsValidation = CorsAllowedOriginsSchema.safeParse(
		cfg.corsAllowedOrigins ?? [],
	);
	if (!corsAllowedOriginsValidation.success) {
		const details = corsAllowedOriginsValidation.error.issues
			.map((issue) => issue.message)
			.join("; ");
		throw new Error(`Invalid corsAllowedOrigins configuration: ${details}`);
	}
	const corsAllowedOrigins = corsAllowedOriginsValidation.data;

	const tenants: AntboxTenant[] = [];
	const providers = new Set<unknown>();
	const loadProvider = async <T>(configuration?: ModuleConfiguration): Promise<T | undefined> => {
		const provider = await load<T>(configuration);
		if (provider) providers.add(provider);
		return provider;
	};
	try {
		for (const tenantCfg of cfg.tenants) {
			tenants.push(
				await setupTenant(
					cfg,
					tenantCfg,
					adminTenantName,
					resolveTenantName,
					mcpResourceAudiences,
					corsAllowedOrigins,
					loadProvider,
				),
			);
		}
		return tenants;
	} catch (error) {
		for (const provider of [...providers].reverse()) {
			if (
				!provider || typeof provider !== "object" || !("close" in provider) ||
				typeof provider.close !== "function"
			) continue;
			try {
				await provider.close();
			} catch (closeError) {
				Logger.error("Error closing provider after failed tenant setup:", closeError);
			}
		}
		throw error;
	}
}

function resolveExternalTokensConfig(
	serverCfg: ServerConfiguration,
	tenantCfg: TenantConfiguration,
): ExternalTokensConfiguration {
	return {
		issuers: tenantCfg.externalTokens?.issuers ?? serverCfg.externalTokens?.issuers,
		audiences: tenantCfg.externalTokens?.audiences ?? serverCfg.externalTokens?.audiences,
		requireTenantClaim: tenantCfg.externalTokens?.requireTenantClaim ??
			serverCfg.externalTokens?.requireTenantClaim,
	};
}

async function setupTenant(
	serverCfg: ServerConfiguration,
	cfg: TenantConfiguration,
	adminTenantName: string | null | undefined,
	resolveTenantName: (claim: string) => string | undefined,
	mcpResourceAudiences: readonly string[],
	corsAllowedOrigins: readonly string[],
	loadProvider: typeof providerFrom,
): Promise<AntboxTenant> {
	validateTenantLimits(cfg);

	const password = RootPasswordSchema.safeParse(cfg.rootPasswd ?? serverCfg.rootPasswd);
	if (!password.success) {
		throw new Error(`Tenant ${cfg.name}: rootPasswd is required and must not be blank`);
	}
	const passwd = password.data;
	const symmetricKey = await loadSymmetricKey(cfg.key ?? serverCfg.key);

	const externalJwks = await loadJwks(cfg.jwks ?? serverCfg.jwks);
	assertNoLegacySqliteLayout(cfg.name, cfg.database);
	const modules = databaseModules(cfg.database);
	const nodeRepository = await loadProvider<NodeRepository>(modules.repository);
	const storage = await loadProvider<StorageProvider>(cfg.storage);
	const eventStoreRepository = await loadProvider<EventStoreRepository>(
		modules.eventStoreRepository,
	);
	const configRepo = await loadProvider<ConfigurationRepository>(
		modules.configurationRepository,
	);

	// Validate all required repositories are configured
	if (!nodeRepository) {
		throw new Error(
			`Tenant ${cfg.name}: repository is required but not configured`,
		);
	}

	if (!storage) {
		throw new Error(
			`Tenant ${cfg.name}: storage is required but not configured`,
		);
	}

	if (!eventStoreRepository) {
		throw new Error(
			`Tenant ${cfg.name}: eventStoreRepository is required but not configured`,
		);
	}

	if (!configRepo) {
		throw new Error(
			`Tenant ${cfg.name}: configurationRepository is required but not configured`,
		);
	}

	const eventBus = new InMemoryEventBus();
	storage.startListeners(eventBus.subscribe.bind(eventBus));

	// Load AI providers
	let embeddingsProvider: EmbeddingsProvider | undefined;
	let ocrProvider: OCRProvider | undefined;

	if (cfg.ai?.enabled) {
		if (!cfg.ai.defaultModel) {
			throw new Error(`Tenant ${cfg.name}: AI is enabled but defaultModel is not configured`);
		}

		// Load embeddings provider
		embeddingsProvider = cfg.ai.embeddingProvider
			? await loadProvider<EmbeddingsProvider>(cfg.ai.embeddingProvider)
			: undefined;

		// Load OCR provider (wrap multimodal OCR providers with deterministic converters first)
		const loadedOcrProvider = cfg.ai.ocrProvider
			? await loadProvider<OCRProvider>(cfg.ai.ocrProvider)
			: undefined;
		if (!loadedOcrProvider) {
			ocrProvider = new NullOCRProvider();
		} else if (
			loadedOcrProvider instanceof NullOCRProvider ||
			loadedOcrProvider instanceof DeterministicOCRProvider ||
			loadedOcrProvider instanceof CompositeOCRProvider
		) {
			ocrProvider = loadedOcrProvider;
		} else {
			ocrProvider = new CompositeOCRProvider(defaultMarkdownConverters(), loadedOcrProvider);
		}

		// Check if repository supports embeddings
		if (embeddingsProvider && !nodeRepository.supportsEmbeddings()) {
			Logger.warn(
				`Tenant ${cfg.name}: embeddingProvider is configured but repository does not support embeddings`,
			);
		}
	}

	// Create shared AspectHierarchy and NodeService
	const aspectHierarchy = new AspectHierarchy(configRepo);
	const tenantLimitsGuard = new TenantLimitsGuard(
		nodeRepository,
		eventStoreRepository,
		cfg.limits,
	);

	const nodeService = new NodeService({
		repository: nodeRepository,
		storage,
		bus: eventBus,
		configRepo,
		aspectHierarchy,
		embeddingsProvider,
		tenantLimitsGuard,
	});

	startSearchMigration(cfg.name, nodeService);

	// Create RAGService with event-driven indexing (requires embeddings support)
	let ragService: RAGService | undefined;
	if (embeddingsProvider && ocrProvider && nodeRepository.supportsEmbeddings()) {
		ragService = new RAGService(
			eventBus,
			nodeRepository,
			nodeService,
			embeddingsProvider,
			ocrProvider,
		);
	}

	// Register WebDAV cache invalidation handlers
	registerCacheInvalidationHandlers(eventBus);

	// Create configuration services
	const groupsService = new GroupsService(configRepo);
	const usersService = new UsersService(configRepo);
	const apiKeysService = new ApiKeysService(configRepo);
	const externalTokens = resolveExternalTokensConfig(serverCfg, cfg);
	const externalLoginService = new ExternalLoginService(usersService, externalJwks, {
		tenantName: cfg.name,
		resolveTenantName,
		issuers: externalTokens.issuers,
		audiences: externalTokens.audiences,
		requireTenantClaim: externalTokens.requireTenantClaim,
		forbiddenAudiences: mcpResourceAudiences,
	});
	const mcpOAuth = cfg.mcpOAuth
		? new McpOAuthService(
			usersService,
			cfg.mcpOAuth.jwks ? await loadJwks(cfg.mcpOAuth.jwks) : externalJwks,
			{
				tenantName: cfg.name,
				resource: cfg.mcpOAuth.resource,
				issuer: cfg.mcpOAuth.issuer,
				resolveTenantName,
			},
		)
		: undefined;
	const aspectsService = new AspectsService(configRepo, {
		hierarchy: aspectHierarchy,
		findNodesPage: async (filters: NodeFilters, pageSize: number, pageToken: number) => {
			const page = await nodeRepository.filter(filters, pageSize, pageToken);
			return right(page.nodes as NodeLike[]);
		},
		countNodes: (ctx, filters, hierarchy) => nodeService.count(ctx, filters, hierarchy),
		getNode: (uuid: string) =>
			uuid === Nodes.ROOT_FOLDER_UUID
				? Promise.resolve(right(createRootFolder()))
				: nodeRepository.getById(uuid),
	});
	const workflowsService = new WorkflowsService(configRepo);

	// Create FeaturesService (CRUD only)
	const featuresService = new FeaturesService({
		configRepo,
	});

	// Create AgentsService (CRUD only)
	const agentsService = new AgentsService({
		configRepo,
	});

	// Load skill metadata (tool-based loading at runtime)
	const skills = cfg.ai?.enabled ? await loadSkills(BUILTIN_SKILLS_DIR, cfg.ai.skillsPath) : [];

	// Create AgentsEngine (Pi-backed execution logic).
	const modelRuntime = await createModelRuntime(cfg.ai?.modelsPath);
	if (!modelRuntime.codingRuntime) throw new Error("Pi coding runtime is unavailable");
	const sessionWorkspace = cfg.ai?.enabled && cfg.ai.sessionsPath
		? new SessionWorkspaceStore(cfg.ai.sessionsPath)
		: undefined;
	await sessionWorkspace?.sweepExpired();
	const agentsEngine = new AgentsEngine({
		agentsService,
		featuresService,
		nodeService,
		aspectsService,
		defaultModel: cfg.ai?.defaultModel ?? ["google/gemini-2.5-flash"],
		modelRuntime,
		sessionRunner: new PiAgentSessionRunner(modelRuntime.codingRuntime),
		sessionWorkspace,
		skills,
		eventBus,
		tenantLimitsGuard,
	});

	// Create FeaturesEngine (execution logic)
	const nodeAspectRules = new NodeAspectRules(
		configRepo,
		(uuid: string) =>
			uuid === Nodes.ROOT_FOLDER_UUID
				? Promise.resolve(right(createRootFolder()))
				: nodeRepository.getById(uuid),
		aspectHierarchy,
	);
	const propertyExtractionService = new PropertyExtractionService({
		nodeService,
		agentsEngine,
		aspectHierarchy,
		nodeAspectRules,
		repository: nodeRepository,
		usersService,
	});
	propertyExtractionService.subscribeToEvents(eventBus);
	const featuresEngine = new FeaturesEngine({
		featuresService,
		nodeService,
		agentsEngine,
		aspectsService,
		propertyExtractionService,
		ocrProvider,
		eventBus,
	});
	agentsEngine.setFeatureAIToolExecutor(featuresEngine);

	// Create WorkflowInstancesService (CRUD only)
	const workflowInstancesService = new WorkflowInstancesService({
		configRepo,
		workflowsService,
	});

	// Create WorkflowInstancesEngine (execution logic)
	const workflowInstancesEngine = new WorkflowInstancesEngine({
		configRepo,
		nodeService,
		workflowsService,
		workflowInstancesService,
		featuresEngine,
	});

	const articleService = new ArticleService(nodeService);

	const notificationsService = new NotificationsService(configRepo);
	const userPreferencesService = new UserPreferencesService(configRepo);

	const auditLoggingService = new AuditLoggingService(
		eventStoreRepository,
		eventBus,
	);

	const metricsService = new MetricsService(
		nodeRepository,
		eventStoreRepository,
		cfg.limits,
	);

	return {
		name: cfg.name,
		isAdminTenant: cfg.name === adminTenantName,
		rootPasswd: passwd,
		symmetricKey,
		limits: cfg.limits,
		corsAllowedOrigins,

		// Configuration Repository
		configurationRepository: configRepo,

		// Services
		agentsService,
		apiKeysService,
		articleService,
		aspectsService,
		auditLoggingService,
		externalLoginService,
		...(mcpOAuth ? { mcpOAuth } : {}),
		featuresService,
		groupsService,
		metricsService,
		nodeService,
		notificationsService,
		ragService,
		userPreferencesService,
		usersService,
		workflowsService,
		workflowInstancesService,

		// Engines (execution logic)
		featuresEngine,
		agentsEngine,
		workflowInstancesEngine,
	};
}

/**
 * Makes nodes created before full-text search searchable, in the background and without AI.
 * Until it ends, nodes not yet migrated are missing from text searches.
 */
function startSearchMigration(tenant: string, nodeService: NodeService): void {
	const startedAt = Date.now();
	nodeService.migrateSearchContent()
		.then((migratedOrErr) => {
			if (migratedOrErr.isLeft()) {
				Logger.error(`Tenant ${tenant}: search migration failed:`, migratedOrErr.value);
			} else if (migratedOrErr.value > 0) {
				Logger.info(
					`Tenant ${tenant}: search migration stored ${migratedOrErr.value} nodes in ${
						Date.now() - startedAt
					} ms`,
				);
			}
		})
		.catch((error) => Logger.error(`Tenant ${tenant}: search migration failed:`, error));
}

function validateTenantLimits(cfg: TenantConfiguration): void {
	if (!cfg.limits) {
		throw new Error(`Tenant ${cfg.name}: limits are required but not configured`);
	}

	const aiEnabled = cfg.ai?.enabled === true;
	const tokenLimit = cfg.limits.tokens;

	if (typeof tokenLimit === "number" && (!Number.isInteger(tokenLimit) || tokenLimit < 0)) {
		throw new Error(`Tenant ${cfg.name}: tokens limit must be a non-negative integer`);
	}

	if (!aiEnabled && tokenLimit !== 0) {
		throw new Error(`Tenant ${cfg.name}: tokens limit must be 0 when AI is disabled`);
	}

	if (aiEnabled && tokenLimit !== "pay-as-you-go" && tokenLimit <= 0) {
		throw new Error(`Tenant ${cfg.name}: tokens limit must be greater than 0 when AI is enabled`);
	}

	assertStorageLimit(cfg.name, cfg.limits);
}

function assertStorageLimit(tenantName: string, limits: TenantLimits): void {
	if (typeof limits.storage === "number" && limits.storage < 0) {
		throw new Error(`Tenant ${tenantName}: storage limit must be greater than or equal to 0`);
	}
}

async function loadJwks(
	jwksPath?: string,
): Promise<import("application/security/external_login_service.ts").ExternalJwksSource> {
	if (!jwksPath) {
		throw new Error("JWKS path is not configured");
	}

	try {
		if (jwksPath.startsWith("http://") || jwksPath.startsWith("https://")) {
			return { type: "remote", url: jwksPath };
		}

		const resolvedPath = resolve(jwksPath);
		const content = await fs.readFile(resolvedPath, "utf8");
		return {
			type: "local",
			jwks: JSON.parse(content),
		};
	} catch (error) {
		Logger.error(
			`JWKS loading failed: ${error instanceof Error ? error.message : "Unknown error"}`,
		);
		throw error;
	}
}

async function loadSymmetricKey(keyPath?: string): Promise<string> {
	if (!keyPath) {
		throw new Error("Symmetric key path is not configured");
	}

	// If it looks like a key value (base64), return it directly
	if (keyPath.match(/^[A-Za-z0-9+/]+=*$/)) {
		return keyPath;
	}

	try {
		keyPath = resolve(keyPath);
		const content = await fs.readFile(keyPath, "utf8");
		return content.trim();
	} catch (error) {
		Logger.error(
			`Symmetric key loading failed: ${
				error instanceof Error ? error.message : "Unknown error"
			}`,
		);
		throw error;
	}
}
