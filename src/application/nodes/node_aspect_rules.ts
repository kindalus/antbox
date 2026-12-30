import { Aspects } from "domain/aspects/aspects.ts";
import type { AspectData, AspectProperty } from "domain/configuration/aspect_data.ts";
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
	constructor(
		private readonly configRepo: ConfigurationRepository,
		private readonly getNode: GetNode,
	) {}

	async validateAndUpdate(node: NodeLike): Promise<Either<ValidationError, void>> {
		if (!Nodes.hasAspects(node)) {
			return right(undefined);
		}

		const aspectsOrErr = await this.#getAspects(node);
		if (aspectsOrErr.isLeft()) {
			return left(aspectsOrErr.value);
		}

		const aspects = aspectsOrErr.value;
		if (!aspects.length) {
			node.update({ aspects: [], properties: {} });
			return right(undefined);
		}

		const currentProperties = node.metadata.properties as NodeProperties;
		const acceptedProperties = {} as NodeProperties;
		const validators = aspects.map(Aspects.specificationFrom);

		for (const aspect of aspects) {
			for (const property of aspect.properties) {
				this.#addProperty(
					acceptedProperties,
					currentProperties,
					property,
					`${aspect.uuid}:${property.name}`,
				);
			}
		}

		node.update({ properties: acceptedProperties });

		// After the update, so ${field} values in validationFilters read every accepted property.
		for (const aspect of aspects) {
			const uuidProperties = aspect.properties.filter((property) =>
				property.type === "uuid" || property.arrayType === "uuid"
			);
			const uuidValidators = uuidProperties.map((property) => {
				const value = acceptedProperties[`${aspect.uuid}:${property.name}`] ??
					property.defaultValue;
				return this.#validateUUIDProperty(property, value, node);
			});
			validators.push(...(await Promise.all(uuidValidators)));
		}
		const errors: AntboxError[] = validators
			.map((validator) => validator.isSatisfiedBy(node))
			.filter((result) => result.isLeft())
			.flatMap((result) => result.value.errors);

		// One lookup of the parent folder serves the @ filters of every aspect.
		const getNode = cachedGetNode(this.getNode);
		for (const aspect of aspects) {
			if ((await filtersSatisfiedBy(aspect.filters, node, getNode)).isLeft()) {
				errors.push(new BadRequestError(`Aspect '${aspect.uuid}' does not apply to node`));
			}
		}

		return errors.length ? left(ValidationError.from(...errors)) : right(undefined);
	}

	async filterReadonly(
		node: NodeLike,
		metadata: Partial<NodeMetadata>,
	): Promise<Partial<NodeMetadata>> {
		if (!metadata.properties || !Nodes.hasAspects(node)) {
			return metadata;
		}

		const aspectsOrErr = await this.#getAspects(node);
		if (aspectsOrErr.isLeft()) {
			return metadata;
		}

		const readonlyProperties = new Map(
			aspectsOrErr.value.flatMap((aspect) =>
				this.#propertiesWithQualifiedNames(aspect)
					.filter((property) => property.readonly)
					.map((property) => [property.name, property] as const)
			),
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
		if (!Nodes.hasAspects(node)) {
			return [];
		}

		const aspectsOrErr = await this.#getAspects(node);
		if (aspectsOrErr.isLeft()) {
			return [];
		}

		return aspectsOrErr.value
			.flatMap((aspect) => this.#propertiesWithQualifiedNames(aspect))
			.filter((property) => property.searchable)
			.map((property) => node.properties[property.name])
			.filter((value) => value !== undefined && value !== null)
			.map((value) => typeof value === "object" ? JSON.stringify(value) : String(value));
	}

	async #getAspects(node: AspectableNode): Promise<Either<ValidationError, AspectData[]>> {
		if (!node.aspects?.length) {
			return right([]);
		}

		const results = await Promise.all(
			node.aspects.map((uuid) => this.configRepo.get("aspects", uuid)),
		);
		const missing = results
			.map((result, index) => result.isLeft() ? node.aspects![index] : undefined)
			.filter((uuid): uuid is string => uuid !== undefined);

		if (missing.length) {
			return left(new ValidationError(`Aspect(s) not found: ${missing.join(", ")}`, []));
		}

		return right(results.map((result) => result.right));
	}

	async #validateUUIDProperty(
		property: AspectProperty,
		values: unknown,
		node: NodeLike,
	): Promise<Specification<NodeLike>> {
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
			for (const result of nodesOrErrs) {
				const refNode = result.right;
				const refAspects = Nodes.hasAspects(refNode) ? (refNode.aspects ?? []) : [];
				if (!targets.some((targetAspect) => refAspects.includes(targetAspect))) {
					errors.push(new PropertyTargetError(property.title, targets, refNode.uuid));
				}
			}
		}

		if (property.validationFilters?.length) {
			// @ conditions read the parent folder of each referenced node; ${field} values read the
			// node being written.
			const filters = resolveSelfReferences(property.validationFilters, node);
			const getNode = cachedGetNode(this.getNode);
			const results = await Promise.all(
				nodesOrErrs.map((result) => filtersSatisfiedBy(filters, result.right, getNode)),
			);
			errors.push(
				...results
					.filter((result) => result.isLeft())
					.flatMap((result) => (result.value as ValidationError).errors),
			);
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
		// An empty string in a non-string property is no value, like null: it falls back to the default.
		const value = Aspects.isEmptyValue(property, current[key])
			? property.defaultValue
			: current[key];
		if (value !== undefined) {
			accepted[key] = value;
		}
	}

	#propertiesWithQualifiedNames(aspect: AspectData): AspectProperty[] {
		return aspect.properties.map((property) => ({
			...property,
			name: `${aspect.uuid}:${property.name}`,
		}));
	}
}
