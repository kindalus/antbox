import { ASPECT_FIELD_EXTRACTOR_AGENT_UUID } from "application/ai/builtin_agents/aspect_field_extractor_agent.ts";
import type { AgentAnswerExecutor } from "application/features/builtin_feature_executor.ts";
import type { NodeAspectRules } from "application/nodes/node_aspect_rules.ts";
import { embeddingMarkdownBody } from "application/nodes/node_markdown.ts";
import type { NodeService } from "application/nodes/node_service.ts";
import type { AuthenticationContext } from "application/security/authentication_context.ts";
import type { UsersService } from "application/security/users_service.ts";
import type {
	AspectHierarchySnapshot,
	EffectiveAspectProperty,
} from "domain/aspects/aspect_hierarchy.ts";
import { Aspects } from "domain/aspects/aspects.ts";
import type { AspectData, AspectProperty } from "domain/configuration/aspect_data.ts";
import { NodeFactory } from "domain/node_factory.ts";
import type { NodeLike } from "domain/node_like.ts";
import { EmbeddingCreatedEvent } from "domain/nodes/embedding_created_event.ts";
import type { NodeMetadata, PropertiesExtractionSummary } from "domain/nodes/node_metadata.ts";
import type { NodeRepository } from "domain/nodes/node_repository.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import {
	PropertyDoesNotMatchRegexError,
	PropertyInvalidRegexError,
	PropertyMaxItemsError,
	PropertyMinItemsError,
	PropertyNotInListError,
	PropertyTypeError,
} from "domain/nodes/property_errors.ts";
import { Groups } from "domain/users_groups/groups.ts";
import { Users } from "domain/users_groups/users.ts";
import { type AntboxError, BadRequestError, ForbiddenError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import type { EventBus } from "shared/event_bus.ts";
import { Logger } from "shared/logger.ts";
import type { AspectHierarchy } from "./aspect_hierarchy.ts";

export type NodeExtractionStatus =
	| "applied"
	| "no_match"
	| "no_candidates"
	| "no_content"
	| "failed";

export type NoMatchReason = "model_no_match" | "validation_failed";

export type FailedReason =
	| "invalid_response"
	| "limit_exceeded"
	| "model_error"
	| "update_failed";

export type ExtractionReason = NoMatchReason | FailedReason;

export type RejectedTargetReason = "filters" | "not_chosen" | "superseded" | "invalid";

export type DiscardedPropertyReason =
	| "type"
	| "validationList"
	| "validationRegex"
	| "minItems"
	| "maxItems"
	| "refinement"
	| "reference_not_found"
	| "reference_ambiguous"
	| "reference_invalid";

export interface DiscardedProperty {
	readonly key: string;
	readonly value: unknown;
	readonly reason: DiscardedPropertyReason;
	readonly detail?: string;
}

export interface RejectedTarget {
	readonly aspect: string;
	readonly reason: RejectedTargetReason;
	readonly detail?: string;
}

export interface NodeExtractionResult {
	readonly uuid: string;
	readonly title: string;
	readonly status: NodeExtractionStatus;
	readonly modelChoice?: string | null;
	readonly aspect?: string;
	readonly filled?: Record<string, unknown>;
	readonly discarded?: DiscardedProperty[];
	readonly rejectedTargets?: RejectedTarget[];
	readonly truncated?: boolean;
	readonly parent?: string;
	readonly reason?: ExtractionReason;
	readonly error?: string;
}

export interface ExtractionReport {
	readonly results: NodeExtractionResult[];
}

export interface ExtractOptions {
	readonly unknownTargets: "error" | "skip";
}

export interface PropertyExtractionServiceDeps {
	readonly nodeService: NodeService;
	readonly agentsEngine?: AgentAnswerExecutor;
	readonly aspectHierarchy: AspectHierarchy;
	readonly nodeAspectRules: NodeAspectRules;
	/** Used to persist `propertiesExtraction` silently without touching modifiedTime or events. */
	readonly repository?: NodeRepository;
	/** Used to resolve user groups when running automatic extraction from EmbeddingCreatedEvent. */
	readonly usersService?: UsersService;
}

const MAX_BATCH_NODES = 10;
const MAX_TARGETS = 10;
const BATCH_CONCURRENCY = 2;
const MAX_CONTENT_CODE_POINTS = 60_000;
const SIMPLE_NUMBER_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const SPACE_DATETIME_PATTERN =
	/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)$/i;

interface ValidatedCandidate {
	readonly aspect: string;
	readonly aspects: string[];
	readonly filled: Record<string, unknown>;
}

/**
 * Classifies nodes against an ordered list of candidate aspects and fills missing properties from
 * their indexed content using a single AI extraction call per node.
 */
export class PropertyExtractionService {
	readonly #nodeService: NodeService;
	readonly #agentsEngine?: AgentAnswerExecutor;
	readonly #aspectHierarchy: AspectHierarchy;
	readonly #nodeAspectRules: NodeAspectRules;
	readonly #repository?: NodeRepository;
	readonly #usersService?: UsersService;

	constructor(deps: PropertyExtractionServiceDeps) {
		this.#nodeService = deps.nodeService;
		this.#agentsEngine = deps.agentsEngine;
		this.#aspectHierarchy = deps.aspectHierarchy;
		this.#nodeAspectRules = deps.nodeAspectRules;
		this.#repository = deps.repository;
		this.#usersService = deps.usersService;
	}

