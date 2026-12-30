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
import { type AntboxError, BadRequestError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import type { EventBus } from "shared/event_bus.ts";
import { Logger } from "shared/logger.ts";

const UUID_QUERY_CHUNK_SIZE = 100;
const REPOSITORY_PAGE_SIZE = 200;
const MAX_SHOWN_REFERENCERS = 3;

export interface PropertyUnsetUpdate {
	readonly key: string;
	readonly nextValue: unknown;
}

export interface NodeUnsetPlan {
	readonly node: NodeLike;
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
 * Checks every uuid/uuid[] property across all aspects before deleting `rootNode` (and, when it is
 * a folder, all of its descendants). Rejects with BadRequestError if any external node references
 * a deleted node through a `restrict` property or through an `unset` property that would become
 * invalid (`required` or below `minItems`). Otherwise returns the `unset` cleanups to apply after
 * deletion succeeds.
 */
export async function prepareDeleteReferences(
	rootNode: NodeLike,
	configRepo: ConfigurationRepository,
	repository: NodeRepository,
	listChildren: (folderUuid: string) => Promise<NodeLike[]>,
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

	if (uuidProperties.length === 0) {
		return right([]);
	}

	const nodesToDelete = await collectSubtree(rootNode, listChildren);
	const deletedByUuid = new Map(nodesToDelete.map((node) => [node.uuid, node]));

	const blockingGroups = new Map<string, BlockingGroup>();
	const unsetByNodeUuid = new Map<string, NodeUnsetPlan>();

	for (const { aspectUuid, property } of uuidProperties) {
		const candidateNodes = filterCandidatesByTarget(nodesToDelete, property, hierarchy);
		if (candidateNodes.length === 0) {
			continue;
		}

		const propKey = `${aspectUuid}:${property.name}`;
		const candidateUuids = candidateNodes.map((n) => n.uuid);
		const candidateUuidSet = new Set(candidateUuids);

		const referencingNodes = await findReferencingNodes(
			repository,
			propKey,
			property.type === "array",
			candidateUuids,
			deletedByUuid,
		);

		const policy = property.onDelete ?? "restrict";

		for (const refNode of referencingNodes) {
			if (!Nodes.hasAspects(refNode)) continue;
			const rawValue = refNode.properties[propKey];

			const referencedUuids = matchedDeletedUuids(
				rawValue,
				property.type === "array",
				candidateUuidSet,
			);
			if (referencedUuids.length === 0) continue;

			if (policy === "restrict") {
				for (const targetUuid of referencedUuids) {
					addBlocking(
						blockingGroups,
						deletedByUuid.get(targetUuid)!,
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
						deletedByUuid.get(referencedUuids[0])!,
						propKey,
						refNode,
						"property is required",
					);
				} else {
					addUnsetUpdate(unsetByNodeUuid, refNode, { key: propKey, nextValue: undefined });
				}
				continue;
			}

			// property.type === "array" && property.arrayType === "uuid"
			const currentArray = Array.isArray(rawValue) ? rawValue : [];
			const remaining = currentArray.filter(
				(item) => !(typeof item === "string" && deletedByUuid.has(item)),
			);

			const blockReason = arrayUnsetBlockReason(effectiveProperty, remaining.length);
			if (blockReason) {
				for (const targetUuid of referencedUuids) {
					addBlocking(
						blockingGroups,
						deletedByUuid.get(targetUuid)!,
						propKey,
						refNode,
						blockReason,
					);
				}
			} else {
				addUnsetUpdate(unsetByNodeUuid, refNode, {
					key: propKey,
					nextValue: remaining.length === 0 ? undefined : remaining,
				});
			}
		}
	}

	if (blockingGroups.size > 0) {
		return left(new BadRequestError(formatBlockingError(blockingGroups.values())));
	}

	return right([...unsetByNodeUuid.values()]);
}

/**
 * Applies `unset` cleanups as system directly against the repository (skipping permissions, locks,
 * workflows, and aspect rules) and publishes one NodeUpdatedEvent per cleaned node as root.
 */
export async function applyUnsetReferences(
	plans: readonly NodeUnsetPlan[],
	repository: NodeRepository,
	bus: EventBus,
	tenant: string,
): Promise<void> {
	for (const { node, updates } of plans) {
		const oldProperties = structuredClone(node.metadata.properties ?? {}) as NodeProperties;
		const nextProperties: NodeProperties = { ...oldProperties };

		for (const { key, nextValue } of updates) {
			if (nextValue === undefined) {
				delete nextProperties[key];
			} else {
				nextProperties[key] = nextValue;
			}
		}

		const updateOrErr = node.update({ properties: nextProperties });
		if (updateOrErr.isLeft()) {
			Logger.warn(
				`Failed to unset references on node '${node.uuid}': ${updateOrErr.value.message}`,
			);
			continue;
		}

		const saveOrErr = await repository.update(node);
		if (saveOrErr.isLeft()) {
			Logger.warn(
				`Failed to persist unset references on node '${node.uuid}': ${saveOrErr.value.message}`,
			);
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
}

async function collectSubtree(
	root: NodeLike,
	listChildren: (folderUuid: string) => Promise<NodeLike[]>,
): Promise<NodeLike[]> {
	const collected: NodeLike[] = [root];
	const queue: NodeLike[] = Nodes.isFolder(root) ? [root] : [];

	while (queue.length > 0) {
		const folder = queue.shift()!;
		const children = await listChildren(folder.uuid);
		for (const child of children) {
			collected.push(child);
			if (Nodes.isFolder(child)) {
				queue.push(child);
			}
		}
	}

	return collected;
}

function filterCandidatesByTarget(
	nodes: readonly NodeLike[],
	property: AspectProperty,
	hierarchy: AspectHierarchySnapshot,
): NodeLike[] {
	if (property.target === undefined) {
		return [...nodes];
	}

	const targets = Array.isArray(property.target) ? property.target : [property.target];
	const allowedAspects = new Set(
		targets.flatMap((targetAspect) => hierarchy.selfAndDescendantsOf(targetAspect)),
	);
	return nodes.filter((node) => {
		if (!Nodes.hasAspects(node)) return false;
		const nodeAspects = node.aspects ?? [];
		return nodeAspects.some((aspectUuid) => allowedAspects.has(aspectUuid));
	});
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
	candidateUuids: readonly string[],
	deletedByUuid: ReadonlyMap<string, NodeLike>,
): Promise<NodeLike[]> {
	const operator = isArray ? "contains-any" : "in";
	const foundByUuid = new Map<string, NodeLike>();

	for (let i = 0; i < candidateUuids.length; i += UUID_QUERY_CHUNK_SIZE) {
		const chunk = candidateUuids.slice(i, i + UUID_QUERY_CHUNK_SIZE);
		const filter: NodeFilter[] = [[propKey, operator, chunk]];

		for (let pageToken = 1;; pageToken++) {
			const page = await repository.filter(filter, REPOSITORY_PAGE_SIZE, pageToken);
			for (const node of page.nodes) {
				if (!deletedByUuid.has(node.uuid) && !foundByUuid.has(node.uuid)) {
					foundByUuid.set(node.uuid, node);
				}
			}
			if (page.nodes.length < REPOSITORY_PAGE_SIZE) {
				break;
			}
		}
	}

	return [...foundByUuid.values()];
}

function matchedDeletedUuids(
	rawValue: unknown,
	isArray: boolean,
	candidateUuidSet: ReadonlySet<string>,
): string[] {
	if (!isArray) {
		return typeof rawValue === "string" && candidateUuidSet.has(rawValue) ? [rawValue] : [];
	}

	if (!Array.isArray(rawValue)) return [];
	const seen = new Set<string>();
	for (const item of rawValue) {
		if (typeof item === "string" && candidateUuidSet.has(item)) {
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
	refNode: NodeLike,
	update: PropertyUnsetUpdate,
): void {
	let plan = plans.get(refNode.uuid);
	if (!plan) {
		plan = { node: refNode, updates: [] };
		plans.set(refNode.uuid, plan);
	}
	plan.updates.push(update);
}

function formatBlockingError(groups: Iterable<BlockingGroup>): string {
	const [first] = groups;
	if (!first) return "Cannot delete node: referenced by other nodes";

	const shown = first.referencers
		.slice(0, MAX_SHOWN_REFERENCERS)
		.map((node) => `'${node.title}'`)
		.join(", ");
	const extra = first.referencers.length > MAX_SHOWN_REFERENCERS
		? ` (and ${first.referencers.length - MAX_SHOWN_REFERENCERS} more)`
		: "";
	const suffix = first.reason ? ` (${first.reason})` : "";

	return `Cannot delete '${first.targetTitle}': referenced by ${first.propKey} in ${shown}${extra}${suffix}`;
}
