import { NodeAspectRules } from "application/nodes/node_aspect_rules.ts";
import {
	type AspectExportFormat,
	exportAspectsAsOwl,
	exportAspectsAsShacl,
	validateBaseIri,
} from "domain/aspects/aspect_export.ts";
import {
	AspectHierarchySnapshot,
	validateAspectInHierarchy,
} from "domain/aspects/aspect_hierarchy.ts";
import { aspectWarnings } from "domain/aspects/aspect_warnings.ts";
import { parseLocationTemplate } from "domain/aspects/location_template.ts";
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
import { Groups } from "domain/users_groups/groups.ts";
import { Users } from "domain/users_groups/users.ts";
import type { AntboxError } from "shared/antbox_error.ts";
import { BadRequestError, ForbiddenError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { Logger } from "shared/logger.ts";
import { ValidationError } from "shared/validation_error.ts";
import type { AuthenticationContext } from "../security/authentication_context.ts";
import { AspectHierarchy } from "./aspect_hierarchy.ts";

export interface CreateAspectData extends Omit<AspectData, "createdTime" | "modifiedTime"> {}

export type AspectUploadResult = AspectData & { warnings?: string[] };

export interface AspectDraftValidationItem {
	readonly uuid: string;
	readonly errors: string[];
	readonly warnings: string[];
}

export interface AspectDraftValidationResult {
	readonly valid: boolean;
	readonly results: AspectDraftValidationItem[];
}

export interface AspectDraftUploadSuccess {
	readonly ok: true;
	readonly saved: string[];
	readonly warnings: Record<string, string[]>;
}

export interface AspectDraftUploadValidationFailure {
	readonly ok: false;
	readonly kind: "validation";
	readonly results: AspectDraftValidationItem[];
}

export interface AspectDraftUploadPartialFailure {
	readonly ok: false;
	readonly kind: "partial";
	readonly saved: string[];
	readonly failed: { readonly uuid: string; readonly error: string };
	readonly warnings: Record<string, string[]>;
}

export type AspectDraftUploadResult =
	| AspectDraftUploadSuccess
	| AspectDraftUploadValidationFailure
	| AspectDraftUploadPartialFailure;

/**
 * Extracts the accepted aspect fields from a raw JSON payload, stripping undeclared keys and
 * filling default empty arrays for `filters` and `properties`.
 */
export function extractCreateAspectData(
	rawPayload: Record<string, unknown>,
	uuid: string,
): CreateAspectData {
	const raw = rawPayload as Partial<CreateAspectData>;
	return {
		uuid,
		title: raw.title ?? "",
		...(raw.description !== undefined ? { description: raw.description } : {}),
		...(raw.labels !== undefined ? { labels: raw.labels } : {}),
		...(raw.aliases !== undefined ? { aliases: raw.aliases } : {}),
		...(raw.scopeNote !== undefined ? { scopeNote: raw.scopeNote } : {}),
		...(raw.extends !== undefined ? { extends: raw.extends } : {}),
		...(raw.refinements !== undefined ? { refinements: raw.refinements } : {}),
		...(raw.locations !== undefined ? { locations: raw.locations } : {}),
		...(raw.locationPolicy !== undefined ? { locationPolicy: raw.locationPolicy } : {}),
		filters: raw.filters ?? [],
		properties: raw.properties ?? [],
	};
}

export interface AspectsServiceOptions {
	readonly hierarchy?: AspectHierarchy;
	readonly findNodesPage?: (
		filters: NodeFilters,
		pageSize: number,
		pageToken: number,
	) => Promise<Either<AntboxError, NodeLike[]>>;
	readonly countNodes?: (
		ctx: AuthenticationContext,
		filters: NodeFilters,
		hierarchy?: AspectHierarchySnapshot,
	) => Promise<Either<AntboxError, number>>;
	readonly getNode?: (uuid: string) => Promise<Either<NodeNotFoundError, NodeLike>>;
}

const MAX_REPORTED_NODES = 10;
const DRY_RUN_PAGE_SIZE = 200;
const RESERVED_ASPECT_UUID_REGEX = /^--.*--$/;

function isReservedNonBuiltinAspectUuid(uuid: string): boolean {
	return RESERVED_ASPECT_UUID_REGEX.test(uuid) && !BUILTIN_ASPECTS.some((a) => a.uuid === uuid);
}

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
	readonly #countNodes?: (
		ctx: AuthenticationContext,
		filters: NodeFilters,
		hierarchy?: AspectHierarchySnapshot,
	) => Promise<Either<AntboxError, number>>;
	readonly #getNode?: (uuid: string) => Promise<Either<NodeNotFoundError, NodeLike>>;

	constructor(
		private readonly configRepo: ConfigurationRepository,
		options: AspectsServiceOptions = {},
	) {
		this.#hierarchy = options.hierarchy ?? new AspectHierarchy(configRepo, { cache: false });
		this.#findNodesPage = options.findNodesPage;
		this.#countNodes = options.countNodes;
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

		return this.#validateAndSave(ctx, aspectData);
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

	async getHierarchy(): Promise<Either<AntboxError, AspectHierarchySnapshot>> {
		return this.#hierarchy.get();
	}

	/**
	 * Validates a batch of draft aspects without persisting anything.
	 * Drafts overlay existing stored aspects with the same UUID so cross-references (`extends`,
	 * refinements, `target`, `locations`, cycles) within the draft are validated together.
	 * Available to any authenticated (non-anonymous) user.
	 */
	async validateDraft(
		ctx: AuthenticationContext,
		rawDrafts: readonly unknown[],
	): Promise<Either<AntboxError, AspectDraftValidationResult>> {
		if (this.#isAnonymous(ctx)) {
			return left(new ForbiddenError("Anonymous users cannot validate aspect drafts"));
		}

		const preparedOrErr = await this.#prepareDraftValidation(ctx, rawDrafts);
		if (preparedOrErr.isLeft()) {
			return left(preparedOrErr.value);
		}
		return right(preparedOrErr.value.result);
	}

	/**
	 * Validates an entire draft set and, when error-free, saves aspects in topological order
	 * (parents before children). Admins only. Non-atomic: if a save fails midway, stops and
	 * reports which aspects were saved and which one failed.
	 */
	async uploadDraft(
		ctx: AuthenticationContext,
		rawDrafts: readonly unknown[],
	): Promise<Either<AntboxError, AspectDraftUploadResult>> {
		if (!this.#isAdmin(ctx)) {
			return left(new ForbiddenError("Only admins can upload aspects"));
		}

		const preparedOrErr = await this.#prepareDraftValidation(ctx, rawDrafts);
		if (preparedOrErr.isLeft()) {
			return left(preparedOrErr.value);
		}

		const { result, validDrafts } = preparedOrErr.value;
		if (!result.valid) {
			return right({
				ok: false,
				kind: "validation",
				results: result.results,
			});
		}

		const ordered = topologicalSortAspects(validDrafts);
		const warningsByUuid = new Map<string, string[]>(
			result.results
				.filter((r) => r.warnings.length > 0)
				.map((r) => [r.uuid, r.warnings]),
		);

		const saved: string[] = [];
		const warnings: Record<string, string[]> = {};

		for (const item of ordered) {
			const createData = extractCreateAspectData(
				item as unknown as Record<string, unknown>,
				item.uuid,
			);
			const savedOrErr = await this.createAspect(ctx, createData);
			if (savedOrErr.isLeft()) {
				return right({
					ok: false,
					kind: "partial",
					saved,
					failed: { uuid: item.uuid, error: savedOrErr.value.message },
					warnings,
				});
			}
			saved.push(savedOrErr.value.uuid);
			const draftWarnings = warningsByUuid.get(item.uuid);
			if (draftWarnings && draftWarnings.length > 0) {
				warnings[item.uuid] = draftWarnings;
			}
		}

		return right({
			ok: true,
			saved,
			warnings,
		});
	}

	async #prepareDraftValidation(
		ctx: AuthenticationContext,
		rawDrafts: readonly unknown[],
	): Promise<
		Either<
			AntboxError,
			{
				result: AspectDraftValidationResult;
				validDrafts: AspectData[];
				overlayHierarchy: AspectHierarchySnapshot;
			}
		>
	> {
		const existingListOrErr = await this.configRepo.list("aspects");
		if (existingListOrErr.isLeft()) {
			return left(existingListOrErr.value);
		}
		const existingAspects = [...BUILTIN_ASPECTS, ...existingListOrErr.value];
		const now = new Date().toISOString();

		interface ParsedEntry {
			readonly uuid: string;
			readonly errors: string[];
			readonly warnings: string[];
			readonly parsed?: AspectData;
		}

		const entries: ParsedEntry[] = [];
		const seenUuids = new Set<string>();

		for (const raw of rawDrafts) {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
				entries.push({
					uuid: "",
					errors: ["Aspect must be a JSON object"],
					warnings: [],
				});
				continue;
			}

			const record = raw as Record<string, unknown>;
			const rawUuid = typeof record.uuid === "string" ? record.uuid.trim() : "";
			if (!rawUuid) {
				entries.push({
					uuid: "",
					errors: ["uuid: Aspect uuid is required"],
					warnings: [],
				});
				continue;
			}

			if (seenUuids.has(rawUuid)) {
				entries.push({
					uuid: rawUuid,
					errors: [`Duplicate aspect uuid in draft: '${rawUuid}'`],
					warnings: [],
				});
				continue;
			}
			seenUuids.add(rawUuid);

			if (isReservedNonBuiltinAspectUuid(rawUuid)) {
				entries.push({
					uuid: rawUuid,
					errors: ["uuid: Aspect uuid using '--...--' is reserved for builtin aspects"],
					warnings: [],
				});
				continue;
			}

			const extracted = extractCreateAspectData(record, rawUuid);
			const candidateInput: AspectData = {
				...extracted,
				createdTime: now,
				modifiedTime: now,
			};

			const validation = AspectDataSchema.safeParse(candidateInput);
			if (!validation.success) {
				entries.push({
					uuid: rawUuid,
					errors: validation.error.issues.map((issue) =>
						issue.path.length > 0
							? `${issue.path.join(".")}: ${issue.message}`
							: issue.message
					),
					warnings: [],
				});
				continue;
			}

			entries.push({
				uuid: validation.data.uuid,
				errors: [],
				warnings: [],
				parsed: validation.data as AspectData,
			});
		}

		const validDrafts = entries
			.map((e) => e.parsed)
			.filter((a): a is AspectData => a !== undefined);
		const draftUuidSet = new Set(validDrafts.map((a) => a.uuid));
		const overlayAspects: AspectData[] = [
			...existingAspects.filter((a) => !draftUuidSet.has(a.uuid)),
			...validDrafts,
		];

		const currentHierarchy = new AspectHierarchySnapshot(existingAspects);
		const overlayHierarchy = new AspectHierarchySnapshot(overlayAspects);

		for (const entry of entries) {
			if (!entry.parsed) continue;
			const candidate = entry.parsed;

			const hierarchyErrors = validateAspectInHierarchy(candidate, overlayAspects);
			entry.errors.push(...hierarchyErrors);

			if (hierarchyErrors.length === 0 && this.#findNodesPage) {
				const previous = existingAspects.find((a) => a.uuid === candidate.uuid);
				if (previous !== undefined) {
					const extendsChanged = !sameStringSet(
						previous.extends ?? [],
						candidate.extends ?? [],
					);
					const newlyLocatedAspects = overlayHierarchy
						.selfAndDescendantsOf(candidate.uuid)
						.filter(
							(uuid) =>
								currentHierarchy.effectiveLocationsOf(uuid) === undefined &&
								overlayHierarchy.effectiveLocationsOf(uuid) !== undefined,
						);

					if (extendsChanged || newlyLocatedAspects.length > 0) {
						if (!this.#isAdmin(ctx)) {
							entry.warnings.push(
								"Existing-node impact checks are only run for administrators",
							);
						} else {
							if (extendsChanged) {
								const impactOrErr = await this
									.#validateExistingNodesForHierarchyChange(
										candidate.uuid,
										currentHierarchy,
										overlayHierarchy,
									);
								if (impactOrErr.isLeft()) {
									entry.errors.push(impactOrErr.value.message);
								}
							}

							if (newlyLocatedAspects.length > 0) {
								const locImpactOrErr = await this
									.#validateExistingNodesForLocationConflicts(
										candidate.uuid,
										newlyLocatedAspects,
										overlayHierarchy,
									);
								if (locImpactOrErr.isLeft()) {
									entry.errors.push(locImpactOrErr.value.message);
								}
							}
						}
					}
				}
			}

			entry.warnings.push(...aspectWarnings(candidate, overlayAspects));
			if (this.#isAdmin(ctx)) {
				entry.warnings.push(...(await this.#literalAnchorWarnings(candidate)));
			}
			const refileWarning = await this.#anchoredRefileWarning(
				ctx,
				candidate.uuid,
				currentHierarchy,
				overlayHierarchy,
			);
			if (refileWarning) {
				entry.warnings.push(refileWarning);
			}
		}

		const results: AspectDraftValidationItem[] = entries.map((e) => ({
			uuid: e.uuid,
			errors: e.errors,
			warnings: e.warnings,
		}));
		const valid = results.every((r) => r.errors.length === 0);

		return right({
			result: { valid, results },
			validDrafts,
			overlayHierarchy,
		});
	}

	/**
	 * Exports either the stored aspects (when `options.drafts` is omitted) or a validated draft set
	 * as OWL or SHACL in Turtle syntax. Available to any authenticated (non-anonymous) user.
	 */
	async exportOntology(
		ctx: AuthenticationContext,
		format: AspectExportFormat,
		options: { readonly baseIri?: string; readonly drafts?: readonly unknown[] } = {},
	): Promise<Either<AntboxError, string>> {
		if (this.#isAnonymous(ctx)) {
			return left(new ForbiddenError("Anonymous users cannot export aspects"));
		}

		if (options.baseIri !== undefined) {
			const iriError = validateBaseIri(options.baseIri);
			if (iriError) {
				return left(new BadRequestError(iriError));
			}
		}

		let hierarchy: AspectHierarchySnapshot;
		let onlyUuids: string[] | undefined;

		if (options.drafts !== undefined) {
			const preparedOrErr = await this.#prepareDraftValidation(ctx, options.drafts);
			if (preparedOrErr.isLeft()) {
				return left(preparedOrErr.value);
			}
			const { result, validDrafts, overlayHierarchy } = preparedOrErr.value;
			if (!result.valid) {
				const errors = result.results.flatMap((item) =>
					item.errors.map((msg) =>
						new BadRequestError(item.uuid ? `${item.uuid}: ${msg}` : msg)
					)
				);
				return left(ValidationError.from(...errors));
			}
			hierarchy = overlayHierarchy;
			onlyUuids = validDrafts.map((a) => a.uuid);
		} else {
			const hierarchyOrErr = await this.#hierarchy.get();
			if (hierarchyOrErr.isLeft()) {
				return left(hierarchyOrErr.value);
			}
			hierarchy = hierarchyOrErr.value;
		}

		const exportOptions = {
			...(options.baseIri !== undefined ? { baseIri: options.baseIri } : {}),
			...(onlyUuids !== undefined ? { onlyUuids } : {}),
		};

		return right(
			format === "owl"
				? exportAspectsAsOwl(hierarchy, exportOptions)
				: exportAspectsAsShacl(hierarchy, exportOptions),
		);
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

		return this.#validateAndSave(ctx, updatedData);
	}

	/** Saves the schema-parsed aspect, so keys the schema does not declare are never stored. */
	async #validateAndSave(
		ctx: AuthenticationContext,
		data: AspectData,
	): Promise<Either<AntboxError, AspectUploadResult>> {
		if (isReservedNonBuiltinAspectUuid(data.uuid)) {
			return left(
				new BadRequestError(
					"uuid: Aspect uuid using '--...--' is reserved for builtin aspects",
				),
			);
		}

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

		const refileWarning = await this.#anchoredRefileWarning(
			ctx,
			savedOrErr.value.uuid,
			currentHierarchy,
			candidateHierarchy,
		);
		const warnings = [
			...aspectWarnings(savedOrErr.value, allAspects),
			...(await this.#literalAnchorWarnings(savedOrErr.value)),
			...(refileWarning ? [refileWarning] : []),
		];
		for (const warning of warnings) {
			Logger.warn(warning);
		}

		if (warnings.length > 0) {
			return right({ ...savedOrErr.value, warnings });
		}

		return right(savedOrErr.value);
	}

	async #literalAnchorWarnings(aspect: AspectData): Promise<string[]> {
		if (!this.#getNode || !aspect.locations?.length) {
			return [];
		}

		const warnings: string[] = [];
		for (const rawTemplate of aspect.locations) {
			const parsed = parseLocationTemplate(rawTemplate);
			if (parsed.isLeft() || parsed.value.anchor?.kind !== "literal") continue;
			const anchorUuid = parsed.value.anchor.uuid;
			const nodeOrErr = await this.#getNode(anchorUuid);
			if (nodeOrErr.isLeft()) {
				warnings.push(
					`Location '${rawTemplate}': literal anchor folder '${anchorUuid}' does not exist`,
				);
			} else if (!Nodes.isFolder(nodeOrErr.value)) {
				warnings.push(
					`Location '${rawTemplate}': literal anchor '${anchorUuid}' is not a folder`,
				);
			}
		}
		return warnings;
	}

	async #anchoredRefileWarning(
		ctx: AuthenticationContext,
		aspectUuid: string,
		currentHierarchy: AspectHierarchySnapshot,
		candidateHierarchy: AspectHierarchySnapshot,
	): Promise<string | undefined> {
		if (!this.#countNodes) {
			return undefined;
		}

		const nextLoc = candidateHierarchy.effectiveLocationsOf(aspectUuid);
		if (!nextLoc || !hasAnchoredLocation(nextLoc.locations)) {
			return undefined;
		}

		const prevLoc = currentHierarchy.has(aspectUuid)
			? currentHierarchy.effectiveLocationsOf(aspectUuid)
			: undefined;
		const unchanged = prevLoc !== undefined &&
			prevLoc.locationPolicy === nextLoc.locationPolicy &&
			prevLoc.locations.length === nextLoc.locations.length &&
			prevLoc.locations.every((loc, i) => loc === nextLoc.locations[i]);
		if (unchanged) {
			return undefined;
		}

		const allAffected = candidateHierarchy.selfAndDescendantsOf(aspectUuid);
		const affectedAspects = allAffected.filter(
			(uuid) => candidateHierarchy.effectiveLocationsOf(uuid)?.definedBy === nextLoc.definedBy,
		);
		if (affectedAspects.length === 0) {
			return undefined;
		}
		const excludedAspects = allAffected.filter(
			(uuid) => candidateHierarchy.effectiveLocationsOf(uuid)?.definedBy !== nextLoc.definedBy,
		);
		const filters: NodeFilters = excludedAspects.length > 0
			? [
				["aspects", "contains-any", affectedAspects],
				["aspects", "contains-none", excludedAspects],
			]
			: [["aspects", "contains-any", affectedAspects]];
		const countOrErr = await this.#countNodes(
			ctx,
			filters,
			candidateHierarchy,
		);
		if (countOrErr.isLeft() || countOrErr.value === 0) {
			return undefined;
		}

		return `Aspect '${aspectUuid}' has ${countOrErr.value} existing node(s) that may need re-filing after adding or changing an anchored location; run POST /v2/aspects/${aspectUuid}/-/refile (first with dryRun: true)`;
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

	#isAnonymous(ctx: AuthenticationContext): boolean {
		return ctx.principal.email === Users.ANONYMOUS_USER_EMAIL ||
			ctx.principal.groups.includes(Groups.ANONYMOUS_GROUP_UUID);
	}
}

