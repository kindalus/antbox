import type { AspectData } from "domain/configuration/aspect_data.ts";
import { findUnknownFilterFields } from "./aspect_filters.ts";
import {
	AspectHierarchySnapshot,
	defaultValueViolatesRefinement,
	findBrokenDescendantRefinements,
} from "./aspect_hierarchy.ts";
import {
	parseLocationTemplate,
	validateLocationTemplateAgainstHierarchy,
} from "./location_template.ts";

/**
 * Computes non-blocking warnings for an uploaded aspect.
 * Warnings are surfaced to the caller and logged, never persisted on the aspect record.
 */
export function aspectWarnings(aspect: AspectData, all: readonly AspectData[]): string[] {
	const warnings: string[] = [];

	if (!aspect.description || aspect.description.trim().length === 0) {
		warnings.push(
			`Aspect '${aspect.uuid}' has no description; the RAG agent works better with one`,
		);
	}

	const withSelf = all.some((item) => item.uuid === aspect.uuid)
		? all.map((item) => item.uuid === aspect.uuid ? aspect : item)
		: [...all, aspect];
	const hierarchy = new AspectHierarchySnapshot(withSelf);

	for (const property of aspect.properties) {
		if (property.target === undefined) continue;
		const targets = Array.isArray(property.target) ? property.target : [property.target];
		for (const targetUuid of targets) {
			if (!hierarchy.has(targetUuid)) {
				warnings.push(
					`Property '${aspect.uuid}:${property.name}' targets unknown aspect '${targetUuid}'`,
				);
			}
		}
	}

	// Own property shadowing an inherited property name
	const ancestors = hierarchy.ancestorsOf(aspect.uuid);
	if (ancestors.length > 0) {
		const inheritedByName = new Map<string, string[]>();
		for (const ancestorUuid of ancestors) {
			const ancestor = hierarchy.get(ancestorUuid);
			if (!ancestor) continue;
			for (const prop of ancestor.properties) {
				const list = inheritedByName.get(prop.name) ?? [];
				list.push(`${ancestor.uuid}:${prop.name}`);
				inheritedByName.set(prop.name, list);
			}
		}

		for (const prop of aspect.properties) {
			const shadowed = inheritedByName.get(prop.name);
			if (shadowed?.length) {
				warnings.push(
					`Property '${aspect.uuid}:${prop.name}' has the same name as inherited property ${
						shadowed.join(", ")
					}`,
				);
			}
		}
	}

	// Inherited defaultValue that fails refinements
	for (const entry of hierarchy.effectivePropertiesOf(aspect.uuid)) {
		if (!entry.inherited || !entry.refined) continue;
		const reason = defaultValueViolatesRefinement(entry);
		if (reason) {
			warnings.push(
				`Inherited property '${entry.key}' defaultValue ${
					JSON.stringify(entry.property.defaultValue)
				} fails refinement on '${aspect.uuid}': ${reason}`,
			);
		}
	}

	// Unknown filter keys in filters, validationFilters, and refinements.*.validationFilters
	for (const field of findUnknownFilterFields(aspect.filters, hierarchy)) {
		warnings.push(`Aspect '${aspect.uuid}' filters reference unknown field '${field}'`);
	}

	for (const property of aspect.properties) {
		if (!property.validationFilters?.length) continue;
		for (const field of findUnknownFilterFields(property.validationFilters, hierarchy)) {
			warnings.push(
				`Property '${aspect.uuid}:${property.name}' validationFilters reference unknown field '${field}'`,
			);
		}
	}

	if (aspect.refinements) {
		for (const [key, refinement] of Object.entries(aspect.refinements)) {
			if (!refinement.validationFilters?.length) continue;
			for (const field of findUnknownFilterFields(refinement.validationFilters, hierarchy)) {
				warnings.push(
					`Refinement '${key}' on '${aspect.uuid}' validationFilters reference unknown field '${field}'`,
				);
			}
		}
	}

	if (aspect.locations?.length) {
		for (const rawTemplate of aspect.locations) {
			const parsed = parseLocationTemplate(rawTemplate);
			if (parsed.isLeft()) continue;
			const checked = validateLocationTemplateAgainstHierarchy(
				parsed.value,
				hierarchy,
				aspect.uuid,
			);
			warnings.push(...checked.warnings);
		}
	}

	warnings.push(...findBrokenDescendantRefinements(aspect.uuid, hierarchy));

	return warnings;
}