	/**
	 * Subscribes to `EmbeddingCreatedEvent` so newly indexed nodes in folders with
	 * `extractProperties` are classified automatically. Never reacts to `EmbeddingUpdatedEvent`
	 * (avoiding reindex loops) and never throws to the event bus.
	 */
	subscribeToEvents(eventBus: EventBus): void {
		eventBus.subscribe(EmbeddingCreatedEvent.EVENT_ID, {
			handle: (evt: EmbeddingCreatedEvent) => this.#handleEmbeddingCreated(evt),
		});
	}

	async #handleEmbeddingCreated(evt: EmbeddingCreatedEvent): Promise<void> {
		try {
			const userEmail = evt.userEmail?.trim();
			if (!userEmail || userEmail === Users.ANONYMOUS_USER_EMAIL) {
				Logger.info(
					`PropertyExtraction: skipping anonymous upload for node ${evt.payload.uuid}`,
				);
				return;
			}

			const rootCtx: AuthenticationContext = {
				tenant: evt.tenant,
				mode: "Action",
				principal: { email: Users.ROOT_USER_EMAIL, groups: [Groups.ADMINS_GROUP_UUID] },
			};

			const nodeOrErr = await this.#nodeService.get(rootCtx, evt.payload.uuid);
			if (nodeOrErr.isLeft()) {
				return;
			}
			const node = nodeOrErr.value;

			if (Nodes.isFolder(node) || Nodes.isSmartFolder(node)) {
				return;
			}
			if (!node.parent || node.parent === Nodes.ROOT_FOLDER_UUID) {
				return;
			}

			const parentOrErr = await this.#nodeService.get(rootCtx, node.parent);
			if (parentOrErr.isLeft() || !Nodes.isFolder(parentOrErr.value)) {
				return;
			}

			const targets = parentOrErr.value.extractProperties;
			if (!targets || targets.length === 0) {
				return;
			}

			const groups = await this.#resolveUserGroups(rootCtx, userEmail);
			if (groups.includes(Groups.ANONYMOUS_GROUP_UUID)) {
				Logger.info(
					`PropertyExtraction: skipping anonymous upload for node ${evt.payload.uuid}`,
				);
				return;
			}

			const userCtx: AuthenticationContext = {
				tenant: evt.tenant,
				mode: "Action",
				principal: { email: userEmail, groups },
			};

			const resultOrErr = await this.extract(userCtx, node.uuid, [...targets], {
				unknownTargets: "skip",
			});
			if (resultOrErr.isLeft()) {
				Logger.warn(
					`PropertyExtraction: automatic extraction failed for node ${node.uuid}: ${resultOrErr.value.message}`,
				);
			}
		} catch (error) {
			Logger.error(
				`PropertyExtraction: unexpected error handling EmbeddingCreatedEvent for node ${evt.payload.uuid}:`,
				error,
			);
		}
	}

	async #resolveUserGroups(
		rootCtx: AuthenticationContext,
		userEmail: string,
	): Promise<string[]> {
		if (userEmail === Users.ROOT_USER_EMAIL) {
			return [Groups.ADMINS_GROUP_UUID];
		}
		if (!this.#usersService) {
			return [];
		}
		const userOrErr = await this.#usersService.getUser(rootCtx, userEmail);
		if (userOrErr.isLeft()) {
			return [];
		}
		const user = userOrErr.value;
		const groups = [user.group, ...(user.groups ?? [])].filter(
			(g): g is string => typeof g === "string" && g.length > 0,
		);
		return [...new Set(groups)];
	}

	/**
	 * Validates a manual `extract_properties` request (before any model call) and extracts up to
	 * 10 nodes with concurrency 2.
	 */
	async extractBatch(
		ctx: AuthenticationContext,
		nodeUuids: readonly string[],
		targets: readonly string[],
	): Promise<Either<AntboxError, ExtractionReport>> {
		if (
			ctx.principal.email === Users.ANONYMOUS_USER_EMAIL ||
			ctx.principal.groups.includes(Groups.ANONYMOUS_GROUP_UUID)
		) {
			return left(new ForbiddenError("Anonymous users cannot run extract_properties"));
		}

		if (!this.#agentsEngine) {
			return left(new BadRequestError("Agents engine not available"));
		}

		if (!Array.isArray(nodeUuids) || nodeUuids.length === 0) {
			return left(new BadRequestError("Parameter 'uuids' must be a non-empty array"));
		}
		if (nodeUuids.length > MAX_BATCH_NODES) {
			return left(
				new BadRequestError(`Parameter 'uuids' cannot exceed ${MAX_BATCH_NODES} items`),
			);
		}

		if (!Array.isArray(targets) || targets.length === 0) {
			return left(new BadRequestError("Parameter 'targets' must be a non-empty array"));
		}
		if (targets.length > MAX_TARGETS) {
			return left(
				new BadRequestError(`Parameter 'targets' cannot exceed ${MAX_TARGETS} items`),
			);
		}

		const uniqueTargets = dedupePreserveOrder(targets);
		if (uniqueTargets.length === 0) {
			return left(new BadRequestError("Parameter 'targets' must be a non-empty array"));
		}

		const hierarchyOrErr = await this.#aspectHierarchy.get();
		if (hierarchyOrErr.isLeft()) {
			return left(hierarchyOrErr.value);
		}
		const unknown = uniqueTargets.filter((t) => !hierarchyOrErr.value.has(t));
		if (unknown.length > 0) {
			return left(new BadRequestError(`Unknown aspect(s): ${unknown.join(", ")}`));
		}

		const results = await mapWithConcurrency(
			nodeUuids,
			BATCH_CONCURRENCY,
			async (uuid): Promise<NodeExtractionResult> => {
				const resOrErr = await this.extract(ctx, uuid, uniqueTargets, {
					unknownTargets: "error",
				});
				if (resOrErr.isLeft()) {
					const failed: NodeExtractionResult = {
						uuid,
						title: "",
						status: "failed",
						reason: "update_failed",
						error: resOrErr.value.message,
					};
					logNodeResult(failed);
					return failed;
				}
				return resOrErr.value;
			},
		);

		return right({ results });
	}

	async extract(
		ctx: AuthenticationContext,
		nodeUuid: string,
		targets: string[],
		options: ExtractOptions = { unknownTargets: "error" },
	): Promise<Either<AntboxError, NodeExtractionResult>> {
		const uniqueTargets = dedupePreserveOrder(targets);
		if (uniqueTargets.length === 0) {
			return left(new BadRequestError("Parameter 'targets' must be a non-empty array"));
		}

		const hierarchyOrErr = await this.#aspectHierarchy.get();
		if (hierarchyOrErr.isLeft()) {
			return left(hierarchyOrErr.value);
		}
		const hierarchy = hierarchyOrErr.value;

		const unknownTargets = uniqueTargets.filter((t) => !hierarchy.has(t));
		if (unknownTargets.length > 0) {
			if (options.unknownTargets === "error") {
				return left(new BadRequestError(`Unknown aspect(s): ${unknownTargets.join(", ")}`));
			}
			Logger.warn(
				`PropertyExtraction: skipping unknown target aspect(s) for node ${nodeUuid}: ${
					unknownTargets.join(", ")
				}`,
			);
		}

		const validTargets = uniqueTargets.filter((t) => hierarchy.has(t));

		// Step 0.1 — Read node with user context
		const nodeOrErr = await this.#nodeService.get(ctx, nodeUuid);
		if (nodeOrErr.isLeft()) {
			const res: NodeExtractionResult = {
				uuid: nodeUuid,
				title: "",
				status: "failed",
				reason: "update_failed",
				error: nodeOrErr.value.message,
			};
			logNodeResult(res);
			return right(res);
		}
		const node = nodeOrErr.value;

		if (validTargets.length === 0) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "no_candidates",
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		if (Nodes.isSmartFolder(node)) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "no_candidates",
				rejectedTargets: validTargets.map((aspect) => ({
					aspect,
					reason: "filters",
					detail: "node cannot carry aspects",
				})),
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		// Step 0.2 — Read indexed content
		const contentsOrErr = await this.#nodeService.getContents(ctx, [node.uuid]);
		if (contentsOrErr.isLeft()) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "failed",
				reason: "update_failed",
				error: contentsOrErr.value.message,
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		const rawContent = contentsOrErr.value[node.uuid];
		if (!rawContent || embeddingMarkdownBody(rawContent).length === 0) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "no_content",
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		// Step 0.3 — Filter candidates by effective aspect filters (own + ancestors)
		const nodeCloneOrErr = NodeFactory.from<NodeLike>(structuredClone(node));
		if (nodeCloneOrErr.isLeft()) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "failed",
				reason: "update_failed",
				error: nodeCloneOrErr.value.message,
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}
		const nodeLike = nodeCloneOrErr.value;

		const rejectedTargets: RejectedTarget[] = [];
		const eligibleCandidates: string[] = [];

		for (const aspectUuid of validTargets) {
			const filtersPass = await this.#aspectFiltersSatisfied(aspectUuid, nodeLike, hierarchy);
			if (!filtersPass) {
				rejectedTargets.push({ aspect: aspectUuid, reason: "filters" });
			} else {
				eligibleCandidates.push(aspectUuid);
			}
		}

		// Step 0.4 — No remaining candidates
		if (eligibleCandidates.length === 0) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "no_candidates",
				...(rejectedTargets.length ? { rejectedTargets } : {}),
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		// Step 1 — Always call the model once so it chooses the aspect and extracts its properties
		if (!this.#agentsEngine) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "failed",
				reason: "model_error",
				error: "Agents engine not available",
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		const existingProperties = (node.properties ?? {}) as Record<string, unknown>;
		const allRequestedByKey = collectRequestedProperties(
			eligibleCandidates,
			existingProperties,
			hierarchy,
		);

		const contentPoints = Array.from(rawContent);
		let truncated = false;
		let contentForPrompt = rawContent;
		if (contentPoints.length > MAX_CONTENT_CODE_POINTS) {
			truncated = true;
			contentForPrompt = contentPoints.slice(0, MAX_CONTENT_CODE_POINTS).join("");
			Logger.warn(
				`PropertyExtraction: truncated content of node ${node.uuid} from ${contentPoints.length} to ${MAX_CONTENT_CODE_POINTS} characters`,
			);
		}

		const prompt = buildExtractionPrompt(
			contentForPrompt,
			eligibleCandidates,
			allRequestedByKey,
			hierarchy,
		);

		const answerOrErr = await this.#agentsEngine.runInternalAnswer(
			ctx,
			ASPECT_FIELD_EXTRACTOR_AGENT_UUID,
			prompt,
		);
		if (answerOrErr.isLeft()) {
			const err = answerOrErr.value;
			const reason: FailedReason = isLimitExceededError(err) ? "limit_exceeded" : "model_error";
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "failed",
				reason,
				error: err.message,
				truncated,
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		const responseText = answerOrErr.value.parts.map((part) => part.text ?? "").join("");
		const parsedResponse = parseModelExtractionResponse(responseText);
		if (!parsedResponse) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "failed",
				reason: "invalid_response",
				truncated,
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		// Step 1b — Filter candidates by the model's aspect choice
		const modelChoice = parsedResponse.aspect;
		if (modelChoice === null) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "no_match",
				modelChoice: null,
				reason: "model_no_match",
				...(rejectedTargets.length ? { rejectedTargets } : {}),
				truncated,
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		if (!eligibleCandidates.includes(modelChoice)) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "failed",
				reason: "invalid_response",
				error: `Model selected aspect '${modelChoice}' which is not in the candidate list`,
				truncated,
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		// Keep only the chosen aspect and its ancestors that were in eligibleCandidates (in order)
		const chosenAncestors = new Set(hierarchy.ancestorsOf(modelChoice));
		const candidates: string[] = [];
		for (const candidateAspect of eligibleCandidates) {
			if (candidateAspect === modelChoice || chosenAncestors.has(candidateAspect)) {
				candidates.push(candidateAspect);
			} else {
				rejectedTargets.push({ aspect: candidateAspect, reason: "not_chosen" });
			}
		}

		// Only keys effective on the chosen aspect (and requested) count
		const chosenEffectiveKeys = new Set(
			hierarchy.effectivePropertiesOf(modelChoice).map((entry) => entry.key),
		);
		const requestedForRemaining = collectRequestedProperties(
			candidates,
			existingProperties,
			hierarchy,
		);

		// Step 2 — Validate & coerce each returned property belonging to the chosen aspect
		const acceptedValues: Record<string, unknown> = {};
		const discarded: DiscardedProperty[] = [];

		for (const [key, rawValue] of Object.entries(parsedResponse.properties)) {
			if (!chosenEffectiveKeys.has(key)) continue;
			const entries = requestedForRemaining.get(key);
			if (!entries || entries.length === 0) continue;

			const baseProperty = entries[0].property;
			if (Aspects.isEmptyValue(baseProperty, rawValue)) continue;

			const validated = await this.#coerceAndValidateProperty(
				ctx,
				entries,
				rawValue,
				hierarchy,
			);
			if (validated.ok) {
				acceptedValues[key] = validated.value;
			} else {
				discarded.push({
					key,
					value: rawValue,
					reason: validated.reason,
					...(validated.detail ? { detail: validated.detail } : {}),
				});
			}
		}

		// Step 3 — Validate each remaining candidate (chosen + its ancestors) in preference order
		const existingAspects = node.aspects ?? [];
		const validCandidates: ValidatedCandidate[] = [];

		for (const candidateAspect of candidates) {
			const candidateAspects = mergeCandidateAspect(
				existingAspects,
				candidateAspect,
				hierarchy,
			);
			const candidateProps: Record<string, unknown> = structuredClone(existingProperties);
			const filledForCandidate: Record<string, unknown> = {};

			for (const entry of hierarchy.effectivePropertiesOf(candidateAspect)) {
				if (entry.property.readonly) continue;
				if (!Aspects.isEmptyValue(entry.property, candidateProps[entry.key])) continue;
				if (Object.hasOwn(acceptedValues, entry.key)) {
					candidateProps[entry.key] = acceptedValues[entry.key];
					filledForCandidate[entry.key] = acceptedValues[entry.key];
				}
			}

			const cloneOrErr = NodeFactory.from<NodeLike>({
				...structuredClone(node),
				aspects: candidateAspects,
				properties: candidateProps,
			});
			if (cloneOrErr.isLeft()) {
				rejectedTargets.push({
					aspect: candidateAspect,
					reason: "invalid",
					detail: cloneOrErr.value.message,
				});
				continue;
			}

			const validationOrErr = await this.#nodeAspectRules.validateWithHierarchy(
				cloneOrErr.value,
				hierarchy,
			);
			if (validationOrErr.isLeft()) {
				const detail = validationOrErr.value.errors[0]?.message ??
					validationOrErr.value.message;
				rejectedTargets.push({ aspect: candidateAspect, reason: "invalid", detail });
				continue;
			}

			validCandidates.push({
				aspect: candidateAspect,
				aspects: candidateAspects,
				filled: filledForCandidate,
			});
		}

		// Step 4 — Keep only the most specific valid candidates
		const specificCandidates: ValidatedCandidate[] = [];
		for (const candidate of validCandidates) {
			const descendants = new Set(hierarchy.descendantsOf(candidate.aspect));
			const superseder = validCandidates.find(
				(other) => other.aspect !== candidate.aspect && descendants.has(other.aspect),
			);
			if (superseder) {
				rejectedTargets.push({
					aspect: candidate.aspect,
					reason: "superseded",
					detail: superseder.aspect,
				});
			} else {
				specificCandidates.push(candidate);
			}
		}

		// Step 5 — Choose first surviving candidate and save via NodeService.update
		if (specificCandidates.length === 0) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "no_match",
				modelChoice,
				reason: "validation_failed",
				...(discarded.length ? { discarded } : {}),
				...(rejectedTargets.length ? { rejectedTargets } : {}),
				truncated,
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		const chosen = specificCandidates[0];
		const appliedSummary: PropertiesExtractionSummary = {
			status: "applied",
			aspect: chosen.aspect,
			time: new Date().toISOString(),
		};
		const updateOrErr = await this.#nodeService.update(
			ctx,
			node.uuid,
			{
				aspects: chosen.aspects,
				properties: chosen.filled,
				propertiesExtraction: appliedSummary,
			},
			{ allowSystemPropertiesExtraction: true },
		);
		if (updateOrErr.isLeft()) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "failed",
				modelChoice,
				aspect: chosen.aspect,
				reason: "update_failed",
				error: updateOrErr.value.message,
				...(discarded.length ? { discarded } : {}),
				...(rejectedTargets.length ? { rejectedTargets } : {}),
				truncated,
			};
			await this.#saveSummarySilently(node.uuid, res);
			logNodeResult(res);
			return right(res);
		}

		// Re-read node so title and parent reflect auto-filing when applicable
		const updatedOrErr = await this.#nodeService.get(ctx, node.uuid);
		const finalTitle = updatedOrErr.isRight() ? updatedOrErr.value.title : node.title;
		const finalParent = updatedOrErr.isRight() ? updatedOrErr.value.parent : node.parent;

		const res: NodeExtractionResult = {
			uuid: node.uuid,
			title: finalTitle,
			status: "applied",
			modelChoice,
			aspect: chosen.aspect,
			filled: chosen.filled,
			...(discarded.length ? { discarded } : {}),
			...(rejectedTargets.length ? { rejectedTargets } : {}),
			truncated,
			parent: finalParent,
		};
		logNodeResult(res);
		return right(res);
	}

	async #aspectFiltersSatisfied(
		aspectUuid: string,
		nodeLike: NodeLike,
		hierarchy: AspectHierarchySnapshot,
	): Promise<boolean> {
		for (const { filters } of hierarchy.effectiveFiltersOf(aspectUuid)) {
			if (!filters.length) continue;
			const check = await this.#nodeService.filtersSatisfiedBy(filters, nodeLike);
			if (check.isLeft()) return false;
		}
		return true;
	}

	async #coerceAndValidateProperty(
		ctx: AuthenticationContext,
		entries: readonly EffectiveAspectProperty[],
		rawValue: unknown,
		hierarchy: AspectHierarchySnapshot,
	): Promise<
		{ ok: true; value: unknown } | { ok: false; reason: DiscardedPropertyReason; detail?: string }
	> {
		const baseProperty = entries[0].property;
		const coerced = await this.#coerceValue(ctx, baseProperty, rawValue, hierarchy);
		if (!coerced.ok) {
			return coerced;
		}

		// Accept if valid against at least one remaining candidate's effective property; Step 3
		// enforces each candidate's specific refinements individually.
		let firstFailure: { reason: DiscardedPropertyReason; detail?: string } | undefined;
		for (const entry of entries) {
			const result = Aspects.validateValue(
				entry.property,
				coerced.value,
				entry.extraValidationRegexes,
			);
			if (result.isRight()) {
				return { ok: true, value: coerced.value };
			}
			if (!firstFailure) {
				firstFailure = classifyValidationError(result.value.errors[0], entry.refined);
			}
		}

		return { ok: false, ...(firstFailure ?? { reason: "type" as const }) };
	}

	async #coerceValue(
		ctx: AuthenticationContext,
		property: AspectProperty,
		rawValue: unknown,
		hierarchy: AspectHierarchySnapshot,
	): Promise<
		{ ok: true; value: unknown } | { ok: false; reason: DiscardedPropertyReason; detail?: string }
	> {
		switch (property.type) {
			case "number": {
				const num = coerceNumber(rawValue);
				return num === undefined ? { ok: false, reason: "type" } : { ok: true, value: num };
			}
			case "boolean": {
				const b = coerceBoolean(rawValue);
				return b === undefined ? { ok: false, reason: "type" } : { ok: true, value: b };
			}
			case "date": {
				const d = coerceDate(rawValue);
				return d === undefined ? { ok: false, reason: "type" } : { ok: true, value: d };
			}
			case "uuid": {
				return this.#resolveReference(ctx, property, rawValue, hierarchy);
			}
			case "array": {
				const items = Array.isArray(rawValue) ? rawValue : [rawValue];
				if (items.length === 0) return { ok: false, reason: "type" };

				const converted: unknown[] = [];
				for (const item of items) {
					if (property.arrayType === "number") {
						const num = coerceNumber(item);
						if (num === undefined) return { ok: false, reason: "type" };
						converted.push(num);
					} else if (property.arrayType === "uuid") {
						const resolved = await this.#resolveReference(ctx, property, item, hierarchy);
						if (!resolved.ok) return resolved;
						converted.push(resolved.value);
					} else if (property.arrayType === "string") {
						if (typeof item !== "string") return { ok: false, reason: "type" };
						converted.push(item);
					} else {
						converted.push(item);
					}
				}
				return { ok: true, value: converted };
			}
			case "string":
			case "object":
				return { ok: true, value: rawValue };
		}
	}

	async #resolveReference(
		ctx: AuthenticationContext,
		property: AspectProperty,
		rawValue: unknown,
		hierarchy: AspectHierarchySnapshot,
	): Promise<
		{ ok: true; value: string } | { ok: false; reason: DiscardedPropertyReason; detail?: string }
	> {
		if (typeof rawValue !== "string") {
			return { ok: false, reason: "type" };
		}
		const trimmed = rawValue.trim();
		if (trimmed.length === 0) {
			return { ok: false, reason: "reference_not_found" };
		}

		const targets = property.target === undefined
			? []
			: Array.isArray(property.target)
			? property.target
			: [property.target];

		if (targets.length === 0) {
			// Without target: only accept an existing readable uuid or fid
			const direct = await this.#lookupReadableByUuidOrFid(ctx, trimmed);
			if (direct) return { ok: true, value: direct.uuid };
			return { ok: false, reason: "reference_not_found" };
		}

		const allowedTargetAspects = new Set(
			targets.flatMap((t) => hierarchy.selfAndDescendantsOf(t)),
		);
		const matchesTarget = (candidate: NodeMetadata): boolean =>
			(candidate.aspects ?? []).some((a) => allowedTargetAspects.has(a));

		// Accept an existing readable uuid or fid that satisfies target
		const direct = await this.#lookupReadableByUuidOrFid(ctx, trimmed);
		if (direct) {
			if (matchesTarget(direct)) {
				return { ok: true, value: direct.uuid };
			}
			// Fall through to title lookup only if no target node has this title; remember mismatch
		}

		const allowedList = [...allowedTargetAspects];

		// 1. Exact title match among readable nodes with target aspect (or descendant)
		const exactRes = await this.#nodeService.find(
			ctx,
			[
				["aspects", "contains-any", allowedList],
				["title", "==", trimmed],
			],
			20,
			1,
		);
		if (exactRes.isRight()) {
			const exactMatches = exactRes.value.nodes.filter((n) => n.title === trimmed);
			if (exactMatches.length === 1) {
				return { ok: true, value: exactMatches[0].uuid };
			}
			if (exactMatches.length > 1) {
				return { ok: false, reason: "reference_ambiguous" };
			}
		}

		// 2. Normalized title match (NFD without diacritics, lowercase, collapsed spaces)
		const normalizedTarget = normalizeLookupTitle(trimmed);
		if (normalizedTarget.length === 0) {
			return { ok: false, reason: direct ? "reference_invalid" : "reference_not_found" };
		}

		let pool: NodeMetadata[] = [];
		const prefiltered = await this.#nodeService.find(
			ctx,
			[
				["aspects", "contains-any", allowedList],
				["title", "match", normalizedTarget],
			],
			50,
			1,
		);
		if (prefiltered.isRight()) {
			pool = prefiltered.value.nodes;
		}

		let normMatches = pool.filter((n) => normalizeLookupTitle(n.title) === normalizedTarget);

		// Fallback scan (bounded) in case DB `match` did not fold diacritics or punctuation
		if (normMatches.length === 0 && pool.length === 0) {
			const fallback = await this.#nodeService.find(
				ctx,
				[["aspects", "contains-any", allowedList]],
				200,
				1,
			);
			if (fallback.isRight()) {
				normMatches = fallback.value.nodes.filter(
					(n) => normalizeLookupTitle(n.title) === normalizedTarget,
				);
			}
		}

		if (normMatches.length === 1) {
			return { ok: true, value: normMatches[0].uuid };
		}
		if (normMatches.length > 1) {
			return { ok: false, reason: "reference_ambiguous" };
		}

		return { ok: false, reason: direct ? "reference_invalid" : "reference_not_found" };
	}

	async #saveSummarySilently(
		uuid: string,
		result: NodeExtractionResult,
	): Promise<void> {
		if (!this.#repository) return;
		const summary: PropertiesExtractionSummary = {
			status: result.status,
			...(result.reason !== undefined ? { reason: result.reason } : {}),
			aspect: result.status === "applied" ? (result.aspect ?? null) : null,
			time: new Date().toISOString(),
		};
		try {
			const storedOrErr = await this.#repository.getById(uuid);
			if (storedOrErr.isLeft()) {
				Logger.warn(
					`PropertyExtraction: cannot save summary for node ${uuid}: ${storedOrErr.value.message}`,
				);
				return;
			}
			const stored = storedOrErr.value;
			stored.setPropertiesExtractionSilent(summary);
			const saveOrErr = await this.#repository.update(stored);
			if (saveOrErr.isLeft()) {
				Logger.warn(
					`PropertyExtraction: failed to save summary for node ${uuid}: ${saveOrErr.value.message}`,
				);
			}
		} catch (error) {
			Logger.warn(`PropertyExtraction: error saving summary for node ${uuid}:`, error);
		}
	}

	async #lookupReadableByUuidOrFid(
		ctx: AuthenticationContext,
		identifier: string,
	): Promise<NodeMetadata | undefined> {
		const byUuid = await this.#nodeService.get(ctx, identifier);
		if (byUuid.isRight()) return byUuid.value;

		if (!Nodes.isFid(identifier) && !/\s/.test(identifier)) {
			const byFid = await this.#nodeService.get(ctx, Nodes.fidToUuid(identifier));
			if (byFid.isRight()) return byFid.value;
		}
		return undefined;
	}
}

