import { AspectHierarchy } from "application/aspects/aspect_hierarchy.ts";
import {
	type AspectHierarchySnapshot,
	type EffectiveAspectProperty,
} from "domain/aspects/aspect_hierarchy.ts";
import { Aspects } from "domain/aspects/aspects.ts";
import type { AspectProperty } from "domain/configuration/aspect_data.ts";
import type { ConfigurationRepository } from "domain/configuration/configuration_repository.ts";
import type { AspectableNode, NodeLike } from "domain/node_like.ts";
import type { NodeMetadata } from "domain/nodes/node_metadata.ts";
import type { NodeNotFoundError } from "domain/nodes/node_not_found_error.ts";
import type { NodeProperties } from "domain/nodes/node_properties.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { resolveSelfReferences } from "domain/nodes_filters.ts";
import { cachedGetNode, filtersSatisfiedBy } from "./parent_filters.ts";
import { type AntboxError, BadRequestError } from "shared/antbox_error.ts";
import type { Either } from "shared/either.ts";
import { left, right } from "shared/either.ts";
import { Logger } from "shared/logger.ts";
import { type Specification, specificationFn } from "shared/specification.ts";
import { ValidationError } from "shared/validation_error.ts";
import { uuid } from "domain/validation_schemas.ts";
import { PropertyTargetError, PropertyTypeError } from "domain/nodes/property_errors.ts";
import { z } from "zod";

type GetNode = (uuid: string) => Promise<Either<NodeNotFoundError, NodeLike>>;

export class NodeAspectRules {
	readonly #hierarchy: AspectHierarchy;

	constructor(
		configRepo: ConfigurationRepository,
		private readonly getNode: GetNode,
		hierarchy?: AspectHierarchy,
	) {
		this.#hierarchy = hierarchy ?? new AspectHierarchy(configRepo, { cache: false });
	}

	async validateAndUpdate(node: NodeLike): Promise<Either<ValidationError, void>> {
		if (!Nodes.hasAspects(node)) {
			return right(undefined);
		}

		const hierarchyOrErr = await this.#hierarchy.get();
		if (hierarchyOrErr.isLeft()) {
			return left(ValidationError.from(hierarchyOrErr.value));
		}
		return this.validateWithHierarchy(node, hierarchyOrErr.value);
	}

	/**
	 * Validates and normalizes `node` against a specific `AspectHierarchySnapshot`.
	 * Also used by AspectsService for dry-run validation when `extends` changes.
	 */
	async validateWithHierarchy(
		node: NodeLike,
		hierarchy: AspectHierarchySnapshot,
	): Promise<Either<ValidationError, void>> {
		if (!Nodes.hasAspects(node)) {
			return right(undefined);
		}

		const declaredAspects = node.aspects ?? [];
		if (!declaredAspects.length) {
			node.update({ aspects: [], properties: {} });
			return right(undefined);
		}

		const missing = declaredAspects.filter((aspectUuid) => !hierarchy.has(aspectUuid));
		if (missing.length) {
			return left(new ValidationError(`Aspect(s) not found: ${missing.join(", ")}`, []));
		}

		const branchConflict = hierarchy.findSameBranchConflict(declaredAspects);
		if (branchConflict) {
			return left(
				ValidationError.from(
					new BadRequestError(
						`Aspects '${branchConflict.descendant}' and '${branchConflict.ancestor}' are in the same branch: keep only '${branchConflict.descendant}'`,
					),
				),
			);
		}

		const locationsConflict = hierarchy.effectiveLocationsForAspects(declaredAspects);
		if (locationsConflict.isLeft()) {
			return left(ValidationError.from(new BadRequestError(locationsConflict.value)));
		}

		const effectiveProperties = hierarchy.effectivePropertiesForAspects(declaredAspects);
		const currentProperties = node.metadata.properties as NodeProperties;
		const acceptedProperties = {} as NodeProperties;

		for (const entry of effectiveProperties) {
			this.#addProperty(acceptedProperties, currentProperties, entry.property, entry.key);
		}

		node.update({ properties: acceptedProperties });

		const validators: Specification<AspectableNode>[] = [
			Aspects.specificationFromEffective(effectiveProperties),
		];

		// After the update, so ${field} values in validationFilters read every accepted property.
		const uuidEntries = effectiveProperties.filter(
			(entry) =>
				entry.property.type === "uuid" ||
				(entry.property.type === "array" && entry.property.arrayType === "uuid"),
		);
		const uuidValidators = uuidEntries.map((entry) => {
			const value = acceptedProperties[entry.key] ?? entry.property.defaultValue;
			return this.#validateUUIDProperty(entry, value, node, hierarchy);
		});
		validators.push(...(await Promise.all(uuidValidators)));

		const errors: AntboxError[] = validators
			.map((validator) => validator.isSatisfiedBy(node))
			.filter((result) => result.isLeft())
			.flatMap((result) => result.value.errors);

		// One lookup of the parent folder serves the @ filters of every aspect and its ancestors.
		const getNode = cachedGetNode(this.getNode);
		const checkedFilterAspects = new Set<string>();
		for (const aspectUuid of declaredAspects) {
			for (
				const { aspectUuid: filterOwner, filters } of hierarchy.effectiveFiltersOf(aspectUuid)
			) {
				if (checkedFilterAspects.has(filterOwner)) continue;
				checkedFilterAspects.add(filterOwner);

				if ((await filtersSatisfiedBy(filters, node, getNode, hierarchy)).isLeft()) {
					errors.push(new BadRequestError(`Aspect '${filterOwner}' does not apply to node`));
				}
			}
		}

		return errors.length ? left(ValidationError.from(...errors)) : right(undefined);
	}

