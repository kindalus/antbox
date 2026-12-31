import type { NodeService } from "application/nodes/node_service.ts";
import type { RAGService } from "application/ai/rag_service.ts";
import type { AuditLoggingService } from "application/audit/audit_logging_service.ts";
import type { ArticleService } from "application/articles/article_service.ts";
import type { GroupsService } from "application/security/groups_service.ts";
import type { UsersService } from "application/security/users_service.ts";
import type { ApiKeysService } from "application/security/api_keys_service.ts";
import type { AspectsService } from "application/aspects/aspects_service.ts";
import type { WorkflowsService } from "application/workflows/workflows_service.ts";
import type { WorkflowInstancesService } from "application/workflows/workflow_instances_service.ts";
import type { WorkflowInstancesEngine } from "application/workflows/workflow_instances_engine.ts";
import type { AgentsService } from "application/ai/agents_service.ts";
import type { IAgentsEngine } from "application/ai/agents_engine_interface.ts";
import type { FeaturesService } from "application/features/features_service.ts";
import type { FeaturesEngine } from "application/features/features_engine.ts";
import type { ConfigurationRepository } from "domain/configuration/configuration_repository.ts";
import type { NotificationsService } from "application/notifications/notifications_service.ts";
import type { UserPreferencesService } from "application/preferences/user_preferences_service.ts";
import type { ExternalLoginService } from "application/security/external_login_service.ts";
import type { McpOAuthService } from "application/security/mcp_oauth_service.ts";
import type { TenantLimits } from "domain/metrics/tenant_limits.ts";

export interface AntboxTenant {
	name: string;
	isAdminTenant?: boolean;
	rootPasswd: string;
	symmetricKey: string;
	limits: TenantLimits;
	corsAllowedOrigins?: readonly string[];

	// Configuration Repository
	configurationRepository: ConfigurationRepository;

	// Services
	nodeService: NodeService;
	aspectsService: AspectsService;
	featuresService: FeaturesService;
	apiKeysService: ApiKeysService;
	groupsService: GroupsService;
	usersService: UsersService;
	articleService: ArticleService;
	auditLoggingService: AuditLoggingService;
	workflowsService: WorkflowsService;
	workflowInstancesService: WorkflowInstancesService;
	agentsService: AgentsService;
	notificationsService: NotificationsService;
	userPreferencesService: UserPreferencesService;
	externalLoginService: ExternalLoginService;
	mcpOAuth?: McpOAuthService;
	ragService?: RAGService;
	metricsService: import("application/metrics/metrics_service.ts").MetricsService;

	// Engines (execution logic)
	featuresEngine: FeaturesEngine;
	agentsEngine: IAgentsEngine;
	workflowInstancesEngine: WorkflowInstancesEngine;
}
