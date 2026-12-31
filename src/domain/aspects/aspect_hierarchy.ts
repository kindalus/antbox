import type {
	AspectData,
	AspectLocationPolicy,
	AspectProperty,
	AspectPropertyRefinement,
	AspectValidationListValue,
} from "domain/configuration/aspect_data.ts";
import { areAllFilterGroupsContradictory } from "domain/nodes/filter_contradictions.ts";
import {
	isNodeFilters2D,
	type NodeFilters,
	type NodeFilters1D,
	type NodeFilters2D,
} from "domain/nodes/node_filter.ts";
import { type Either, left, right } from "shared/either.ts";
import {
	parseLocationTemplate,
	validateLocationTemplateAgainstHierarchy,
} from "./location_template.ts";

export interface EffectiveAspectLocations {
	/** Aspect UUID that defines these locations (either the aspect itself or its nearest ancestor). */
	readonly definedBy: string;
	readonly locations: readonly string[];
	readonly locationPolicy: AspectLocationPolicy;
}

export interface EffectiveAspectProperty {
	/** Qualified key: "<definingAspectUuid>:<property.name>" */
	readonly key: string;
	/** Aspect UUID that originally defined this property */
	readonly definedBy: string;
	/** True when inherited from an ancestor rather than defined directly on this aspect */
	readonly inherited: boolean;
	/** True when refined along the inheritance chain (including on this aspect) */
	readonly refined: boolean;
	/** Effective property with accumulated refinements applied */
	readonly property: AspectProperty;
	/** Additional validationRegex patterns from refinements (all must match) */
	readonly extraValidationRegexes: string[];
	/** Additional validationFilters from refinements (all must be satisfied) */
	readonly extraValidationFilters: NodeFilters[];
}

export type PropertyKeyResolution =
	| { readonly status: "own"; readonly key: string; readonly definingAspect: string }
	| {
		readonly status: "inherited";
		readonly key: string;
		readonly definingAspect: string;
		readonly scopeAspects: string[];
	}
	| { readonly status: "ambiguous"; readonly candidates: string[] }
	| { readonly status: "unknown-aspect" }
	| { readonly status: "unknown-property" };

export interface BranchConflict {
	readonly descendant: string;
	readonly ancestor: string;
}

const MAX_COMBINED_FILTER_GROUPS = 64;

/**
 * Pure, immutable snapshot of an aspect inheritance graph.
 * Computes ancestors, descendants, effective properties (with accumulated refinements),
 * inherited key resolution, and same-branch conflicts.
 */
export class AspectHierarchySnapshot {
	readonly #byUuid = new Map<string, AspectData>();
	readonly #directChildren = new Map<string, string[]>();
	readonly #ancestors = new Map<string, string[]>();
	readonly #descendants = new Map<string, string[]>();
	readonly #effectiveProperties = new Map<string, EffectiveAspectProperty[]>();
	readonly #effectivePropertyMaps = new Map<string, Map<string, EffectiveAspectProperty>>();
	readonly #effectiveLocations = new Map<string, EffectiveAspectLocations | undefined>();
	readonly #locationConflicts = new Map<string, string[]>();

	constructor(aspects: readonly AspectData[]) {
		for (const aspect of aspects) {
			this.#byUuid.set(aspect.uuid, aspect);
		}

		for (const aspect of aspects) {
			for (const parentUuid of aspect.extends ?? []) {
				const list = this.#directChildren.get(parentUuid) ?? [];
				list.push(aspect.uuid);
				this.#directChildren.set(parentUuid, list);
			}
		}

		for (const aspect of aspects) {
			this.#ancestors.set(aspect.uuid, this.#computeAncestors(aspect.uuid));
			this.#descendants.set(aspect.uuid, this.#computeDescendants(aspect.uuid));
		}

		for (const aspect of aspects) {
			const effective = this.#computeEffectiveProperties(aspect.uuid);
			this.#effectiveProperties.set(aspect.uuid, effective);
			this.#effectivePropertyMaps.set(
				aspect.uuid,
				new Map(effective.map((entry) => [entry.key, entry])),
			);
		}