function hasAnchoredLocation(locations: readonly string[]): boolean {
	for (const rawTemplate of locations) {
		const parsed = parseLocationTemplate(rawTemplate);
		if (parsed.isRight() && parsed.value.anchor !== undefined) {
			return true;
		}
	}
	return false;
}

function topologicalSortAspects(aspects: readonly AspectData[]): AspectData[] {
	const byUuid = new Map(aspects.map((a) => [a.uuid, a]));
	const inDegree = new Map<string, number>();
	const children = new Map<string, string[]>();

	for (const aspect of aspects) {
		inDegree.set(aspect.uuid, 0);
		children.set(aspect.uuid, []);
	}

	for (const aspect of aspects) {
		for (const parentUuid of aspect.extends ?? []) {
			if (!byUuid.has(parentUuid)) continue;
			inDegree.set(aspect.uuid, (inDegree.get(aspect.uuid) ?? 0) + 1);
			children.get(parentUuid)!.push(aspect.uuid);
		}
	}

	const queue: string[] = [];
	for (const aspect of aspects) {
		if ((inDegree.get(aspect.uuid) ?? 0) === 0) {
			queue.push(aspect.uuid);
		}
	}

	const ordered: AspectData[] = [];
	while (queue.length > 0) {
		const current = queue.shift()!;
		ordered.push(byUuid.get(current)!);
		for (const child of children.get(current) ?? []) {
			const next = (inDegree.get(child) ?? 1) - 1;
			inDegree.set(child, next);
			if (next === 0) {
				queue.push(child);
			}
		}
	}

	// Fallback for any unexpected cycle (already rejected by validateDraft)
	if (ordered.length < aspects.length) {
		const seen = new Set(ordered.map((a) => a.uuid));
		for (const aspect of aspects) {
			if (!seen.has(aspect.uuid)) ordered.push(aspect);
		}
	}

	return ordered;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const setA = new Set(a);
	return b.every((item) => setA.has(item));
}