interface ParsedModelExtractionResponse {
	readonly aspect: string | null;
	readonly properties: Record<string, unknown>;
}

/**
 * Parses the model's extraction reply of shape `{ "aspect": string | null, "properties": { ... } }`.
 */
export function parseModelExtractionResponse(
	text: string,
): ParsedModelExtractionResponse | undefined {
	const obj = parseFirstJsonObject(text);
	if (!obj) return undefined;

	if (!Object.hasOwn(obj, "aspect")) return undefined;
	const rawAspect = obj.aspect;
	if (rawAspect !== null && (typeof rawAspect !== "string" || rawAspect.trim().length === 0)) {
		return undefined;
	}

	const rawProps = obj.properties;
	if (rawProps !== undefined && rawProps !== null) {
		if (typeof rawProps !== "object" || Array.isArray(rawProps)) {
			return undefined;
		}
		return {
			aspect: rawAspect === null ? null : rawAspect.trim(),
			properties: rawProps as Record<string, unknown>,
		};
	}

	return {
		aspect: rawAspect === null ? null : rawAspect.trim(),
		properties: {},
	};
}

function isLimitExceededError(error: AntboxError): boolean {
	return error instanceof ForbiddenError && /limit exceeded/i.test(error.message);
}

function collectRequestedProperties(
	candidates: readonly string[],
	existingProperties: Readonly<Record<string, unknown>>,
	hierarchy: AspectHierarchySnapshot,
): Map<string, EffectiveAspectProperty[]> {
	const byKey = new Map<string, EffectiveAspectProperty[]>();

	for (const aspectUuid of candidates) {
		for (const entry of hierarchy.effectivePropertiesOf(aspectUuid)) {
			if (entry.property.readonly) continue;
			if (!Aspects.isEmptyValue(entry.property, existingProperties[entry.key])) continue;
			const list = byKey.get(entry.key) ?? [];
			list.push(entry);
			byKey.set(entry.key, list);
		}
	}

	return byKey;
}

