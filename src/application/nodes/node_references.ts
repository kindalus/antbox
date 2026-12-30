import { AspectHierarchySnapshot } from "domain/aspects/aspect_hierarchy.ts";
import type { AspectProperty } from "domain/configuration/aspect_data.ts";
import { BUILTIN_ASPECTS } from "domain/configuration/builtin_aspects.ts";
import type { ConfigurationRepository } from "domain/configuration/configuration_repository.ts";
import type { NodeLike } from "domain/node_like.ts";
import type { NodeFilter } from "domain/nodes/node_filter.ts";
import type { NodeProperties } from "domain/nodes/node_properties.ts";
import type { NodeRepository } from "domain/nodes/node_repository.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { type NodeUpdateChanges, NodeUpdatedEvent } from "domain/nodes/node_updated_event.ts";
import { Users } from "domain/users_groups/users.ts";
import { type AntboxError, BadRequestError, UnknownError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import type { EventBus } from "shared/event_bus.ts";
import { Logger } from "shared/logger.ts";

const UUID_QUERY_CHUNK_SIZE = 100;
const REPOSITORY_PAGE_SIZE = 200;
const MAX_SHOWN_REFERENCERS = 3;

export type PropertyUnsetUpdate =
	| {
		readonly key: string;
		readonly mode: "delete";
		readonly identifiersToRemove: ReadonlySet<string>;
	}
	| {
		readonly key: string;
		readonly mode: "remove-values";
		readonly identifiersToRemove: ReadonlySet<string>;
	};

export interface NodeUnsetPlan {
	readonly nodeUuid: string;
	readonly updates: PropertyUnsetUpdate[];
}

interface BlockingGroup {
	readonly targetTitle: string;
	readonly propKey: string;
	readonly reason?: string;
	readonly referencers: NodeLike[];
	readonly referencerUuids: Set<string>;
}

/**
 * Checks every uuid/uuid[] property across all aspects before deleting `nodesToDelete`.
 * Never filters by `target` (a referenced node may have lost its aspect after being referenced),
 * checks both UUID and `--fid--<fid>` reference forms, fails closed on repository errors, hides
 * unreadable referencing node titles in error messages, and returns lightweight unset plans that
 * re-read live nodes after deletion.
 */
export async function prepareDeleteReferences(
	nodesToDelete: readonly NodeLike[],
	configRepo: ConfigurationRepository,
	repository: NodeRepository,
	canRead: (node: NodeLike) => Promise<boolean>,
): Promise<Either<AntboxError, NodeUnsetPlan[]>> {
	const aspectsOrErr = await configRepo.list("aspects");
	if (aspectsOrErr.isLeft()) {
		return left(aspectsOrErr.value);
	}

	const aspects = [...BUILTIN_ASPECTS, ...aspectsOrErr.value];
	const hierarchy = new AspectHierarchySnapshot(aspects);
	const uuidProperties: Array<{ aspectUuid: string; property: AspectProperty }> = [];
	for (const aspect of aspects) {
		for (const property of aspect.properties) {
			if (
				property.type === "uuid" ||
				(property.type === "array" && property.arrayType === "uuid")
			) {
				uuidProperties.push({ aspectUuid: aspect.uuid, property });
			}
		}
	}

	if (uuidProperties.length === 0 || nodesToDelete.length === 0) {
		return right([]);
	}

	const deletedByUuid = new Map<string, NodeLike>();
	const deletedByIdentifier = new Map<string, NodeLike>();
	for (const node of nodesToDelete) {
		deletedByUuid.set(node.uuid, node);
		deletedByIdentifier.set(node.uuid, node);
		if (node.fid) {
			deletedByIdentifier.set(Nodes.fidToUuid(node.fid), node);
		}
	}
	const allDeletedIdentifiers = [...deletedByIdentifier.keys()];
	const allDeletedIdentifierSet = new Set(allDeletedIdentifiers);

	const blockingGroups = new Map<string, BlockingGroup>();
	const unsetByNodeUuid = new Map<string, NodeUnsetPlan>();

	for (const { aspectUuid, property } of uuidProperties) {
		const propKey = `${aspectUuid}:${property.name}`;

		const referencingOrErr = await findReferencingNodes(
			repository,
			propKey,
			property.type === "array",
			allDeletedIdentifiers,
			deletedByUuid,
		);
		if (referencingOrErr.isLeft()) {
			return left(referencingOrErr.value);
		}

		const policy = property.onDelete ?? "restrict";

		for (const refNode of referencingOrErr.value) {
			if (!Nodes.hasAspects(refNode)) continue;
			const rawValue = refNode.properties[propKey];

			const referencedIds = matchedDeletedIdentifiers(
				rawValue,
				property.type === "array",
				allDeletedIdentifierSet,
			);
			if (referencedIds.length === 0) continue;

			if (policy === "restrict") {
				for (const targetId of referencedIds) {
					addBlocking(
						blockingGroups,
						deletedByIdentifier.get(targetId)!,
						propKey,
						refNode,
						undefined,
					);
				}
				continue;
			}

			// policy === "unset"
			const effectiveProperty = effectivePropertyForNode(refNode, propKey, property, hierarchy);
			if (effectiveProperty.type === "uuid") {
				if (effectiveProperty.required) {
					addBlocking(
						blockingGroups,
						deletedByIdentifier.get(referencedIds[0])!,
						propKey,
						refNode,
						"property is required",
					);
				} else {
					addUnsetUpdate(unsetByNodeUuid, refNode.uuid, {
						key: propKey,
						mode: "delete",
						identifiersToRemove: allDeletedIdentifierSet,
					});
				}
				continue;
			}

			// property.type === "array" && property.arrayType === "uuid"
			const currentArray = Array.isArray(rawValue) ? rawValue : [];
			const remaining = currentArray.filter(
				(item) => !(typeof item === "string" && allDeletedIdentifierSet.has(item)),
			);

			const blockReason = arrayUnsetBlockReason(effectiveProperty, remaining.length);
			if (blockReason) {
				for (const targetId of referencedIds) {
					addBlocking(
						blockingGroups,
						deletedByIdentifier.get(targetId)!,
						propKey,
						refNode,
						blockReason,
					);
				}
			} else {
				addUnsetUpdate(unsetByNodeUuid, refNode.uuid, {
					key: propKey,
					mode: "remove-values",
					identifiersToRemove: allDeletedIdentifierSet,
				});
			}
		}
	}

	if (blockingGroups.size > 0) {
		const message = await formatBlockingError(blockingGroups.values(), canRead);
		return left(new BadRequestError(message));
	}

	return right([...unsetByNodeUuid.values()]);
}

/**
 * Filters a prepared unset plan down to only the identifiers belonging to `deletedNodes`.
 * Used when a subtree deletion fails part-way through so references to already-deleted nodes are
 * still cleaned up without touching references to surviving nodes.
 */
export function filterUnsetPlansForDeletedNodes(
	plans: readonly NodeUnsetPlan[],
	deletedNodes: readonly NodeLike[],
): NodeUnsetPlan[] {
	if (plans.length === 0 || deletedNodes.length === 0) return [];
	const deletedIds = new Set<string>();
	for (const node of deletedNodes) {
		deletedIds.add(node.uuid);
		if (node.fid) {
			deletedIds.add(Nodes.fidToUuid(node.fid));
		}
	}

	const filtered: NodeUnsetPlan[] = [];
	for (const plan of plans) {
		if (deletedIds.has(plan.nodeUuid)) continue;
		const updates: PropertyUnsetUpdate[] = [];
		for (const update of plan.updates) {
			const matching = new Set<string>();
			for (const id of update.identifiersToRemove) {
				if (deletedIds.has(id)) matching.add(id);
			}
			if (matching.size > 0) {
				updates.push({
					key: update.key,
					mode: update.mode,
					identifiersToRemove: matching,
				});
			}
		}
		if (updates.length > 0) {
			filtered.push({ nodeUuid: plan.nodeUuid, updates });
		}
	}
	return filtered;
}

/**
 * Applies `unset` cleanups as system directly against the repository by re-reading each live node
 * (preventing lost updates), skipping permissions/locks/workflows/aspect rules, and publishing one
 * NodeUpdatedEvent per cleaned node as root. Summarizes any cleanup failures via Logger.error.
 */
export async function applyUnsetReferences(
	plans: readonly NodeUnsetPlan[],
	repository: NodeRepository,
	bus: EventBus,
	tenant: string,
): Promise<void> {
	const failures: string[] = [];

	for (const { nodeUuid, updates } of plans) {
		const freshOrErr = await repository.getById(nodeUuid);
		if (freshOrErr.isLeft()) {
			failures.push(`${nodeUuid}: ${freshOrErr.value.message}`);
			continue;
		}

		const node = freshOrErr.value;
		if (!Nodes.hasAspects(node)) continue;

		const oldProperties = structuredClone(node.metadata.properties ?? {}) as NodeProperties;
		const nextProperties: NodeProperties = { ...oldProperties };
		let changed = false;

		for (const update of updates) {
			if (!Object.hasOwn(nextProperties, update.key)) continue;

			if (update.mode === "delete") {
				const current = nextProperties[update.key];
				if (typeof current !== "string" || !update.identifiersToRemove.has(current)) {
					continue;
				}
				delete nextProperties[update.key];
				changed = true;
			} else {
				const current = nextProperties[update.key];
				if (!Array.isArray(current)) continue;
				const remaining = current.filter(
					(item) => !(typeof item === "string" && update.identifiersToRemove.has(item)),
				);
				if (remaining.length === current.length) continue;
				if (remaining.length === 0) {
					delete nextProperties[update.key];
				} else {
					nextProperties[update.key] = remaining;
				}
				changed = true;
			}
		}

		if (!changed) continue;

		const updateOrErr = node.update({ properties: nextProperties });
		if (updateOrErr.isLeft()) {
			failures.push(`${nodeUuid}: ${updateOrErr.value.message}`);
			continue;
		}

		const saveOrErr = await repository.update(node);
		if (saveOrErr.isLeft()) {
			failures.push(`${nodeUuid}: ${saveOrErr.value.message}`);
			continue;
		}

		const changes: NodeUpdateChanges = {
			uuid: node.uuid,
			mimetype: node.mimetype,
			oldValues: { properties: oldProperties },
			newValues: { properties: node.metadata.properties ?? {} },
		};
		bus.publish(new NodeUpdatedEvent(Users.ROOT_USER_EMAIL, tenant, changes));
	}

	if (failures.length > 0) {
		Logger.error(
			`Failed to clean up ${failures.length} reference(s) after delete: ${failures.join("; ")}`,
		);
	}
}

function effectivePropertyForNode(
	refNode: NodeLike,
	propKey: string,
	baseProperty: AspectProperty,
	hierarchy: AspectHierarchySnapshot,
): AspectProperty {
	if (!Nodes.hasAspects(refNode) || !refNode.aspects?.length) {
		return baseProperty;
	}
	const match = hierarchy
		.effectivePropertiesForAspects(refNode.aspects)
		.find((entry) => entry.key === propKey);
	return match?.property ?? baseProperty;
}

async function findReferencingNodes(
	repository: NodeRepository,
	propKey: string,
	isArray: boolean,
	identifiers: readonly string[],
	deletedByUuid: ReadonlyMap<string, NodeLike>,
): Promise<Either<AntboxError, NodeLike[]>> {
	const operator = isArray ? "contains-any" : "in";
	const foundByUuid = new Map<string, NodeLike>();

	for (let i = 0; i < identifiers.length; i += UUID_QUERY_CHUNK_SIZE) {
		const chunk = identifiers.slice(i, i + UUID_QUERY_CHUNK_SIZE);
		const filter: NodeFilter[] = [[propKey, operator, chunk]];

		// Fail closed: countMatching returns Either so repository errors block deletion.
		const countOrErr = await repository.countMatching(filter);
		if (countOrErr.isLeft()) {
			return left(countOrErr.value);
		}
		if (countOrErr.value === 0) {
			continue;
		}

		// Continue until an empty page, since adapters may drop invalid rows inside a page.
		// Track all distinct nodes returned for this chunk; if fewer than countMatching are
		// collected (for example because filter() swallowed a DB error), fail closed.
		const chunkSeenUuids = new Set<string>();
		for (let pageToken = 1;; pageToken++) {
			const page = await repository.filter(filter, REPOSITORY_PAGE_SIZE, pageToken);
			if (page.nodes.length === 0) {
				break;
			}
			for (const node of page.nodes) {
				chunkSeenUuids.add(node.uuid);
				if (!deletedByUuid.has(node.uuid) && !foundByUuid.has(node.uuid)) {
					foundByUuid.set(node.uuid, node);
				}
			}
		}

		if (chunkSeenUuids.size < countOrErr.value) {
			return left(
				new UnknownError(
					`Failed to load all referencing nodes for '${propKey}': expected ${countOrErr.value}, got ${chunkSeenUuids.size}`,
				),
			);
		}
	}

	return right([...foundByUuid.values()]);
}

function matchedDeletedIdentifiers(
	rawValue: unknown,
	isArray: boolean,
	deletedIdentifierSet: ReadonlySet<string>,
): string[] {
	if (!isArray) {
		return typeof rawValue === "string" && deletedIdentifierSet.has(rawValue) ? [rawValue] : [];
	}

	if (!Array.isArray(rawValue)) return [];
	const seen = new Set<string>();
	for (const item of rawValue) {
		if (typeof item === "string" && deletedIdentifierSet.has(item)) {
			seen.add(item);
		}
	}
	return [...seen];
}

function arrayUnsetBlockReason(
	property: AspectProperty,
	remainingLength: number,
): string | undefined {
	if (property.required) {
		const minRequired = Math.max(1, property.minItems ?? 1);
		if (remainingLength < minRequired) {
			return remainingLength === 0 && property.minItems === undefined
				? "property is required"
				: `would leave fewer than ${minRequired} items`;
		}
		return undefined;
	}

	if (
		remainingLength > 0 && property.minItems !== undefined && remainingLength < property.minItems
	) {
		return `would leave fewer than ${property.minItems} items`;
	}

	return undefined;
}

function addBlocking(
	groups: Map<string, BlockingGroup>,
	targetNode: NodeLike,
	propKey: string,
	refNode: NodeLike,
	reason: string | undefined,
): void {
	const groupKey = `${targetNode.uuid}|${propKey}|${reason ?? ""}`;
	let group = groups.get(groupKey);
	if (!group) {
		group = {
			targetTitle: targetNode.title,
			propKey,
			reason,
			referencers: [],
			referencerUuids: new Set(),
		};
		groups.set(groupKey, group);
	}

	if (!group.referencerUuids.has(refNode.uuid)) {
		group.referencerUuids.add(refNode.uuid);
		group.referencers.push(refNode);
	}
}

function addUnsetUpdate(
	plans: Map<string, NodeUnsetPlan>,
	nodeUuid: string,
	update: PropertyUnsetUpdate,
): void {
	let plan = plans.get(nodeUuid);
	if (!plan) {
		plan = { nodeUuid, updates: [] };
		plans.set(nodeUuid, plan);
	}
	plan.updates.push(update);
}

async function formatBlockingError(
	groups: Iterable<BlockingGroup>,
	canRead: (node: NodeLike) => Promise<boolean>,
): Promise<string> {
	const [first] = groups;
	if (!first) return "Cannot delete node: referenced by other nodes";

	const readable: NodeLike[] = [];
	let hiddenCount = 0;

	for (const refNode of first.referencers) {
		if (await canRead(refNode)) {
			readable.push(refNode);
		} else {
			hiddenCount += 1;
		}
	}

	const suffix = first.reason ? ` (${first.reason})` : "";

	if (readable.length === 0) {
		const total = first.referencers.length;
		return `Cannot delete '${first.targetTitle}': referenced by ${first.propKey} in ${total} ${
			total === 1 ? "node" : "nodes"
		}${suffix}`;
	}

	const shownList = readable.slice(0, MAX_SHOWN_REFERENCERS);
	const shown = shownList.map((node) => `'${node.title}'`).join(", ");
	const remaining = (readable.length - shownList.length) + hiddenCount;
	const extra = remaining > 0 ? ` (and ${remaining} more)` : "";

	return `Cannot delete '${first.targetTitle}': referenced by ${first.propKey} in ${shown}${extra}${suffix}`;
}