		for (const aspect of aspects) {
			this.#computeEffectiveLocations(aspect.uuid, new Set());
		}
	}

	get(uuid: string): AspectData | undefined {
		return this.#byUuid.get(uuid);
	}

	has(uuid: string): boolean {
		return this.#byUuid.has(uuid);
	}

	all(): AspectData[] {
		return [...this.#byUuid.values()];
	}

	directChildrenOf(uuid: string): string[] {
		return [...(this.#directChildren.get(uuid) ?? [])];
	}

	ancestorsOf(uuid: string): string[] {
		return [...(this.#ancestors.get(uuid) ?? [])];
	}

	selfAndAncestorsOf(uuid: string): string[] {
		return [uuid, ...(this.#ancestors.get(uuid) ?? [])];
	}

	descendantsOf(uuid: string): string[] {
		return [...(this.#descendants.get(uuid) ?? [])];
	}

	selfAndDescendantsOf(uuid: string): string[] {
		return [uuid, ...(this.#descendants.get(uuid) ?? [])];
	}

	effectivePropertiesOf(uuid: string): EffectiveAspectProperty[] {
		return this.#effectiveProperties.get(uuid) ?? [];
	}

	effectivePropertyOf(uuid: string, qualifiedKey: string): EffectiveAspectProperty | undefined {
		return this.#effectivePropertyMaps.get(uuid)?.get(qualifiedKey);
	}

	effectiveLocationsOf(uuid: string): EffectiveAspectLocations | undefined {
		return this.#effectiveLocations.get(uuid);
	}

	locationConflictOf(uuid: string): string[] | undefined {
		return this.#locationConflicts.get(uuid);
	}

	/**
	 * Resolves effective locations across all aspects declared on a node.
	 * Returns `left` if two or more declared aspects define effective locations.
	 */
	effectiveLocationsForAspects(
		aspectUuids: readonly string[],
	): Either<string, (EffectiveAspectLocations & { readonly aspectUuid: string }) | undefined> {
		const withLocations: Array<{ aspectUuid: string; locations: EffectiveAspectLocations }> = [];
		for (const uuid of aspectUuids) {
			const loc = this.#effectiveLocations.get(uuid);
			if (loc) {
				withLocations.push({ aspectUuid: uuid, locations: loc });
			}
		}

		if (withLocations.length === 0) {
			return right(undefined);
		}

		if (withLocations.length > 1) {
			return left(
				`Aspects '${withLocations[0].aspectUuid}' and '${
					withLocations[1].aspectUuid
				}' both define locations`,
			);
		}

		return right({
			aspectUuid: withLocations[0].aspectUuid,
			...withLocations[0].locations,
		});
	}

	/**
	 * Effective properties for a node carrying multiple declared aspects.
	 * When two declared aspects share a common ancestor (diamond), refinements on that ancestor's
	 * properties are merged so every constraint from both branches applies.
	 */
	effectivePropertiesForAspects(aspectUuids: readonly string[]): EffectiveAspectProperty[] {
		const merged = new Map<string, EffectiveAspectProperty>();

		for (const uuid of aspectUuids) {
			for (const entry of this.effectivePropertiesOf(uuid)) {
				const existing = merged.get(entry.key);
				if (!existing) {
					merged.set(entry.key, entry);
				} else {
					merged.set(entry.key, mergeEffectiveProperty(existing, entry));
				}
			}
		}

		return [...merged.values()];
	}

	/**
	 * Every `filters` definition that applies to a node with `uuid`: its own filters plus those of
	 * every ancestor.
	 */
	effectiveFiltersOf(uuid: string): Array<{ aspectUuid: string; filters: NodeFilters }> {
		const result: Array<{ aspectUuid: string; filters: NodeFilters }> = [];
		for (const current of this.selfAndAncestorsOf(uuid)) {
			const aspect = this.#byUuid.get(current);
			if (aspect && aspect.filters.length > 0) {
				result.push({ aspectUuid: current, filters: aspect.filters });
			}
		}
		return result;
	}

	/**
	 * Resolves `aspectUuid:propName` against the hierarchy:
	 * - own property -> "own"
	 * - inherited from exactly one ancestor -> "inherited" (with D(aspectUuid) scope)
	 * - inherited from multiple ancestors -> "ambiguous"
	 */
	resolvePropertyKey(aspectUuid: string, propName: string): PropertyKeyResolution {
		const aspect = this.#byUuid.get(aspectUuid);
		if (!aspect) {
			return { status: "unknown-aspect" };
		}

		if (aspect.properties.some((p) => p.name === propName)) {
			return {
				status: "own",
				key: `${aspectUuid}:${propName}`,
				definingAspect: aspectUuid,
			};
		}

		const matchingAncestors: string[] = [];
		for (const ancestorUuid of this.#ancestors.get(aspectUuid) ?? []) {
			const ancestor = this.#byUuid.get(ancestorUuid);
			if (ancestor?.properties.some((p) => p.name === propName)) {
				matchingAncestors.push(ancestorUuid);
			}
		}

		if (matchingAncestors.length === 0) {
			return { status: "unknown-property" };
		}

		if (matchingAncestors.length === 1) {
			const definingAspect = matchingAncestors[0];
			return {
				status: "inherited",
				key: `${definingAspect}:${propName}`,
				definingAspect,
				scopeAspects: this.selfAndDescendantsOf(aspectUuid),
			};
		}

		return {
			status: "ambiguous",
			candidates: matchingAncestors.map((a) => `${a}:${propName}`),
		};
	}

	/**
	 * Returns the first pair `(descendant, ancestor)` if a node's declared `aspects` list contains
	 * both an aspect and one of its ancestors (violating "one aspect per branch").
	 */
	findSameBranchConflict(aspectUuids: readonly string[]): BranchConflict | undefined {
		const declared = new Set(aspectUuids);
		for (const uuid of aspectUuids) {
			for (const ancestor of this.#ancestors.get(uuid) ?? []) {
				if (declared.has(ancestor)) {
					return { descendant: uuid, ancestor };
				}
			}
		}
		return undefined;
	}

	#computeAncestors(startUuid: string): string[] {
		const visited = new Set<string>();
		const ordered: string[] = [];
		const queue = [...(this.#byUuid.get(startUuid)?.extends ?? [])];

		while (queue.length > 0) {
			const current = queue.shift()!;
			if (current === startUuid || visited.has(current)) continue;
			visited.add(current);
			ordered.push(current);
			const aspect = this.#byUuid.get(current);
			if (aspect?.extends) {
				queue.push(...aspect.extends);
			}
		}

		return ordered;
	}

	#computeDescendants(startUuid: string): string[] {
		const visited = new Set<string>();
		const ordered: string[] = [];
		const queue = [...(this.#directChildren.get(startUuid) ?? [])];

		while (queue.length > 0) {
			const current = queue.shift()!;
			if (current === startUuid || visited.has(current)) continue;
			visited.add(current);
			ordered.push(current);
			const children = this.#directChildren.get(current);
			if (children) {
				queue.push(...children);
			}
		}

		return ordered;
	}

	#computeEffectiveProperties(uuid: string): EffectiveAspectProperty[] {
		const aspect = this.#byUuid.get(uuid);
		if (!aspect) return [];

		// Collect own properties first (preserving declaration order).
		const result = new Map<string, EffectiveAspectProperty>();
		for (const property of aspect.properties) {
			const key = `${aspect.uuid}:${property.name}`;
			result.set(key, {
				key,
				definedBy: aspect.uuid,
				inherited: false,
				refined: false,
				property: { ...property },
				extraValidationRegexes: [],
				extraValidationFilters: [],
			});
		}

		// Collect inherited properties from ancestors, deduplicated by qualified key.
		const ancestors = this.#ancestors.get(uuid) ?? [];
		for (const ancestorUuid of ancestors) {
			const ancestor = this.#byUuid.get(ancestorUuid);
			if (!ancestor) continue;

			for (const property of ancestor.properties) {
				const key = `${ancestor.uuid}:${property.name}`;
				if (!result.has(key)) {
					result.set(key, {
						key,
						definedBy: ancestor.uuid,
						inherited: true,
						refined: false,
						property: { ...property },
						extraValidationRegexes: [],
						extraValidationFilters: [],
					});
				}
			}
		}

		// Apply refinements from ancestors (top-down / all ancestors) and then the aspect itself.
		const chain = [...ancestors].reverse();
		chain.push(uuid);

		for (const memberUuid of chain) {
			const member = this.#byUuid.get(memberUuid);
			if (!member?.refinements) continue;

			for (const [key, refinement] of Object.entries(member.refinements)) {
				const existing = result.get(key);
				if (!existing) continue;
				result.set(key, applyRefinement(existing, refinement));
			}
		}

		return [...result.values()];
	}

	#computeEffectiveLocations(
		uuid: string,
		visiting: Set<string>,
	): EffectiveAspectLocations | undefined {
		if (this.#effectiveLocations.has(uuid)) {
			return this.#effectiveLocations.get(uuid);
		}
		if (visiting.has(uuid)) {
			return undefined;
		}

		const aspect = this.#byUuid.get(uuid);
		if (!aspect) return undefined;

		if (aspect.locations?.length) {
			const own: EffectiveAspectLocations = {
				definedBy: aspect.uuid,
				locations: aspect.locations,
				locationPolicy: aspect.locationPolicy ?? "existing",
			};
			this.#effectiveLocations.set(uuid, own);
			return own;
		}

		visiting.add(uuid);
		const inherited: EffectiveAspectLocations[] = [];
		for (const parentUuid of aspect.extends ?? []) {
			const parentLoc = this.#computeEffectiveLocations(parentUuid, visiting);
			if (parentLoc) {
				inherited.push(parentLoc);
			}
		}
		visiting.delete(uuid);

		if (inherited.length === 0) {
			this.#effectiveLocations.set(uuid, undefined);
			return undefined;
		}

		const first = inherited[0];
		const distinctSources = new Set<string>([first.definedBy]);
		let conflict = false;
		for (const other of inherited.slice(1)) {
			distinctSources.add(other.definedBy);
			if (!sameLocations(first, other)) {
				conflict = true;
			}
		}

		if (conflict) {
			this.#locationConflicts.set(uuid, [...distinctSources]);
			this.#effectiveLocations.set(uuid, undefined);
			return undefined;
		}

		this.#effectiveLocations.set(uuid, first);
		return first;
	}
}

function sameLocations(a: EffectiveAspectLocations, b: EffectiveAspectLocations): boolean {
	if (a.locationPolicy !== b.locationPolicy) return false;
	if (a.locations.length !== b.locations.length) return false;
	return a.locations.every((loc, i) => loc === b.locations[i]);
}

function applyRefinement(
	base: EffectiveAspectProperty,
	refinement: AspectPropertyRefinement,
): EffectiveAspectProperty {
	const nextProp: AspectProperty = { ...base.property };
	const extraRegexes = [...base.extraValidationRegexes];
	const extraFilters = [...base.extraValidationFilters];

	if (refinement.required) {
		nextProp.required = true;
	}

	if (refinement.readonly) {
		nextProp.readonly = true;
	}

	if (refinement.validationList !== undefined) {
		if (nextProp.validationList === undefined) {
			nextProp.validationList = [...refinement.validationList];
		} else {
			nextProp.validationList = nextProp.validationList.filter((v) =>
				refinement.validationList!.includes(v)
			);
		}
	}

	if (refinement.validationRegex !== undefined) {
		if (nextProp.validationRegex === undefined) {
			nextProp.validationRegex = refinement.validationRegex;
		} else if (
			nextProp.validationRegex !== refinement.validationRegex &&
			!extraRegexes.includes(refinement.validationRegex)
		) {
			extraRegexes.push(refinement.validationRegex);
		}
	}

	if (refinement.validationFilters !== undefined && refinement.validationFilters.length > 0) {
		if (!nextProp.validationFilters?.length) {
			nextProp.validationFilters = refinement.validationFilters;
		} else {
			extraFilters.push(refinement.validationFilters);
		}
	}

	if (refinement.minItems !== undefined) {
		nextProp.minItems = nextProp.minItems === undefined
			? refinement.minItems
			: Math.max(nextProp.minItems, refinement.minItems);
	}

	if (refinement.maxItems !== undefined) {
		nextProp.maxItems = nextProp.maxItems === undefined
			? refinement.maxItems
			: Math.min(nextProp.maxItems, refinement.maxItems);
	}

	return {
		...base,
		refined: true,
		property: nextProp,
		extraValidationRegexes: extraRegexes,
		extraValidationFilters: extraFilters,
	};
}

function mergeEffectiveProperty(
	a: EffectiveAspectProperty,
	b: EffectiveAspectProperty,
): EffectiveAspectProperty {
	const nextProp: AspectProperty = { ...a.property };
	if (b.property.required) nextProp.required = true;
	if (b.property.readonly) nextProp.readonly = true;

	if (b.property.validationList !== undefined) {
		nextProp.validationList = nextProp.validationList === undefined
			? [...b.property.validationList]
			: nextProp.validationList.filter((v) => b.property.validationList!.includes(v));
	}

	const extraRegexes = [...a.extraValidationRegexes];
	for (
		const pattern of [
			...(b.property.validationRegex ? [b.property.validationRegex] : []),
			...b.extraValidationRegexes,
		]
	) {
		if (nextProp.validationRegex === undefined) {
			nextProp.validationRegex = pattern;
		} else if (nextProp.validationRegex !== pattern && !extraRegexes.includes(pattern)) {
			extraRegexes.push(pattern);
		}
	}

	const extraFilters = [...a.extraValidationFilters];
	for (
		const filters of [
			...(b.property.validationFilters?.length ? [b.property.validationFilters] : []),
			...b.extraValidationFilters,
		]
	) {
		if (!nextProp.validationFilters?.length) {
			nextProp.validationFilters = filters;
		} else {
			extraFilters.push(filters);
		}
	}

	if (b.property.minItems !== undefined) {
		nextProp.minItems = nextProp.minItems === undefined
			? b.property.minItems
			: Math.max(nextProp.minItems, b.property.minItems);
	}

	if (b.property.maxItems !== undefined) {
		nextProp.maxItems = nextProp.maxItems === undefined
			? b.property.maxItems
			: Math.min(nextProp.maxItems, b.property.maxItems);
	}

	return {
		...a,
		refined: a.refined || b.refined,
		property: nextProp,
		extraValidationRegexes: extraRegexes,
		extraValidationFilters: extraFilters,
	};
}

/**
 * Validates `candidate` against `existingAspects` for inheritance rules:
 * - every `extends` parent must exist
 * - no direct or indirect inheritance cycles
 * - every `refinements` key must refer to an inherited property and only tighten constraints
 * - no contradictory accumulated refinements (empty validationList intersection, minItems > maxItems,
 *   validationList failing validationRegex) on `candidate` or its descendants
 * - combined ancestor + child `filters` are not contradictory across all OR groups
 */
export function validateAspectInHierarchy(
	candidate: AspectData,
	existingAspects: readonly AspectData[],
): string[] {
	const errors: string[] = [];
	const byUuid = new Map<string, AspectData>();
	for (const aspect of existingAspects) {
		byUuid.set(aspect.uuid, aspect);
	}

	// 1. Check all extended aspects exist
	for (const parentUuid of candidate.extends ?? []) {
		if (parentUuid === candidate.uuid) {
			errors.push(`Aspect inheritance cycle: ${candidate.uuid} → ${candidate.uuid}`);
			continue;
		}
		if (!byUuid.has(parentUuid)) {
			errors.push(`extends: aspect '${parentUuid}' does not exist`);
		}
	}

	if (errors.length > 0) {
		return errors;
	}

	byUuid.set(candidate.uuid, candidate);

	// 2. Check for cycles starting from candidate
	const cycle = findCycleFrom(candidate.uuid, byUuid);
	if (cycle) {
		errors.push(`Aspect inheritance cycle: ${cycle.join(" → ")}`);
		return errors;
	}

	const snapshot = new AspectHierarchySnapshot([...byUuid.values()]);

	// 3. Validate refinements on candidate
	if (candidate.refinements) {
		const ancestors = new Set(snapshot.ancestorsOf(candidate.uuid));
		const parentEffectiveByKey = new Map<string, EffectiveAspectProperty[]>();

		for (const parentUuid of candidate.extends ?? []) {
			for (const entry of snapshot.effectivePropertiesOf(parentUuid)) {
				const list = parentEffectiveByKey.get(entry.key) ?? [];
				list.push(entry);
				parentEffectiveByKey.set(entry.key, list);
			}
		}

		for (const [key, refinement] of Object.entries(candidate.refinements)) {
			const parentEntries = parentEffectiveByKey.get(key);
			const [ownerUuid] = key.split(":");
			if (!parentEntries?.length || !ancestors.has(ownerUuid)) {
				errors.push(
					`refinements.${key}: '${key}' is not an inherited property of '${candidate.uuid}'`,
				);
				continue;
			}

			const baseProperty = parentEntries[0].property;

			if (refinement.validationList !== undefined) {
				const supportsList = baseProperty.type === "string" ||
					baseProperty.type === "number" ||
					(baseProperty.type === "array" &&
						(baseProperty.arrayType === "string" || baseProperty.arrayType === "number"));
				if (!supportsList) {
					errors.push(
						`refinements.${key}.validationList: validationList is not supported on ${baseProperty.type} properties`,
					);
				} else {
					for (const parentEntry of parentEntries) {
						if (parentEntry.property.validationList !== undefined) {
							const invalidValues = refinement.validationList.filter(
								(v) => !parentEntry.property.validationList!.includes(v),
							);
							if (invalidValues.length > 0) {
								errors.push(
									`refinements.${key}.validationList: values [${
										invalidValues.join(", ")
									}] are not allowed by parent validationList [${
										parentEntry.property.validationList.join(", ")
									}]`,
								);
							}
						}
					}
				}
			}

			if (refinement.validationRegex !== undefined) {
				const supportsRegex = baseProperty.type === "string" ||
					(baseProperty.type === "array" && baseProperty.arrayType === "string");
				if (!supportsRegex) {
					errors.push(
						`refinements.${key}.validationRegex: validationRegex is only allowed on string or array<string> properties`,
					);
				}
			}

			if (refinement.validationFilters !== undefined) {
				const isUuid = baseProperty.type === "uuid" ||
					(baseProperty.type === "array" && baseProperty.arrayType === "uuid");
				if (!isUuid) {
					errors.push(
						`refinements.${key}.validationFilters: validationFilters is only allowed on uuid properties`,
					);
				}
			}

			if (refinement.minItems !== undefined) {
				if (baseProperty.type !== "array") {
					errors.push(
						`refinements.${key}.minItems: minItems is only allowed on array properties`,
					);
				} else {
					for (const parentEntry of parentEntries) {
						const parentMin = parentEntry.property.minItems;
						if (parentMin !== undefined && refinement.minItems < parentMin) {
							errors.push(
								`refinements.${key}.minItems: ${refinement.minItems} cannot loosen parent minItems (${parentMin})`,
							);
						}
					}
				}
			}

			if (refinement.maxItems !== undefined) {
				if (baseProperty.type !== "array") {
					errors.push(
						`refinements.${key}.maxItems: maxItems is only allowed on array properties`,
					);
				} else {
					for (const parentEntry of parentEntries) {
						const parentMax = parentEntry.property.maxItems;
						if (parentMax !== undefined && refinement.maxItems > parentMax) {
							errors.push(
								`refinements.${key}.maxItems: ${refinement.maxItems} cannot loosen parent maxItems (${parentMax})`,
							);
						}
					}
				}
			}
		}
	}

	// 4. Validate accumulated effective constraints & combined filters on candidate and descendants
	for (const affectedUuid of snapshot.selfAndDescendantsOf(candidate.uuid)) {
		const effectiveProps = snapshot.effectivePropertiesOf(affectedUuid);
		for (const entry of effectiveProps) {
			const prop = entry.property;

			if (prop.validationList !== undefined && prop.validationList.length === 0) {
				// Only an error when at least one list in the chain was non-empty (disjoint intersection)
				if (hasNonEmptyValidationListInChain(affectedUuid, entry.key, snapshot)) {
					errors.push(
						`Aspect '${affectedUuid}' has incompatible refinements on '${entry.key}': validationList intersection is empty`,
					);
				}
			}

			if (
				prop.minItems !== undefined && prop.maxItems !== undefined &&
				prop.minItems > prop.maxItems
			) {
				errors.push(
					`Aspect '${affectedUuid}' has incompatible bounds on '${entry.key}': minItems (${prop.minItems}) > maxItems (${prop.maxItems})`,
				);
			}

			if (prop.validationList?.length) {
				const patterns = [
					...(prop.validationRegex ? [prop.validationRegex] : []),
					...entry.extraValidationRegexes,
				];
				for (const pattern of patterns) {
					let regex: RegExp;
					try {
						regex = new RegExp(pattern);
					} catch {
						continue;
					}
					for (const item of prop.validationList) {
						if (typeof item === "string" && !regex.test(item)) {
							errors.push(
								`Aspect '${affectedUuid}' property '${entry.key}': validationList value '${item}' does not match validationRegex '${pattern}'`,
							);
						}
					}
				}
			}
		}

		// Combined filters of affectedUuid + all its ancestors
		const combinedFilters = combineFilterLists(
			snapshot.effectiveFiltersOf(affectedUuid).map((f) => f.filters),
		);
		if (combinedFilters !== undefined) {
			const contradiction = areAllFilterGroupsContradictory(combinedFilters);
			if (contradiction.contradictory) {
				errors.push(
					`Aspect '${affectedUuid}' has filters incompatible with its ancestors: ${
						contradiction.reasons.join("; ")
					}`,
				);
			}
		}

		// Conflicting inherited locations from multiple parents when child has no own locations
		const locationConflict = snapshot.locationConflictOf(affectedUuid);
		if (locationConflict) {
			errors.push(
				`Aspect '${affectedUuid}' inherits conflicting locations from ${
					locationConflict.join(" and ")
				}; define own locations`,
			);
		}

		// Semantic validation of locations templates on affectedUuid
		const affectedAspect = snapshot.get(affectedUuid);
		if (affectedAspect?.locations?.length) {
			for (const rawTemplate of affectedAspect.locations) {
				const parsed = parseLocationTemplate(rawTemplate);
				if (parsed.isLeft()) {
					errors.push(parsed.value);
					continue;
				}
				const checked = validateLocationTemplateAgainstHierarchy(
					parsed.value,
					snapshot,
					affectedUuid,
				);
				errors.push(...checked.errors);
			}
		}
	}

	return errors;
}

function findCycleFrom(
	startUuid: string,
	byUuid: ReadonlyMap<string, AspectData>,
): string[] | undefined {
	const visiting = new Set<string>();
	const visited = new Set<string>();
	const stack: string[] = [];

	function dfs(current: string): string[] | undefined {
		visiting.add(current);
		stack.push(current);

		const aspect = byUuid.get(current);
		for (const parent of aspect?.extends ?? []) {
			if (visiting.has(parent)) {
				const cycleStart = stack.indexOf(parent);
				return [...stack.slice(cycleStart), parent];
			}
			if (!visited.has(parent) && byUuid.has(parent)) {
				const found = dfs(parent);
				if (found) return found;
			}
		}

		stack.pop();
		visiting.delete(current);
		visited.add(current);
		return undefined;
	}

	return dfs(startUuid);
}

function hasNonEmptyValidationListInChain(
	aspectUuid: string,
	key: string,
	snapshot: AspectHierarchySnapshot,
): boolean {
	for (const memberUuid of snapshot.selfAndAncestorsOf(aspectUuid)) {
		const member = snapshot.get(memberUuid);
		if (!member) continue;
		const own = member.properties.find((p) => `${member.uuid}:${p.name}` === key);
		if (own?.validationList && own.validationList.length > 0) return true;
		const ref = member.refinements?.[key];
		if (ref?.validationList && ref.validationList.length > 0) return true;
	}
	return false;
}

function toGroups(filters: NodeFilters): NodeFilters2D {
	if (filters.length === 0) return [];
	return isNodeFilters2D(filters) ? filters : [filters as NodeFilters1D];
}

/**
 * Conjoins multiple NodeFilters (each in DNF) into a single DNF for contradiction checking.
 * Returns undefined if the cartesian product exceeds MAX_COMBINED_FILTER_GROUPS.
 */
function combineFilterLists(lists: readonly NodeFilters[]): NodeFilters2D | undefined {
	let acc: NodeFilters2D = [[]];

	for (const list of lists) {
		const groups = toGroups(list);
		if (groups.length === 0) continue;

		if (acc.length * groups.length > MAX_COMBINED_FILTER_GROUPS) {
			return undefined;
		}

		const next: NodeFilters2D = [];
		for (const leftGroup of acc) {
			for (const rightGroup of groups) {
				next.push([...leftGroup, ...rightGroup]);
			}
		}
		acc = next;
	}

	return acc.every((g) => g.length === 0) ? [] : acc;
}

/**
 * Checks whether a defining aspect's `defaultValue` violates an effective property's constraints
 * (for emitting an upload warning when a refinement invalidates an inherited defaultValue).
 */
export function defaultValueViolatesRefinement(
	entry: EffectiveAspectProperty,
): string | undefined {
	const value = entry.property.defaultValue;
	if (value === undefined) return undefined;

	if (entry.property.validationList !== undefined) {
		if (!entry.property.validationList.includes(value as AspectValidationListValue)) {
			return `not in validationList [${entry.property.validationList.join(", ")}]`;
		}
	}

	if (typeof value === "string") {
		const patterns = [
			...(entry.property.validationRegex ? [entry.property.validationRegex] : []),
			...entry.extraValidationRegexes,
		];
		for (const pattern of patterns) {
			try {
				if (!new RegExp(pattern).test(value)) {
					return `does not match validationRegex '${pattern}'`;
				}
			} catch {
				// Invalid regex is reported elsewhere
			}
		}
	}

	if (Array.isArray(value)) {
		if (entry.property.minItems !== undefined && value.length < entry.property.minItems) {
			return `has ${value.length} items, fewer than minItems (${entry.property.minItems})`;
		}
		if (entry.property.maxItems !== undefined && value.length > entry.property.maxItems) {
			return `has ${value.length} items, more than maxItems (${entry.property.maxItems})`;
		}
	}

	return undefined;
}

/**
 * Checks every descendant of `aspectUuid` for refinements that no longer target a valid inherited
 * property or no longer satisfy tightening/type rules after `aspectUuid` was updated.
 */
export function findBrokenDescendantRefinements(
	aspectUuid: string,
	snapshot: AspectHierarchySnapshot,
): string[] {
	const warnings: string[] = [];

	for (const descUuid of snapshot.descendantsOf(aspectUuid)) {
		const desc = snapshot.get(descUuid);
		if (!desc?.refinements) continue;

		const ancestors = new Set(snapshot.ancestorsOf(descUuid));
		const parentEffectiveByKey = new Map<string, EffectiveAspectProperty[]>();
		for (const parentUuid of desc.extends ?? []) {
			for (const entry of snapshot.effectivePropertiesOf(parentUuid)) {
				const list = parentEffectiveByKey.get(entry.key) ?? [];
				list.push(entry);
				parentEffectiveByKey.set(entry.key, list);
			}
		}

		for (const [key, refinement] of Object.entries(desc.refinements)) {
			const parentEntries = parentEffectiveByKey.get(key);
			const [ownerUuid] = key.split(":");
			if (!parentEntries?.length || !ancestors.has(ownerUuid)) {
				warnings.push(
					`Descendant aspect '${descUuid}' refinement '${key}' no longer targets an inherited property`,
				);
				continue;
			}

			const baseProperty = parentEntries[0].property;

			if (refinement.validationList !== undefined) {
				const supportsList = baseProperty.type === "string" ||
					baseProperty.type === "number" ||
					(baseProperty.type === "array" &&
						(baseProperty.arrayType === "string" || baseProperty.arrayType === "number"));
				if (!supportsList) {
					warnings.push(
						`Descendant aspect '${descUuid}' refinement '${key}' has validationList incompatible with type '${baseProperty.type}'`,
					);
				} else {
					for (const parentEntry of parentEntries) {
						if (parentEntry.property.validationList !== undefined) {
							const invalid = refinement.validationList.filter(
								(v) => !parentEntry.property.validationList!.includes(v),
							);
							if (invalid.length > 0) {
								warnings.push(
									`Descendant aspect '${descUuid}' refinement '${key}' validationList values [${
										invalid.join(", ")
									}] are no longer allowed by parent`,
								);
							}
						}
					}
				}
			}

			if (
				refinement.validationRegex !== undefined &&
				!(baseProperty.type === "string" ||
					(baseProperty.type === "array" && baseProperty.arrayType === "string"))
			) {
				warnings.push(
					`Descendant aspect '${descUuid}' refinement '${key}' has validationRegex incompatible with type '${baseProperty.type}'`,
				);
			}

			if (
				refinement.validationFilters !== undefined &&
				!(baseProperty.type === "uuid" ||
					(baseProperty.type === "array" && baseProperty.arrayType === "uuid"))
			) {
				warnings.push(
					`Descendant aspect '${descUuid}' refinement '${key}' has validationFilters incompatible with type '${baseProperty.type}'`,
				);
			}

			if (refinement.minItems !== undefined) {
				if (baseProperty.type !== "array") {
					warnings.push(
						`Descendant aspect '${descUuid}' refinement '${key}' has minItems incompatible with type '${baseProperty.type}'`,
					);
				} else if (
					parentEntries.some(
						(p) =>
							p.property.minItems !== undefined &&
							refinement.minItems! < p.property.minItems,
					)
				) {
					warnings.push(
						`Descendant aspect '${descUuid}' refinement '${key}' minItems (${refinement.minItems}) loosens parent minItems`,
					);
				}
			}

			if (refinement.maxItems !== undefined) {
				if (baseProperty.type !== "array") {
					warnings.push(
						`Descendant aspect '${descUuid}' refinement '${key}' has maxItems incompatible with type '${baseProperty.type}'`,
					);
				} else if (
					parentEntries.some(
						(p) =>
							p.property.maxItems !== undefined &&
							refinement.maxItems! > p.property.maxItems,
					)
				) {
					warnings.push(
						`Descendant aspect '${descUuid}' refinement '${key}' maxItems (${refinement.maxItems}) loosens parent maxItems`,
					);
				}
			}
		}
	}

	return warnings;
}