function mergeCandidateAspect(
	existingAspects: readonly string[],
	targetAspect: string,
	hierarchy: AspectHierarchySnapshot,
): string[] {
	const ancestorsOfTarget = new Set(hierarchy.ancestorsOf(targetAspect));
	const descendantsOfTarget = new Set(hierarchy.descendantsOf(targetAspect));

	const merged: string[] = [];
	let handled = false;

	for (const existing of existingAspects) {
		if (ancestorsOfTarget.has(existing)) {
			if (!handled) {
				merged.push(targetAspect);
				handled = true;
			}
			continue;
		}
		if (existing === targetAspect || descendantsOfTarget.has(existing)) {
			merged.push(existing);
			handled = true;
			continue;
		}
		merged.push(existing);
	}

	if (!handled) {
		merged.push(targetAspect);
	}

	return dedupePreserveOrder(merged);
}

function buildExtractionPrompt(
	content: string,
	candidates: readonly string[],
	requestedByKey: ReadonlyMap<string, EffectiveAspectProperty[]>,
	hierarchy: AspectHierarchySnapshot,
): string {
	const lines: string[] = [];
	lines.push("## Document");
	lines.push(content);
	lines.push("");
	lines.push("## Candidate aspects");

	for (const aspectUuid of candidates) {
		const aspect = hierarchy.get(aspectUuid);
		if (!aspect) continue;
		lines.push(formatAspectHeader(aspect));
		if (aspect.description) {
			lines.push(`Description: ${aspect.description}`);
		}
		if (aspect.scopeNote) {
			lines.push(`Scope note: ${aspect.scopeNote}`);
		}
		if (aspect.aliases?.length) {
			lines.push(`Aliases: ${aspect.aliases.join(", ")}`);
		}
		lines.push("");
	}

	lines.push("## Properties to extract");
	if (requestedByKey.size === 0) {
		lines.push("(none — only choose the aspect or null)");
	} else {
		for (const [key, entries] of requestedByKey.entries()) {
			lines.push(formatPropertyPromptLine(key, entries));
		}
	}

	return lines.join("\n").trimEnd();
}

