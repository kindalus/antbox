import type { AspectData, AspectProperty } from "domain/configuration/aspect_data.ts";
import type { EffectiveAspectProperty } from "./aspect_hierarchy.ts";
import type { AspectableNode } from "domain/node_like.ts";
import type { AntboxError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { ValidationError } from "shared/validation_error.ts";
import { andSpecification, type Specification, specificationFn } from "shared/specification.ts";
import { uuid } from "domain/validation_schemas.ts";
import { z } from "zod";
import {
	PropertyDoesNotMatchRegexError,
	PropertyInvalidRegexError,
	PropertyMaxItemsError,
	PropertyMinItemsError,
	PropertyNotInListError,
	PropertyRequiredError,
	PropertyTypeError,
} from "domain/nodes/property_errors.ts";

export class Aspects {
	static specificationFrom(aspect: AspectData): Specification<AspectableNode> {
		const specs = aspect.properties.map((p: AspectProperty) =>
			Aspects.#propertySpecificationFrom(Aspects.propertyName(aspect, p), p, [])
		);

		return Aspects.#combineSpecs(specs);
	}

	static specificationFromEffective(
		properties: readonly EffectiveAspectProperty[],
	): Specification<AspectableNode> {
		const specs = properties.map((entry) =>
			Aspects.#propertySpecificationFrom(
				entry.key,
				entry.property,
				entry.extraValidationRegexes,
			)
		);

		return Aspects.#combineSpecs(specs);
	}

	static #combineSpecs(
		specs: Specification<AspectableNode>[],
	): Specification<AspectableNode> {
		if (!specs.length) {
			return specificationFn((_n) => right(true));
		}

		if (specs.length === 1) {
			return specs[0];
		}

		const [s1, s2, ...sn] = specs;
		return andSpecification(s1, s2, ...sn);
	}

	static propertyName(aspect: AspectData, property: AspectProperty): string {
		return `${aspect.uuid}:${property.name}`;
	}

	/**
	 * Checks one value against the property's type, array bounds, `validationList` and
	 * `validationRegex`, the rules shared by node values and `defaultValue`. Missing values
	 * (`undefined`, `null`, `""`, and `[]` for arrays) pass; `required` and uuid references are
	 * checked elsewhere.
	 */
	static validateValue(
		property: AspectProperty,
		value: unknown,
		extraValidationRegexes: readonly string[] = [],
	): Either<ValidationError, true> {
		const errors = [
			Aspects.#checkType(property, value),
			Aspects.#checkArrayBounds(property, value),
			Aspects.#checkValidationList(property, value),
			Aspects.#checkValidationRegex(property, value),
			...extraValidationRegexes.map((pattern) =>
				Aspects.#checkValidationRegex({ ...property, validationRegex: pattern }, value)
			),
		].filter((error): error is AntboxError => error !== undefined);

		return errors.length ? left(ValidationError.from(...errors)) : right(true);
	}

	/**
	 * True when the value means "no value" for the property: `undefined`, `null`, an empty string
	 * in a property whose type is not `string`, or an empty array `[]` in an `array` property.
	 */
	static isEmptyValue(property: AspectProperty, value: unknown): boolean {
		return value === undefined || value === null ||
			(value === "" && property.type !== "string") ||
			(property.type === "array" && Array.isArray(value) && value.length === 0);
	}

	/** The reason a `validationRegex` does not compile as a JavaScript RegExp, if it does not. */
	static regexError(pattern: string): string | undefined {
		try {
			new RegExp(pattern);
			return undefined;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}

	static #propertySpecificationFrom(
		qualifiedName: string,
		property: AspectProperty,
		extraValidationRegexes: readonly string[],
	): Specification<AspectableNode> {
		return specificationFn((n) => {
			const value = n.properties[qualifiedName];
			if (property.required && Aspects.#isMissingValue(property, value)) {
				return left(ValidationError.from(new PropertyRequiredError(property.title)));
			}

			return Aspects.validateValue(property, value, extraValidationRegexes);
		});
	}

	static #checkType(property: AspectProperty, value: unknown): AntboxError | undefined {
		if (Aspects.#isMissingValue(property, value)) {
			return undefined;
		}

		const vtype = typeof value;
		const ptype = property.type;

		if (ptype === "string" || ptype === "boolean" || ptype === "number") {
			return ptype === vtype ? undefined : new PropertyTypeError(property.title, ptype, vtype);
		}

		const schema = Aspects.#typeSchema(property);
		if (!schema || schema.safeParse(value).success) {
			return undefined;
		}

		return new PropertyTypeError(
			property.title,
			ptype === "array" ? `${property.arrayType ?? "unknown"}[]` : ptype,
			vtype,
		);
	}

	static #typeSchema(property: AspectProperty): z.ZodType | undefined {
		const item = property.arrayType === "uuid"
			? uuid()
			: property.arrayType === "string"
			? z.string()
			: property.arrayType === "number"
			? z.number()
			: z.unknown();
		return property.type === "uuid"
			? uuid()
			: property.type === "array"
			? z.array(item)
			: property.type === "date"
			? z.union([z.iso.date(), z.iso.datetime({ offset: true, local: true })])
			: property.type === "object"
			? z.record(z.string(), z.json())
			: undefined;
	}

	static #checkArrayBounds(property: AspectProperty, value: unknown): AntboxError | undefined {
		if (property.type !== "array" || !Array.isArray(value) || value.length === 0) {
			return undefined;
		}

		if (property.minItems !== undefined && value.length < property.minItems) {
			return new PropertyMinItemsError(property.title, property.minItems, value.length);
		}

		if (property.maxItems !== undefined && value.length > property.maxItems) {
			return new PropertyMaxItemsError(property.title, property.maxItems, value.length);
		}

		return undefined;
	}

	static #checkValidationList(property: AspectProperty, value: unknown): AntboxError | undefined {
		if (
			!property.validationList || !Aspects.#supportsValidationList(property) ||
			Aspects.#isMissingValue(property, value)
		) {
			return undefined;
		}

		const list = property.validationList;
		const values = Array.isArray(value) ? value : [value];

		for (const v of values) {
			// Type validation reports incompatible values without invoking user-defined coercion.
			if (typeof v !== "string" && typeof v !== "number") continue;
			if (!list.includes(v as string | number)) {
				return new PropertyNotInListError(property.title, list, v);
			}
		}

		return undefined;
	}

	static #checkValidationRegex(property: AspectProperty, value: unknown): AntboxError | undefined {
		if (
			!property.validationRegex ||
			!(property.type === "string" ||
				(property.type === "array" && property.arrayType === "string")) ||
			Aspects.#isMissingValue(property, value)
		) {
			return undefined;
		}

		// Aspects saved before uploads checked the pattern may hold one that does not compile.
		const regexError = Aspects.regexError(property.validationRegex);
		if (regexError) {
			return new PropertyInvalidRegexError(property.title, property.validationRegex, regexError);
		}

		const regex = new RegExp(property.validationRegex);
		const values = Array.isArray(value) ? value : [value];
		for (const v of values) {
			if (typeof v !== "string") continue;
			if (!regex.test(v)) {
				return new PropertyDoesNotMatchRegexError(property.title, property.validationRegex, v);
			}
		}

		return undefined;
	}

	static #supportsValidationList(property: AspectProperty): boolean {
		return property.type === "string" || property.type === "number" ||
			(property.type === "array" && property.arrayType === "string");
	}

	static #isMissingValue(property: AspectProperty, value: unknown): boolean {
		return value === undefined || value === null || value === "" ||
			(property.type === "array" && Array.isArray(value) && value.length === 0);
	}

	private constructor() {}
}
