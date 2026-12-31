import {
	isNodeFilters2D,
	type NodeFilter,
	type NodeFilters,
	type NodeFilters1D,
	type NodeFilters2D,
	selfReferenceField,
} from "domain/nodes/node_filter.ts";
import { type Either, left, right } from "shared/either.ts";
import type { AspectHierarchySnapshot } from "./aspect_hierarchy.ts";

/**
 * Known top-level metadata fields of nodes (plus `fulltext` for search filters).
 * Dotted paths whose root segment is in this set (such as `permissions.group` or
 * `articleProperties.pt.articleFid`) are also accepted.
 */
export const KNOWN_NODE_FIELDS: ReadonlySet<string> = new Set([
	"uuid",
	"fid",
	"title",
	"description",
	"mimetype",
	"parent",
	"createdTime",
	"modifiedTime",
	"owner",
	"tags",
	"locked",
	"lockedBy",
	"unlockAuthorizedGroups",
	"workflowInstanceUuid",
	"workflowState",
	"aspects",
	"properties",
	"related",
	"size",
	"cdnUrl",
	"group",
	"permissions",
	"onCreate",
	"onUpdate",
	"onDelete",
	"onEmbeddingsCreated",
	"onEmbeddingsUpdated",
	"extractProperties",
	"propertiesExtraction",
	"filters",
	"articleProperties",
	"articleAuthor",
	"articleBodyContentType",
	"fulltext",
]);

const UNSATISFIABLE_FILTER: NodeFilter = ["uuid", "in", []];

/**
 * Rewrites `filters` for search execution (`FindService.find`, `find_documents`, smart folders):
 * - validates every filter field against node fields and the aspect hierarchy (rejecting unknown
 *   fields and ambiguous inherited keys)
 * - rewrites inherited aspect keys `X:p` to `A:p` + `aspects contains-any D(X)` (and `@X:p`
 *   correspondingly)
 * - expands `aspects` / `@aspects` operators to include descendants
 */
export function rewriteSearchFilters(
	filters: NodeFilters2D,
	hierarchy: AspectHierarchySnapshot,
): Either<string, NodeFilters2D> {
	return transformFilters(filters, hierarchy, "strict");
}

/**
 * Lenient search rewrite for already-stored smart folders: expands `aspects`/`@aspects` and
 * resolves inherited keys, turning unknown or ambiguous fields into unsatisfiable conditions
 * instead of failing, and returning warnings for logging.
 */
export function rewriteStoredSearchFilters(
	filters: NodeFilters2D,
	hierarchy: AspectHierarchySnapshot,
): { readonly filters: NodeFilters2D; readonly warnings: string[] } {
	const warnings: string[] = [];
	const rewritten = transformFilters(filters, hierarchy, "lenient-search", warnings);
	return {
		filters: rewritten.isRight() ? rewritten.value : filters,
		warnings,
	};
}

/**
 * Lenient rewrite for stored/in-memory filters (aspects, folders, features, workflows,
 * validationFilters): expands `aspects`/`@aspects` and resolves inherited keys without throwing
 * on unknown fields. Ambiguous inherited keys become unsatisfiable.
 */
export function expandAspectHierarchy(
	filters: NodeFilters,
	hierarchy: AspectHierarchySnapshot,
): NodeFilters {
	if (filters.length === 0) return filters;
	const is2D = isNodeFilters2D(filters);
	const groups: NodeFilters2D = is2D ? filters : [filters as NodeFilters1D];
	const transformed = transformFilters(groups, hierarchy, "lenient-memory");
	if (transformed.isLeft()) return filters;
	return is2D ? transformed.value : (transformed.value[0] ?? []);
}

/**
 * Returns every unknown or ambiguous filter field name in `filters`, for emitting upload warnings
 * on stored aspect filters (`filters`, `validationFilters`, `refinements.*.validationFilters`).
 */
export function findUnknownFilterFields(
	filters: NodeFilters,
	hierarchy: AspectHierarchySnapshot,
): string[] {
	if (filters.length === 0) return [];
	const groups: NodeFilters2D = isNodeFilters2D(filters) ? filters : [filters as NodeFilters1D];
	const unknown = new Set<string>();

	for (const group of groups) {
		for (const [field, , value] of group) {
			if (isUnknownOrAmbiguousField(field, hierarchy)) {
				unknown.add(field);
			}
			const selfRef = selfReferenceField(value);
			if (selfRef !== undefined && isUnknownOrAmbiguousField(selfRef, hierarchy)) {
				unknown.add(selfRef);
			}
		}
	}

	return [...unknown];
}

function isUnknownOrAmbiguousField(
	rawField: string,
	hierarchy: AspectHierarchySnapshot,
): boolean {
	const parsed = parseFilterField(rawField);
	if (parsed.kind === "node") {
		return !KNOWN_NODE_FIELDS.has(parsed.rootField);
	}
	const resolution = hierarchy.resolvePropertyKey(parsed.aspectUuid, parsed.propName);
	return resolution.status === "unknown-aspect" ||
		resolution.status === "unknown-property" ||
		resolution.status === "ambiguous";
}

type TransformMode = "strict" | "lenient-search" | "lenient-memory";