function formatAspectHeader(aspect: AspectData): string {
	const ext = aspect.extends?.length ? ` (extends ${aspect.extends.join(", ")})` : "";
	return `### ${aspect.uuid}: ${aspect.title}${ext}`;
}

function formatPropertyPromptLine(
	key: string,
	entries: readonly EffectiveAspectProperty[],
): string {
	const prop = entries[0].property;
	const metaParts: string[] = [];

	const isUuid = prop.type === "uuid";
	const isUuidArray = prop.type === "array" && prop.arrayType === "uuid";
	const targets = prop.target === undefined
		? []
		: Array.isArray(prop.target)
		? prop.target
		: [prop.target];

	if ((isUuid || isUuidArray) && targets.length > 0) {
		const targetLabel = targets.map((t) => `"${t}"`).join(" or ");
		metaParts.push(
			isUuidArray ? `array of references to ${targetLabel}` : `reference to ${targetLabel}`,
		);
	} else if (prop.type === "array") {
		metaParts.push(prop.arrayType ? `array of ${prop.arrayType}` : "array");
	} else {
		metaParts.push(prop.type);
	}

	// Merge validationList across candidates (union so no candidate's valid value is hidden)
	const listValues: Array<string | number> = [];
	const allHaveList = entries.every((e) => e.property.validationList !== undefined);
	if (allHaveList) {
		for (const e of entries) {
			for (const v of e.property.validationList ?? []) {
				if (!listValues.includes(v)) listValues.push(v);
			}
		}
	}
	if (listValues.length > 0) {
		metaParts.push(`one of: ${listValues.join(", ")}`);
	}

	if (prop.validationRegex) {
		metaParts.push(`pattern: ${prop.validationRegex}`);
	}

	if (entries.some((e) => e.property.required)) {
		metaParts.push("required");
	}

	const descParts: string[] = [];
	if (prop.description) {
		descParts.push(prop.description);
	} else if (prop.title) {
		descParts.push(prop.title);
	}
	if (prop.aliases?.length) {
		descParts.push(`aliases: ${prop.aliases.join(", ")}`);
	}
	if ((isUuid || isUuidArray) && targets.length > 0) {
		descParts.push("return the name as written");
	}

	const suffix = descParts.length > 0 ? `: ${descParts.join("; ")}` : "";
	return `- ${key} (${metaParts.join(", ")})${suffix}`;
}