	async filterReadonly(
		node: NodeLike,
		metadata: Partial<NodeMetadata>,
	): Promise<Partial<NodeMetadata>> {
		if (!metadata.properties || !Nodes.hasAspects(node) || !node.aspects?.length) {
			return metadata;
		}

		const hierarchyOrErr = await this.#hierarchy.get();
		if (hierarchyOrErr.isLeft()) {
			Logger.error("Failed to load aspect hierarchy for readonly check:", hierarchyOrErr.value);
			return metadata;
		}
		const hierarchy = hierarchyOrErr.value;
		if (node.aspects.some((aspectUuid) => !hierarchy.has(aspectUuid))) {
			return metadata;
		}

		const effective = hierarchy.effectivePropertiesForAspects(node.aspects);
		const readonlyProperties = new Map(
			effective
				.filter((entry) => entry.property.readonly)
				.map((entry) => [entry.key, entry.property] as const),
		);
		const currentProperties = (node as AspectableNode).properties || {};
		// Readonly is write-once: a stored value wins, but a property without one can still be set.
		const safeProperties = Object.fromEntries(
			Object.entries(metadata.properties).map(([key, value]) => {
				const property = readonlyProperties.get(key);
				const stored = currentProperties[key];
				return [key, property && !Aspects.isEmptyValue(property, stored) ? stored : value];
			}),
		);

		return { ...metadata, properties: safeProperties };
	}

	async searchableValues(node: NodeLike): Promise<string[]> {
		if (!Nodes.hasAspects(node) || !node.aspects?.length) {
			return [];
		}

		const hierarchyOrErr = await this.#hierarchy.get();
		if (hierarchyOrErr.isLeft()) {
			Logger.error(
				"Failed to load aspect hierarchy for searchable values:",
				hierarchyOrErr.value,
			);
			return [];
		}
		const hierarchy = hierarchyOrErr.value;
		const effective = hierarchy.effectivePropertiesForAspects(
			node.aspects.filter((aspectUuid) => hierarchy.has(aspectUuid)),
		);

		return effective
			.filter((entry) => entry.property.searchable)
			.map((entry) => node.properties[entry.key])
			.filter((value) => value !== undefined && value !== null)
			.map((value) => typeof value === "object" ? JSON.stringify(value) : String(value));
	}

	async #validateUUIDProperty(
		entry: EffectiveAspectProperty,
		values: unknown,
		node: NodeLike,
		hierarchy: AspectHierarchySnapshot,
	): Promise<Specification<NodeLike>> {
		const property = entry.property;
		if (property.type !== "uuid" && property.arrayType !== "uuid") {
			Logger.warn(
				`Property ${property.name} is not of type 'uuid' or 'array of uuid'. Skipping UUID validation.`,
			);
			return specificationFn(() => right(true));
		}

		if (Aspects.isEmptyValue(property, values)) {
			return specificationFn(() => right(true));
		}
		const schema = property.type === "uuid" ? uuid() : z.array(uuid());
		const parsed = schema.safeParse(values);
		if (!parsed.success) {
			return specificationFn(() =>
				left(ValidationError.from(
					new PropertyTypeError(
						property.title,
						property.type === "uuid" ? "uuid" : "uuid[]",
						typeof values,
					),
				))
			);
		}

		const nodesOrErrs = await Promise.all(
			(Array.isArray(parsed.data) ? parsed.data : [parsed.data]).map((uuid) =>
				this.getNode(uuid)
			),
		);
		const missing = nodesOrErrs.filter((result) => result.isLeft());
		if (missing.length) {
			const errors = missing.map((result) => result.value as AntboxError);
			return specificationFn(() => left(ValidationError.from(...errors)));
		}

		const errors: AntboxError[] = [];

		if (property.target !== undefined) {
			const targets = Array.isArray(property.target) ? property.target : [property.target];
			const allowedAspects = new Set(
				targets.flatMap((targetAspect) => hierarchy.selfAndDescendantsOf(targetAspect)),
			);
			for (const result of nodesOrErrs) {
				const refNode = result.right;
				const refAspects = Nodes.hasAspects(refNode) ? (refNode.aspects ?? []) : [];
				if (!refAspects.some((aspectUuid) => allowedAspects.has(aspectUuid))) {
					errors.push(new PropertyTargetError(property.title, targets, refNode.uuid));
				}
			}
		}

		const filterLists = [
			...(property.validationFilters?.length ? [property.validationFilters] : []),
			...entry.extraValidationFilters.filter((f) => f.length > 0),
		];
		if (filterLists.length) {
			// @ conditions read the parent folder of each referenced node; ${field} values read the
			// node being written (with inherited keys resolved via hierarchy).
			const getNode = cachedGetNode(this.getNode);
			for (const rawFilters of filterLists) {
				const filters = resolveSelfReferences(rawFilters, node, hierarchy);
				const results = await Promise.all(
					nodesOrErrs.map((result) =>
						filtersSatisfiedBy(filters, result.right, getNode, hierarchy, false)
					),
				);
				errors.push(
					...results
						.filter((result) => result.isLeft())
						.flatMap((result) => (result.value as ValidationError).errors),
				);
			}
		}

		if (errors.length) {
			return specificationFn(() => left(ValidationError.from(...errors)));
		}

		return specificationFn(() => right(true));
	}

	#addProperty(
		accepted: NodeProperties,
		current: NodeProperties,
		property: AspectProperty,
		key: string,
	): void {
		// An empty string in a non-string property (or [] in an array property) is no value, like null.
		const value = Aspects.isEmptyValue(property, current[key])
			? property.defaultValue
			: current[key];
		if (value !== undefined) {
			accepted[key] = value;
		}
	}
}