function transformFilters(
	groups: NodeFilters2D,
	hierarchy: AspectHierarchySnapshot,
	mode: TransformMode,
	warnings?: string[],
): Either<string, NodeFilters2D> {
	const rewrittenGroups: NodeFilters2D = [];

	for (const group of groups) {
		const nextGroup: NodeFilters1D = [];

		for (const filter of group) {
			const [rawField, operator, value] = filter;
			const parsed = parseFilterField(rawField);

			if (parsed.kind === "node") {
				if (!KNOWN_NODE_FIELDS.has(parsed.rootField)) {
					const message = `Unknown filter field '${rawField}'`;
					if (mode === "strict") {
						return left(message);
					}
					if (mode === "lenient-search") {
						warnings?.push(message);
						nextGroup.push(UNSATISFIABLE_FILTER);
						continue;
					}
				}

				if (parsed.bareField === "aspects") {
					nextGroup.push(...expandAspectsCondition(rawField, operator, value, hierarchy));
				} else {
					nextGroup.push(filter);
				}
				continue;
			}

			// Aspect property field: [prefix@] [properties.] aspectUuid:propName[.subpath]
			const resolution = hierarchy.resolvePropertyKey(parsed.aspectUuid, parsed.propName);
			switch (resolution.status) {
				case "own":
					nextGroup.push(filter);
					break;
				case "inherited": {
					const rewrittenField = `${parsed.isParent ? "@" : ""}${
						parsed.hasPropertiesPrefix ? "properties." : ""
					}${resolution.key}${parsed.subpath}`;
					nextGroup.push([rewrittenField, operator, value]);
					nextGroup.push([
						parsed.isParent ? "@aspects" : "aspects",
						"contains-any",
						resolution.scopeAspects,
					]);
					break;
				}
				case "ambiguous": {
					const message = `Ambiguous field '${parsed.aspectUuid}:${parsed.propName}': use ${
						resolution.candidates.join(" or ")
					}`;
					if (mode === "strict") {
						return left(message);
					}
					if (mode === "lenient-search") {
						warnings?.push(message);
					}
					nextGroup.push(UNSATISFIABLE_FILTER);
					break;
				}
				case "unknown-aspect":
				case "unknown-property": {
					const message = `Unknown filter field '${rawField}'`;
					if (mode === "strict") {
						return left(message);
					}
					if (mode === "lenient-search") {
						warnings?.push(message);
						nextGroup.push(UNSATISFIABLE_FILTER);
						break;
					}
					nextGroup.push(filter);
					break;
				}
			}
		}

		rewrittenGroups.push(nextGroup);
	}

	return right(rewrittenGroups);
}

function expandAspectsCondition(
	field: string,
	operator: NodeFilter[1],
	value: unknown,
	hierarchy: AspectHierarchySnapshot,
): NodeFilter[] {
	if (selfReferenceField(value) !== undefined) {
		return [[field, operator, value]];
	}

	switch (operator) {
		case "contains": {
			if (typeof value !== "string") return [[field, operator, value]];
			const expanded = hierarchy.selfAndDescendantsOf(value);
			if (expanded.length <= 1) return [[field, operator, value]];
			return [[field, "contains-any", expanded]];
		}
		case "not-contains": {
			if (typeof value !== "string") return [[field, operator, value]];
			const expanded = hierarchy.selfAndDescendantsOf(value);
			if (expanded.length <= 1) return [[field, operator, value]];
			return [[field, "contains-none", expanded]];
		}
		case "contains-any":
		case "contains-none": {
			if (!Array.isArray(value)) return [[field, operator, value]];
			const expanded: unknown[] = [];
			const seen = new Set<unknown>();
			for (const item of value) {
				const candidates = typeof item === "string"
					? hierarchy.selfAndDescendantsOf(item)
					: [item];
				for (const candidate of candidates) {
					if (!seen.has(candidate)) {
						seen.add(candidate);
						expanded.push(candidate);
					}
				}
			}
			return [[field, operator, expanded]];
		}
		case "contains-all": {
			if (!Array.isArray(value) || value.length === 0) return [[field, operator, value]];
			const hasAnyExpansion = value.some(
				(item) => typeof item === "string" && hierarchy.selfAndDescendantsOf(item).length > 1,
			);
			if (!hasAnyExpansion) return [[field, operator, value]];
			return value.map((item) => [
				field,
				"contains-any",
				typeof item === "string" ? hierarchy.selfAndDescendantsOf(item) : [item],
			]);
		}
		default:
			return [[field, operator, value]];
	}
}

type ParsedField =
	| {
		readonly kind: "node";
		readonly isParent: boolean;
		readonly bareField: string;
		readonly rootField: string;
	}
	| {
		readonly kind: "aspect";
		readonly isParent: boolean;
		readonly hasPropertiesPrefix: boolean;
		readonly aspectUuid: string;
		readonly propName: string;
		readonly subpath: string;
	};

function parseFilterField(rawField: string): ParsedField {
	const isParent = rawField.startsWith("@");
	const withoutAt = isParent ? rawField.slice(1) : rawField;
	const hasPropertiesPrefix = withoutAt.startsWith("properties.");
	const inner = hasPropertiesPrefix ? withoutAt.slice("properties.".length) : withoutAt;

	const colonIndex = inner.indexOf(":");
	if (colonIndex > 0) {
		const aspectUuid = inner.slice(0, colonIndex);
		const rest = inner.slice(colonIndex + 1);
		const dotIndex = rest.indexOf(".");
		const propName = dotIndex >= 0 ? rest.slice(0, dotIndex) : rest;
		const subpath = dotIndex >= 0 ? rest.slice(dotIndex) : "";
		return {
			kind: "aspect",
			isParent,
			hasPropertiesPrefix,
			aspectUuid,
			propName,
			subpath,
		};
	}

	const rootField = withoutAt.split(".")[0];
	return {
		kind: "node",
		isParent,
		bareField: withoutAt,
		rootField,
	};
}