/**
 * Strips markdown code fences, locates the first balanced top-level JSON object, and parses it.
 * Returns `undefined` when no valid plain JSON object can be extracted.
 */
export function parseFirstJsonObject(text: string): Record<string, unknown> | undefined {
	let cleaned = text.trim();
	const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenceMatch) {
		cleaned = fenceMatch[1].trim();
	}

	const start = cleaned.indexOf("{");
	if (start < 0) return undefined;

	let depth = 0;
	let inString = false;
	let escaped = false;
	let end = -1;

	for (let i = start; i < cleaned.length; i++) {
		const ch = cleaned[i];
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
		} else if (ch === "{") {
			depth++;
		} else if (ch === "}") {
			depth--;
			if (depth === 0) {
				end = i;
				break;
			}
		}
	}

	if (end < 0) return undefined;

	try {
		const parsed = JSON.parse(cleaned.slice(start, end + 1));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function coerceNumber(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : undefined;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!SIMPLE_NUMBER_PATTERN.test(trimmed)) return undefined;
		const parsed = Number(trimmed);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

function coerceBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true") return true;
		if (normalized === "false") return false;
	}
	return undefined;
}

function coerceDate(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	const spaceMatch = SPACE_DATETIME_PATTERN.exec(trimmed);
	return spaceMatch ? `${spaceMatch[1]}T${spaceMatch[2]}` : trimmed;
}

