import { ASPECT_FIELD_EXTRACTOR_AGENT_UUID } from "application/ai/builtin_agents/aspect_field_extractor_agent.ts";
import { IndexingQueue } from "application/ai/indexing_queue.ts";
import type { AgentAnswerExecutor } from "application/features/builtin_feature_executor.ts";
import type { NodeAspectRules } from "application/nodes/node_aspect_rules.ts";
import { embeddingMarkdownBody } from "application/nodes/node_markdown.ts";
import type { NodeService } from "application/nodes/node_service.ts";
import { resolveSelfReferences } from "domain/nodes_filters.ts";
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
import {
	isNodeFilters2D,
	type NodeFilters,
	type NodeFilters1D,
	type NodeFilters2D,
	selfReferenceField,
} from "domain/nodes/node_filter.ts";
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
	| "read_failed"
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
	readonly title?: string;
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
const REF_PREFILTER_PAGE_SIZE = 100;
const REF_FALLBACK_PAGE_SIZE = 200;
const REF_MAX_PAGES = 5;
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
	readonly #autoQueue: IndexingQueue<EmbeddingCreatedEvent>;

	constructor(deps: PropertyExtractionServiceDeps) {
		this.#nodeService = deps.nodeService;
		this.#agentsEngine = deps.agentsEngine;
		this.#aspectHierarchy = deps.aspectHierarchy;
		this.#nodeAspectRules = deps.nodeAspectRules;
		this.#repository = deps.repository;
		this.#usersService = deps.usersService;
		this.#autoQueue = new IndexingQueue(
			(_uuid, evt) => this.#handleEmbeddingCreated(evt),
			(_prev, next) => next,
			BATCH_CONCURRENCY,
		);
	}

	/** Resolves when no automatic extraction job is pending or running. */
	idle(): Promise<void> {
		return this.#autoQueue.idle();
	}

	/**
	 * Subscribes to `EmbeddingCreatedEvent` so newly indexed nodes in folders with
	 * `extractProperties` are classified automatically (queued per tenant with concurrency 2).
	 * Never reacts to `EmbeddingUpdatedEvent` (avoiding reindex loops) and never throws to the
	 * event bus.
	 */
	subscribeToEvents(eventBus: EventBus): void {
		eventBus.subscribe(EmbeddingCreatedEvent.EVENT_ID, {
			handle: (evt: EmbeddingCreatedEvent) => {
				this.#autoQueue.enqueue(evt.payload.uuid, evt);
			},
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

			let groups: string[];
			if (evt.actorGroups !== undefined) {
				groups = [
					...new Set(
						evt.actorGroups.filter(
							(g): g is string => typeof g === "string" && g.length > 0,
						),
					),
				];
			} else if (userEmail === Users.ROOT_USER_EMAIL) {
				Logger.info(
					`PropertyExtraction: skipping system root write for node ${evt.payload.uuid}`,
				);
				return;
			} else {
				const resolved = await this.#resolveUserGroups(rootCtx, userEmail);
				if (resolved === undefined) {
					Logger.info(
						`PropertyExtraction: skipping automatic extraction for unknown or inactive user '${userEmail}' on node ${evt.payload.uuid}`,
					);
					return;
				}
				groups = resolved;
			}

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
	): Promise<string[] | undefined> {
		if (!this.#usersService) {
			return undefined;
		}
		const userOrErr = await this.#usersService.getUser(rootCtx, userEmail);
		if (userOrErr.isLeft()) {
			return undefined;
		}
		const user = userOrErr.value;
		if (user.active === false) {
			return undefined;
		}
		const groups = [user.group, ...(user.groups ?? [])].filter(
			(g): g is string => typeof g === "string" && g.length > 0,
		);
		return [...new Set(groups)];
	}

	/**
	 * Validates a manual `extract_properties` request (before any model call) and extracts up to
	 * 10 unique nodes with concurrency 2.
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

		const uniqueUuids = dedupePreserveOrder(nodeUuids);
		if (uniqueUuids.length === 0) {
			return left(new BadRequestError("Parameter 'uuids' must be a non-empty array"));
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
			uniqueUuids,
			BATCH_CONCURRENCY,
			async (uuid): Promise<NodeExtractionResult> => {
				const resOrErr = await this.extract(ctx, uuid, uniqueTargets, {
					unknownTargets: "error",
				});
				if (resOrErr.isLeft()) {
					const failed: NodeExtractionResult = {
						uuid,
						status: "failed",
						reason: "read_failed",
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
				status: "failed",
				reason: "read_failed",
				error: nodeOrErr.value.message,
			};
			logNodeResult(res);
			return right(res);
		}
		const node = nodeOrErr.value;

		// Permission, lock, and workflow guard: refuse before recording any summary or calling the
		// model, so a read-only caller never mutates `propertiesExtraction` or spends tokens.
		const canModifyOrErr = await this.#nodeService.canModify(ctx, node.uuid);
		if (canModifyOrErr.isLeft()) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "failed",
				reason: "update_failed",
				error: canModifyOrErr.value.message,
			};
			logNodeResult(res);
			return right(res);
		}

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
				reason: "read_failed",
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
				reason: "read_failed",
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
			const filtersPass = await this.#aspectFiltersSatisfied(aspectUuid, node, hierarchy);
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
				modelChoice,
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

		// Only keys effective on the chosen aspect (and requested) count, validated against the
		// chosen aspect's effective property (including refinements) so a bad optional refined
		// value is discarded instead of causing the chosen aspect to fail in Step 3.
		const chosenEffectiveByKey = new Map<string, EffectiveAspectProperty>(
			hierarchy.effectivePropertiesOf(modelChoice).map((entry) => [entry.key, entry]),
		);

		// Step 2 — Validate & coerce each returned property belonging to the chosen aspect
		const acceptedValues: Record<string, unknown> = {};
		const discarded: DiscardedProperty[] = [];

		for (const [key, rawValue] of Object.entries(parsedResponse.properties)) {
			const chosenEntry = chosenEffectiveByKey.get(key);
			if (!chosenEntry) continue;
			if (chosenEntry.property.readonly) continue;
			if (!Aspects.isEmptyValue(chosenEntry.property, existingProperties[key])) continue;
			if (Aspects.isEmptyValue(chosenEntry.property, rawValue)) continue;

			const validated = await this.#coerceAndValidateForChosen(
				ctx,
				chosenEntry,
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

		// Step 2b — Validate validationFilters (including refined extraValidationFilters) on
		// accepted uuid/array<uuid> references against the chosen aspect's effective rules
		const acceptedRefKeys = Object.keys(acceptedValues).filter((key) => {
			const entry = chosenEffectiveByKey.get(key);
			if (!entry) return false;
			if (entry.property.type !== "uuid" && entry.property.arrayType !== "uuid") return false;
			return Boolean(
				entry.property.validationFilters?.length ||
					entry.extraValidationFilters.some((f) => f.length > 0),
			);
		});

		if (acceptedRefKeys.length > 0) {
			const nodeForRefValidationOrErr = NodeFactory.from<NodeLike>({
				...structuredClone(node),
				aspects: mergeCandidateAspect(node.aspects ?? [], modelChoice, hierarchy),
				properties: { ...structuredClone(existingProperties), ...acceptedValues },
			});
			const nodeForRefValidation = nodeForRefValidationOrErr.isRight()
				? nodeForRefValidationOrErr.value
				: nodeLike;

			for (const key of acceptedRefKeys) {
				const entry = chosenEffectiveByKey.get(key)!;
				const rawVal = parsedResponse.properties[key];
				const val = acceptedValues[key];
				const uuids = Array.isArray(val) ? (val as string[]) : [val as string];

				const refNodes: NodeMetadata[] = [];
				let missingRef = false;
				for (const refUuid of uuids) {
					const refOrErr = await this.#nodeService.get(ctx, refUuid);
					if (refOrErr.isLeft()) {
						missingRef = true;
						break;
					}
					refNodes.push(refOrErr.value);
				}
				if (missingRef) {
					delete acceptedValues[key];
					discarded.push({ key, value: rawVal, reason: "reference_not_found" });
					continue;
				}

				const definingAspect = hierarchy.get(entry.definedBy);
				const baseProperty = definingAspect?.properties.find(
					(p) => `${definingAspect.uuid}:${p.name}` === entry.key,
				);
				const baseHasValidationFilters = Boolean(baseProperty?.validationFilters?.length);

				let failedReason: DiscardedPropertyReason | undefined;
				let failedDetail: string | undefined;

				if (entry.property.validationFilters?.length) {
					const resolved = resolveSelfReferences(
						entry.property.validationFilters,
						nodeForRefValidation,
						hierarchy,
					);
					for (const refNode of refNodes) {
						const ok = await this.#nodeService.filtersSatisfiedBy(
							resolved,
							refNode,
							false,
						);
						if (ok.isLeft()) {
							failedReason = entry.refined && !baseHasValidationFilters
								? "refinement"
								: "reference_invalid";
							failedDetail = ok.value.errors[0]?.message ?? ok.value.message;
							break;
						}
					}
				}

				if (!failedReason) {
					for (const extraFilter of entry.extraValidationFilters) {
						if (!extraFilter.length) continue;
						const resolved = resolveSelfReferences(
							extraFilter,
							nodeForRefValidation,
							hierarchy,
						);
						for (const refNode of refNodes) {
							const ok = await this.#nodeService.filtersSatisfiedBy(
								resolved,
								refNode,
								false,
							);
							if (ok.isLeft()) {
								failedReason = "refinement";
								failedDetail = ok.value.errors[0]?.message ?? ok.value.message;
								break;
							}
						}
						if (failedReason) break;
					}
				}

				if (failedReason) {
					delete acceptedValues[key];
					discarded.push({
						key,
						value: rawVal,
						reason: failedReason,
						...(failedDetail ? { detail: failedDetail } : {}),
					});
				}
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
				if (!Object.hasOwn(acceptedValues, entry.key)) continue;

				const val = acceptedValues[entry.key];
				if (
					Aspects.validateValue(entry.property, val, entry.extraValidationRegexes).isLeft()
				) {
					continue;
				}
				candidateProps[entry.key] = val;
				filledForCandidate[entry.key] = val;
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

		// Step 5 — Choose first surviving candidate, re-check concurrent edits, and save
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
		let finalAspects = chosen.aspects;
		let finalFilled = chosen.filled;

		// Re-read node before writing so concurrent edits during the model call are never
		// overwritten and aspect merges remain valid.
		const freshOrErr = await this.#nodeService.get(ctx, node.uuid);
		if (freshOrErr.isLeft()) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: node.title,
				status: "failed",
				modelChoice,
				aspect: chosen.aspect,
				reason: "update_failed",
				error: freshOrErr.value.message,
				...(discarded.length ? { discarded } : {}),
				...(rejectedTargets.length ? { rejectedTargets } : {}),
				truncated,
			};
			logNodeResult(res);
			return right(res);
		}

		const freshNode = freshOrErr.value;
		if (freshNode.modifiedTime !== node.modifiedTime) {
			const freshProps = (freshNode.properties ?? {}) as Record<string, unknown>;
			const remergedAspects = mergeCandidateAspect(
				freshNode.aspects ?? [],
				chosen.aspect,
				hierarchy,
			);
			const nextFilled: Record<string, unknown> = {};
			const effectiveByKey = new Map(
				hierarchy.effectivePropertiesOf(chosen.aspect).map((e) => [e.key, e]),
			);
			for (const [k, v] of Object.entries(chosen.filled)) {
				const entry = effectiveByKey.get(k);
				if (!entry) continue;
				if (!Aspects.isEmptyValue(entry.property, freshProps[k])) continue;
				nextFilled[k] = v;
			}

			const remergedClone = NodeFactory.from<NodeLike>({
				...structuredClone(freshNode),
				aspects: remergedAspects,
				properties: { ...structuredClone(freshProps), ...nextFilled },
			});
			const remergedValid = remergedClone.isRight()
				? await this.#nodeAspectRules.validateWithHierarchy(remergedClone.value, hierarchy)
				: left(remergedClone.value);

			if (remergedValid.isLeft()) {
				const res: NodeExtractionResult = {
					uuid: node.uuid,
					title: freshNode.title,
					status: "failed",
					modelChoice,
					aspect: chosen.aspect,
					reason: "update_failed",
					error: "node changed during extraction",
					...(discarded.length ? { discarded } : {}),
					...(rejectedTargets.length ? { rejectedTargets } : {}),
					truncated,
				};
				await this.#saveSummarySilently(node.uuid, res);
				logNodeResult(res);
				return right(res);
			}

			finalAspects = remergedAspects;
			finalFilled = nextFilled;
		}

		const appliedSummary: PropertiesExtractionSummary = {
			status: "applied",
			aspect: chosen.aspect,
			time: new Date().toISOString(),
		};
		const updateOrErr = await this.#nodeService.update(
			ctx,
			node.uuid,
			{
				aspects: finalAspects,
				properties: finalFilled,
				propertiesExtraction: appliedSummary,
			},
			{ allowSystemPropertiesExtraction: true },
		);
		if (updateOrErr.isLeft()) {
			const res: NodeExtractionResult = {
				uuid: node.uuid,
				title: freshNode.title,
				status: "failed",
				modelChoice,
				aspect: chosen.aspect,
				reason: "update_failed",
				error: updateOrErr.value.message,
				...(discarded.length ? { discarded } : {}),
				...(rejectedTargets.length ? { rejectedTargets } : {}),
				truncated,
			};
			if (!isWriteRestrictionError(updateOrErr.value)) {
				await this.#saveSummarySilently(node.uuid, res);
			}
			logNodeResult(res);
			return right(res);
		}

		// Re-read node so title and parent reflect auto-filing; if unreadable after move, omit both
		const updatedOrErr = await this.#nodeService.get(ctx, node.uuid);
		const res: NodeExtractionResult = {
			uuid: node.uuid,
			...(updatedOrErr.isRight() ? { title: updatedOrErr.value.title } : {}),
			status: "applied",
			modelChoice,
			aspect: chosen.aspect,
			filled: finalFilled,
			...(discarded.length ? { discarded } : {}),
			...(rejectedTargets.length ? { rejectedTargets } : {}),
			truncated,
			...(updatedOrErr.isRight() ? { parent: updatedOrErr.value.parent } : {}),
		};
		logNodeResult(res);
		return right(res);
	}

	async #aspectFiltersSatisfied(
		aspectUuid: string,
		node: NodeMetadata,
		hierarchy: AspectHierarchySnapshot,
	): Promise<boolean> {
		const effectiveFilters = hierarchy.effectiveFiltersOf(aspectUuid);
		if (effectiveFilters.length === 0) return true;

		const candidateAspects = mergeCandidateAspect(node.aspects ?? [], aspectUuid, hierarchy);
		const cloneOrErr = NodeFactory.from<NodeLike>({
			...structuredClone(node),
			aspects: candidateAspects,
		});
		if (cloneOrErr.isLeft()) return false;
		const candidateClone = cloneOrErr.value;

		const existingProperties = (node.properties ?? {}) as Record<string, unknown>;
		const emptyCandidateKeys = new Set<string>();
		for (const entry of hierarchy.effectivePropertiesOf(aspectUuid)) {
			if (
				!entry.property.readonly &&
				Aspects.isEmptyValue(entry.property, existingProperties[entry.key])
			) {
				emptyCandidateKeys.add(entry.key);
			}
		}

		const isEmptyCandidateField = (field: string): boolean => {
			if (field.startsWith("@")) return false;
			const stripped = field.startsWith("properties.")
				? field.slice("properties.".length)
				: field;
			const colonIdx = stripped.indexOf(":");
			if (colonIdx <= 0) return false;
			const aspectPrefix = stripped.slice(0, colonIdx);
			const rest = stripped.slice(colonIdx + 1);
			const dotIdx = rest.indexOf(".");
			const propName = dotIdx === -1 ? rest : rest.slice(0, dotIdx);
			const baseKey = `${aspectPrefix}:${propName}`;
			if (emptyCandidateKeys.has(baseKey)) return true;
			const resolved = hierarchy.resolvePropertyKey(aspectPrefix, propName);
			return (resolved.status === "own" || resolved.status === "inherited") &&
				emptyCandidateKeys.has(resolved.key);
		};

		for (const { filters } of effectiveFilters) {
			if (!filters.length) continue;
			const groups: NodeFilters2D = isNodeFilters2D(filters)
				? filters
				: [filters as NodeFilters1D];
			const prunedGroups = groups.map((group) =>
				group.filter(([field, _op, value]) => {
					if (isEmptyCandidateField(field)) return false;
					const refField = selfReferenceField(value);
					if (refField !== undefined && isEmptyCandidateField(refField)) return false;
					return true;
				})
			);
			if (prunedGroups.some((group) => group.length === 0)) {
				continue;
			}
			const toCheck: NodeFilters = prunedGroups.length === 1 ? prunedGroups[0] : prunedGroups;
			const check = await this.#nodeService.filtersSatisfiedBy(toCheck, candidateClone);
			if (check.isLeft()) return false;
		}
		return true;
	}

	async #coerceAndValidateForChosen(
		ctx: AuthenticationContext,
		chosenEntry: EffectiveAspectProperty,
		rawValue: unknown,
		hierarchy: AspectHierarchySnapshot,
	): Promise<
		{ ok: true; value: unknown } | { ok: false; reason: DiscardedPropertyReason; detail?: string }
	> {
		const coerced = await this.#coerceValue(ctx, chosenEntry.property, rawValue, hierarchy);
		if (!coerced.ok) {
			return coerced;
		}

		const result = Aspects.validateValue(
			chosenEntry.property,
			coerced.value,
			chosenEntry.extraValidationRegexes,
		);
		if (result.isRight()) {
			return { ok: true, value: coerced.value };
		}

		// If the value passes the defining aspect's unrefined property and only fails a refinement
		// on the chosen aspect, report `refinement` with the concrete error message in `detail`.
		if (chosenEntry.refined) {
			const definingAspect = hierarchy.get(chosenEntry.definedBy);
			const baseProperty = definingAspect?.properties.find(
				(p) => `${definingAspect.uuid}:${p.name}` === chosenEntry.key,
			);
			if (baseProperty && Aspects.validateValue(baseProperty, coerced.value).isRight()) {
				return {
					ok: false,
					reason: "refinement",
					detail: result.value.errors[0]?.message,
				};
			}
		}

		return { ok: false, ...classifyValidationError(result.value.errors[0], chosenEntry.refined) };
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
		if (direct && matchesTarget(direct)) {
			return { ok: true, value: direct.uuid };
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
			if (exactMatches.length === 1 && exactRes.value.nodes.length < 20) {
				return { ok: true, value: exactMatches[0].uuid };
			}
			if (exactMatches.length > 1 || exactRes.value.nodes.length === 20) {
				return { ok: false, reason: "reference_ambiguous" };
			}
		}

		// 2. Normalized title match (NFD without diacritics, lowercase, collapsed spaces)
		const normalizedTarget = normalizeLookupTitle(trimmed);
		if (normalizedTarget.length === 0) {
			return { ok: false, reason: direct ? "reference_invalid" : "reference_not_found" };
		}

		const prefiltered = await this.#scanNormalizedTitleMatches(
			ctx,
			[
				["aspects", "contains-any", allowedList],
				["title", "match", normalizedTarget],
			],
			normalizedTarget,
			REF_PREFILTER_PAGE_SIZE,
		);
		if (prefiltered.ambiguous) {
			return { ok: false, reason: "reference_ambiguous" };
		}
		if (prefiltered.matches.length === 1) {
			return { ok: true, value: prefiltered.matches[0].uuid };
		}

		// Fallback scan when DB `match` returned nothing (e.g. diacritic/punctuation mismatch)
		if (prefiltered.totalScanned === 0) {
			const fallback = await this.#scanNormalizedTitleMatches(
				ctx,
				[["aspects", "contains-any", allowedList]],
				normalizedTarget,
				REF_FALLBACK_PAGE_SIZE,
			);
			if (fallback.ambiguous) {
				return { ok: false, reason: "reference_ambiguous" };
			}
			if (fallback.matches.length === 1) {
				return { ok: true, value: fallback.matches[0].uuid };
			}
		}

		return { ok: false, reason: direct ? "reference_invalid" : "reference_not_found" };
	}

	async #scanNormalizedTitleMatches(
		ctx: AuthenticationContext,
		filters: [string, "==" | "match" | "contains-any", unknown][],
		normalizedTarget: string,
		pageSize: number,
	): Promise<{ matches: NodeMetadata[]; ambiguous: boolean; totalScanned: number }> {
		const matches: NodeMetadata[] = [];
		const seen = new Set<string>();
		let totalScanned = 0;

		for (let pageToken = 1; pageToken <= REF_MAX_PAGES; pageToken++) {
			const res = await this.#nodeService.find(ctx, filters, pageSize, pageToken);
			if (res.isLeft()) {
				return { matches: [], ambiguous: false, totalScanned };
			}
			const nodes = res.value.nodes;
			totalScanned += nodes.length;

			for (const node of nodes) {
				if (seen.has(node.uuid)) continue;
				seen.add(node.uuid);
				if (normalizeLookupTitle(node.title) === normalizedTarget) {
					matches.push(node);
					if (matches.length > 1) {
						return { matches, ambiguous: true, totalScanned };
					}
				}
			}

			if (nodes.length === 0 || nodes.length < pageSize) {
				return { matches, ambiguous: false, totalScanned };
			}
		}

		// Exhausted page cap with full pages: cannot prove uniqueness
		return { matches, ambiguous: matches.length >= 1, totalScanned };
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
			const saveOrErr = await this.#repository.setPropertiesExtraction(uuid, summary);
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

	lines.push("");
	lines.push("<document>");
	lines.push(content.replace(/<(\/?document)/gi, "&lt;$1"));
	lines.push("</document>");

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

function isWriteRestrictionError(err: AntboxError): boolean {
	if (err instanceof ForbiddenError) return true;
	const msg = err.message;
	return msg.startsWith("Node is locked by ") ||
		msg.startsWith("Cannot modify node involved in a workflow instance.");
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
