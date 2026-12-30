import { NodeAspectRules } from "application/nodes/node_aspect_rules.ts";
import {
	AspectHierarchySnapshot,
	validateAspectInHierarchy,
} from "domain/aspects/aspect_hierarchy.ts";
import { aspectWarnings } from "domain/aspects/aspect_warnings.ts";
import type { AspectData } from "domain/configuration/aspect_data.ts";
import { AspectDataSchema } from "domain/configuration/aspect_schema.ts";
import { BUILTIN_ASPECTS } from "domain/configuration/builtin_aspects.ts";
import { ADMINS_GROUP_UUID } from "domain/configuration/builtin_groups.ts";
import type { ConfigurationRepository } from "domain/configuration/configuration_repository.ts";
import { NodeFactory } from "domain/node_factory.ts";
import type { NodeLike } from "domain/node_like.ts";
import type { NodeFilters } from "domain/nodes/node_filter.ts";
import { NodeNotFoundError } from "domain/nodes/node_not_found_error.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import type { AntboxError } from "shared/antbox_error.ts";
import { BadRequestError, ForbiddenError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { Logger } from "shared/logger.ts";
import { ValidationError } from "shared/validation_error.ts";
import type { AuthenticationContext } from "../security/authentication_context.ts";
import { AspectHierarchy } from "./aspect_hierarchy.ts";

export interface CreateAspectData extends Omit<AspectData, "createdTime" | "modifiedTime"> {}

export type AspectUploadResult = AspectData & { warnings?: string[] };

export interface AspectsServiceOptions {
	readonly hierarchy?: AspectHierarchy;
	readonly findNodesPage?: (
		filters: NodeFilters,
		pageSize: number,
		pageToken: number,
	) => Promise<Either<AntboxError, NodeLike[]>>;
	readonly getNode?: (uuid: string) => Promise<Either<NodeNotFoundError, NodeLike>>;
}

const MAX_REPORTED_NODES = 10;
const DRY_RUN_PAGE_SIZE = 200;

/**
 * AspectsService - Manages aspects in the configuration repository
 * Aspects define metadata schemas for nodes
 *
 * Note: Aspects can be updated (filters and properties can change)
 */
export class AspectsService {
	readonly #hierarchy: AspectHierarchy;
	readonly #findNodesPage?: (
		filters: NodeFilters,
		pageSize: number,
		pageToken: number,
	) => Promise<Either<AntboxError, NodeLike[]>>;
	readonly #getNode?: (uuid: string) => Promise<Either<NodeNotFoundError, NodeLike>>;

	constructor(
		private readonly configRepo: ConfigurationRepository,
		options: AspectsServiceOptions = {},
	) {
		this.#hierarchy = options.hierarchy ?? new AspectHierarchy(configRepo, { cache: false });
		this.#findNodesPage = options.findNodesPage;
		this.#getNode = options.getNode;
	}

	async createAspect(
		ctx: AuthenticationContext,
		data: CreateAspectData,
	): Promise<Either<AntboxError, AspectUploadResult>> {
		// Check admin permission
		if (!this.#isAdmin(ctx)) {
			return left(new ForbiddenError("Only admins can create aspects"));
		}

		const now = new Date().toISOString();
		const aspectData: AspectData = {
			...data,
			filters: data.filters || [],
			properties: data.properties || [],
			createdTime: now,
			modifiedTime: now,
		};

		return this.#validateAndSave(aspectData);
	}

	async getAspect(
		_ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, AspectData>> {
		// Check builtin aspects first (currently none)
		const builtinAspect = BUILTIN_ASPECTS.find((a) => a.uuid === uuid);
		if (builtinAspect) {
			return right(structuredClone(builtinAspect));
		}

		return this.configRepo.get("aspects", uuid);
	}

	async listAspects(
		_ctx: AuthenticationContext,
	): Promise<Either<AntboxError, AspectData[]>> {
		const customAspectsOrErr = await this.configRepo.list("aspects");

		if (customAspectsOrErr.isLeft()) {
			return customAspectsOrErr;
		}

		// Combine builtin aspects with custom aspects, sorted by title
		const allAspects = [...structuredClone(BUILTIN_ASPECTS), ...customAspectsOrErr.value];
		allAspects.sort((a, b) => a.title.localeCompare(b.title));

		return right(allAspects);
	}

	async updateAspect(
		ctx: AuthenticationContext,
		uuid: string,
		updates: Partial<Omit<AspectData, "uuid" | "createdTime">>,
	): Promise<Either<AntboxError, AspectUploadResult>> {
		// Check admin permission
		if (!this.#isAdmin(ctx)) {
			return left(new ForbiddenError("Only admins can update aspects"));
		}

		// Cannot update builtin aspects (currently none, but future-proof)
		if (BUILTIN_ASPECTS.some((a) => a.uuid === uuid)) {
			return left(new BadRequestError("Cannot update builtin aspects"));
		}

		const existingOrErr = await this.configRepo.get("aspects", uuid);
		if (existingOrErr.isLeft()) {
			return existingOrErr;
		}

		const updatedData: AspectData = {
			...existingOrErr.value,
			...updates,
			uuid, // Ensure UUID doesn't change
			modifiedTime: new Date().toISOString(),
		};

		return this.#validateAndSave(updatedData);
	}

	/** Saves the schema-parsed aspect, so keys the schema does not declare are never stored. */
	async #validateAndSave(data: AspectData): Promise<Either<AntboxError, AspectUploadResult>> {
		const validation = AspectDataSchema.safeParse(data);
		if (!validation.success) {
			const errors = validation.error.issues.map((e) =>
				new BadRequestError(`${e.path.join(".")}: ${e.message}`)
			);
			return left(ValidationError.from(...errors));
		}

		const candidate = validation.data as AspectData;

		const existingListOrErr = await this.configRepo.list("aspects");
		if (existingListOrErr.isLeft()) {
			return left(existingListOrErr.value);
		}
		const existingAspects = [...BUILTIN_ASPECTS, ...existingListOrErr.value];
		const previous = existingAspects.find((a) => a.uuid === candidate.uuid);

		const hierarchyErrors = validateAspectInHierarchy(candidate, existingAspects);
		if (hierarchyErrors.length > 0) {
			return left(
				ValidationError.from(...hierarchyErrors.map((msg) => new BadRequestError(msg))),
			);
		}

		const currentHierarchy = new AspectHierarchySnapshot(existingAspects);
		const allWithCandidate = [
			...existingAspects.filter((a) => a.uuid !== candidate.uuid),
			candidate,
		];
		const candidateHierarchy = new AspectHierarchySnapshot(allWithCandidate);

		const extendsChanged = previous !== undefined &&
			!sameStringSet(previous.extends ?? [], candidate.extends ?? []);
		if (extendsChanged && this.#findNodesPage) {
			const impactOrErr = await this.#validateExistingNodesForHierarchyChange(
				candidate.uuid,
				currentHierarchy,
				candidateHierarchy,
			);
			if (impactOrErr.isLeft()) {
				return left(impactOrErr.value);
			}
		}

		// When adding locations to an existing aspect (or exposing locations to descendants that
		// previously had none), check up to 10 existing nodes for dual-location aspect conflicts.
		if (previous !== undefined && this.#findNodesPage) {
			const newlyLocatedAspects = candidateHierarchy
				.selfAndDescendantsOf(candidate.uuid)
				.filter(
					(uuid) =>
						currentHierarchy.effectiveLocationsOf(uuid) === undefined &&
						candidateHierarchy.effectiveLocationsOf(uuid) !== undefined,
				);
			if (newlyLocatedAspects.length > 0) {
				const locImpactOrErr = await this.#validateExistingNodesForLocationConflicts(
					candidate.uuid,
					newlyLocatedAspects,
					candidateHierarchy,
				);
				if (locImpactOrErr.isLeft()) {
					return left(locImpactOrErr.value);
				}
			}
		}

		const savedOrErr = await this.configRepo.save("aspects", candidate);
		if (savedOrErr.isLeft()) {
			return savedOrErr;
		}

		this.#hierarchy.invalidate();

		const allAspects = [
			...existingAspects.filter((a) => a.uuid !== savedOrErr.value.uuid),
			savedOrErr.value,
		];

		const warnings = aspectWarnings(savedOrErr.value, allAspects);
		for (const warning of warnings) {
			Logger.warn(warning);
		}

		if (warnings.length > 0) {
			return right({ ...savedOrErr.value, warnings });
		}

		return right(savedOrErr.value);
	}

	async #validateExistingNodesForHierarchyChange(
		aspectUuid: string,
		currentHierarchy: AspectHierarchySnapshot,
		candidateHierarchy: AspectHierarchySnapshot,
	): Promise<Either<AntboxError, void>> {
		if (!this.#findNodesPage) return right(undefined);

		const affectedAspects = candidateHierarchy.selfAndDescendantsOf(aspectUuid);
		const filter: NodeFilters = [["aspects", "contains-any", affectedAspects]];

		const getNode = this.#getNode ??
			((uuid: string) => Promise.resolve(left(new NodeNotFoundError(uuid))));
		const rules = new NodeAspectRules(this.configRepo, getNode);

		const conflictUuids: string[] = [];
		const failures: string[] = [];
		let hasMoreConflicts = false;
		let hasMoreFailures = false;

		for (let pageToken = 1;; pageToken++) {
			const pageOrErr = await this.#findNodesPage(filter, DRY_RUN_PAGE_SIZE, pageToken);
			if (pageOrErr.isLeft()) {
				return left(pageOrErr.value);
			}
			const nodes = pageOrErr.value;
			if (nodes.length === 0) break;

			for (const node of nodes) {
				if (!Nodes.hasAspects(node) || !node.aspects?.length) continue;

				if (candidateHierarchy.findSameBranchConflict(node.aspects)) {
					if (conflictUuids.length < MAX_REPORTED_NODES) {
						conflictUuids.push(node.uuid);
					} else {
						hasMoreConflicts = true;
						break;
					}
					continue;
				}

				// If we already found a branch conflict, keep scanning only for more conflicts
				if (conflictUuids.length > 0) continue;

				// Only count regressions: skip nodes that already fail under the current hierarchy
				const currentCloneOrErr = NodeFactory.from<NodeLike>(structuredClone(node.metadata));
				if (currentCloneOrErr.isLeft()) continue;
				const currentValid = await rules.validateWithHierarchy(
					currentCloneOrErr.value,
					currentHierarchy,
				);
				if (currentValid.isLeft()) continue;

				const candidateCloneOrErr = NodeFactory.from<NodeLike>(structuredClone(node.metadata));
				if (candidateCloneOrErr.isLeft()) continue;
				const candidateValid = await rules.validateWithHierarchy(
					candidateCloneOrErr.value,
					candidateHierarchy,
				);
				if (candidateValid.isLeft()) {
					if (failures.length < MAX_REPORTED_NODES) {
						const firstReason = candidateValid.value.errors[0]?.message ??
							candidateValid.value.message;
						failures.push(`${node.uuid}: ${firstReason}`);
					} else {
						hasMoreFailures = true;
						break;
					}
				}
			}

			if (hasMoreConflicts || (conflictUuids.length === 0 && hasMoreFailures)) {
				break;
			}
		}

		if (conflictUuids.length > 0) {
			const shown = conflictUuids.join(", ");
			const extra = hasMoreConflicts ? " (and more)" : "";
			return left(
				new BadRequestError(
					`Cannot change extends of '${aspectUuid}': nodes would have an aspect and its ancestor: ${shown}${extra}`,
				),
			);
		}

		if (failures.length > 0) {
			const shown = failures.join("; ");
			const extra = hasMoreFailures ? " (and more)" : "";
			return left(
				new BadRequestError(
					`Cannot change extends of '${aspectUuid}': existing nodes fail validation: ${shown}${extra}`,
				),
			);
		}

		return right(undefined);
	}

	async #validateExistingNodesForLocationConflicts(
		aspectUuid: string,
		newlyLocatedAspects: readonly string[],
		candidateHierarchy: AspectHierarchySnapshot,
	): Promise<Either<AntboxError, void>> {
		if (!this.#findNodesPage) return right(undefined);

		const filter: NodeFilters = [["aspects", "contains-any", [...newlyLocatedAspects]]];
		const conflictUuids: string[] = [];
		let hasMore = false;

		for (let pageToken = 1;; pageToken++) {
			const pageOrErr = await this.#findNodesPage(filter, DRY_RUN_PAGE_SIZE, pageToken);
			if (pageOrErr.isLeft()) {
				return left(pageOrErr.value);
			}
			const nodes = pageOrErr.value;
			if (nodes.length === 0) break;

			for (const node of nodes) {
				if (!Nodes.hasAspects(node) || !node.aspects?.length) continue;
				const locOrErr = candidateHierarchy.effectiveLocationsForAspects(node.aspects);
				if (locOrErr.isLeft()) {
					if (conflictUuids.length < MAX_REPORTED_NODES) {
						conflictUuids.push(`${node.uuid} (${locOrErr.value})`);
					} else {
						hasMore = true;
						break;
					}
				}
			}

			if (hasMore) break;
		}

		if (conflictUuids.length > 0) {
			const shown = conflictUuids.join("; ");
			const extra = hasMore ? " (and more)" : "";
			return left(
				new BadRequestError(
					`Cannot set locations on '${aspectUuid}': existing nodes also carry another aspect with locations: ${shown}${extra}`,
				),
			);
		}

		return right(undefined);
	}

	async deleteAspect(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, void>> {
		// Check admin permission
		if (!this.#isAdmin(ctx)) {
			return left(new ForbiddenError("Only admins can delete aspects"));
		}

		// Cannot delete builtin aspects (currently none, but future-proof)
		if (BUILTIN_ASPECTS.some((a) => a.uuid === uuid)) {
			return left(new BadRequestError("Cannot delete builtin aspects"));
		}

		const hierarchyOrErr = await this.#hierarchy.get();
		if (hierarchyOrErr.isLeft()) {
			return left(hierarchyOrErr.value);
		}
		const children = hierarchyOrErr.value.directChildrenOf(uuid);
		if (children.length > 0) {
			return left(
				new BadRequestError(`Aspect '${uuid}' is extended by: ${children.join(", ")}`),
			);
		}

		const deletedOrErr = await this.configRepo.delete("aspects", uuid);
		if (deletedOrErr.isRight()) {
			this.#hierarchy.invalidate();
		}
		return deletedOrErr;
	}

	async exportAspect(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, File>> {
		const aspectOrErr = await this.getAspect(ctx, uuid);
		if (aspectOrErr.isLeft()) {
			return left(aspectOrErr.value);
		}

		const file = new File(
			[JSON.stringify(aspectOrErr.value, null, 2)],
			`${aspectOrErr.value.uuid}.json`,
			{
				type: "application/json",
			},
		);

		return right(file);
	}

	#isAdmin(ctx: AuthenticationContext): boolean {
		return ctx.principal.groups.includes(ADMINS_GROUP_UUID);
	}
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const setA = new Set(a);
	return b.every((item) => setA.has(item));
}