function classifyValidationError(
	error: AntboxError | undefined,
	isRefined: boolean,
): { reason: DiscardedPropertyReason; detail?: string } {
	if (!error) return { reason: isRefined ? "refinement" : "type" };
	if (
		error instanceof PropertyDoesNotMatchRegexError ||
		error instanceof PropertyInvalidRegexError
	) {
		return { reason: "validationRegex" };
	}
	if (error instanceof PropertyNotInListError) return { reason: "validationList" };
	if (error instanceof PropertyMinItemsError) return { reason: "minItems" };
	if (error instanceof PropertyMaxItemsError) return { reason: "maxItems" };
	if (error instanceof PropertyTypeError) return { reason: "type" };
	return { reason: isRefined ? "refinement" : "type", detail: error.message };
}

function normalizeLookupTitle(title: string): string {
	return title
		.normalize("NFD")
		.replace(/\p{Diacritic}/gu, "")
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim();
}

function dedupePreserveOrder(items: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of items) {
		const trimmed = item.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;

	const worker = async () => {
		while (nextIndex < items.length) {
			const idx = nextIndex++;
			results[idx] = await fn(items[idx], idx);
		}
	};

	const workerCount = Math.min(concurrency, items.length);
	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	return results;
}

function logNodeResult(result: NodeExtractionResult): void {
	const filledCount = result.filled ? Object.keys(result.filled).length : 0;
	const discardedCount = result.discarded?.length ?? 0;
	const rejectedCount = result.rejectedTargets?.length ?? 0;
	const aspectPart = result.aspect ? ` aspect=${result.aspect}` : "";
	const reasonPart = result.reason ? ` reason=${result.reason}` : "";
	Logger.info(
		`PropertyExtraction: node=${result.uuid} status=${result.status}${aspectPart} filled=${filledCount} discarded=${discardedCount} rejected=${rejectedCount}${reasonPart}`,
	);
}
