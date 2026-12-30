import { describe, it } from "bdd";
import { expect } from "expect";
import { Aspects } from "./aspects.ts";
import type { AspectData, AspectProperty } from "domain/configuration/aspect_data.ts";
import { ValidationError } from "shared/validation_error.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import type { AspectableNode } from "domain/node_like.ts";
import { FileNode } from "domain/nodes/file_node.ts";
import { UuidGenerator } from "shared/uuid_generator.ts";

// Helper function to create a mock AspectData
function createMockAspectData(properties: AspectProperty[] = []): AspectData {
	const now = new Date().toISOString();
	return {
		uuid: UuidGenerator.generate(),
		title: "Test Aspect",
		description: "Test aspect for testing",
		filters: [],
		properties: properties,
		createdTime: now,
		modifiedTime: now,
	};
}

// Helper function to create a mock AspectableNode
function createMockAspectableNode(
	properties: Record<string, unknown> = {},
): AspectableNode {
	const result = FileNode.create({
		title: "Mock Node",
		mimetype: "application/json",
		parent: Nodes.ROOT_FOLDER_UUID,
		owner: "test@example.com",
		properties: properties,
	});

	if (result.isLeft()) {
		throw new Error("Failed to create mock AspectableNode");
	}

	return result.right;
}

describe("Aspects", () => {
	describe("propertyName", () => {
		it("should generate correct property name format", () => {
			const property: AspectProperty = {
				name: "test-property",
				title: "Test Property",
				type: "string",
			};

			const aspect = createMockAspectData([property]);
			const propertyName = Aspects.propertyName(aspect, property);

			expect(propertyName).toBe(`${aspect.uuid}:test-property`);
		});

		it("should handle different property names", () => {
			const properties: AspectProperty[] = [
				{ name: "simple-name", title: "Simple", type: "string" },
				{ name: "complex-property-name", title: "Complex", type: "number" },
				{ name: "uuid-prop", title: "UUID", type: "uuid" },
			];

			const aspect = createMockAspectData(properties);

			expect(Aspects.propertyName(aspect, properties[0])).toBe(
				`${aspect.uuid}:simple-name`,
			);
			expect(Aspects.propertyName(aspect, properties[1])).toBe(
				`${aspect.uuid}:complex-property-name`,
			);
			expect(Aspects.propertyName(aspect, properties[2])).toBe(
				`${aspect.uuid}:uuid-prop`,
			);
		});
	});

	describe("specificationFrom", () => {
		it("validates ISO dates and timestamps and JSON object properties", () => {
			for (
				const [type, valid, invalid] of [
					["date", [
						"2024-02-29",
						"2026-10-22T12:30",
						"2026-10-22T12:30:00Z",
						"2026-10-22T12:30:00+01:00",
					], ["not-a-date", "2", "2026-02-29", "2026-04-31", 42, new Date()]],
					["object", [{}, { nested: [null, 42, true, { value: "text" }] }], [
						42,
						[],
						"text",
						new Date(),
						{ value: undefined },
						{ value: () => "text" },
					]],
				] as const
			) {
				const property: AspectProperty = { name: "value", title: "Value", type };
				const aspect = createMockAspectData([property]);
				const spec = Aspects.specificationFrom(aspect);
				const check = (value: unknown) =>
					spec.isSatisfiedBy(createMockAspectableNode({
						[Aspects.propertyName(aspect, property)]: value,
					}));
				for (const value of valid) expect(check(value).isRight()).toBe(true);
				for (const value of invalid) expect(check(value).isLeft()).toBe(true);
				for (const value of [undefined, null, ""]) expect(check(value).isRight()).toBe(true);
			}
		});

		it("reports invalid string values without coercing objects during list or regex checks", () => {
			const value = { toString: null, valueOf: null };
			for (
				const constraint of [{ validationList: ["allowed"] }, { validationRegex: "^allowed$" }]
			) {
				const property: AspectProperty = {
					name: "value",
					title: "Value",
					type: "string",
					...constraint,
				};
				const aspect = createMockAspectData([property]);
				const node = createMockAspectableNode({
					[Aspects.propertyName(aspect, property)]: value,
				});
				expect(Aspects.specificationFrom(aspect).isSatisfiedBy(node).isLeft()).toBe(true);
			}
		});

		it("validates array containers, element types, and UUID shapes", () => {
			for (
				const [type, arrayType, valid, invalid] of [
					["array", "string", ["text"], ["scalar", [42], {}]],
					["array", "number", [1, 2], [42, ["text"], [NaN]]],
					["array", "uuid", ["node-1234"], ["node-1234", [42], ["bad/id"]]],
					["array", undefined, [1, "text"], [42, "scalar", {}]],
					["uuid", undefined, "node-1234", [42, [], "bad/id"]],
				] as const
			) {
				const property: AspectProperty = { name: "value", title: "Value", type, arrayType };
				const aspect = createMockAspectData([property]);
				const spec = Aspects.specificationFrom(aspect);
				const check = (value: unknown) =>
					spec.isSatisfiedBy(createMockAspectableNode({
						[Aspects.propertyName(aspect, property)]: value,
					}));
				expect(check(valid).isRight()).toBe(true);
				for (const value of invalid) expect(check(value).isLeft()).toBe(true);
				for (const value of [undefined, null, ""]) expect(check(value).isRight()).toBe(true);
			}
		});

		it("should return always-true specification for aspect with no properties", () => {
			const aspect = createMockAspectData([]);
			const specification = Aspects.specificationFrom(aspect);

			const node = createMockAspectableNode();
			const result = specification.isSatisfiedBy(node);

			expect(result.isRight(), (result.value as ValidationError).message).toBe(
				true,
			);
		});

		it("should create specification for single property", () => {
			const property: AspectProperty = {
				name: "test_prop",
				title: "Test Property",
				type: "string",
				required: false,
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);

			const node = createMockAspectableNode();
			const result = specification.isSatisfiedBy(node);

			expect(result.isRight(), (result.value as ValidationError).message).toBe(
				true,
			);
		});

		it("should create specification for multiple properties", () => {
			const properties: AspectProperty[] = [
				{ name: "prop1", title: "Property 1", type: "string", required: false },
				{ name: "prop2", title: "Property 2", type: "number", required: false },
			];

			const aspect = createMockAspectData(properties);
			const specification = Aspects.specificationFrom(aspect);

			const node = createMockAspectableNode();
			const result = specification.isSatisfiedBy(node);

			expect(result.isRight(), (result.value as ValidationError).message).toBe(
				true,
			);
		});

		it("should validate required properties", () => {
			const property: AspectProperty = {
				name: "required-prop",
				title: "Required Property",
				type: "string",
				required: true,
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			// Test with missing required property
			const nodeWithoutProperty = createMockAspectableNode({});
			const resultWithoutProperty = specification.isSatisfiedBy(
				nodeWithoutProperty,
			);

			expect(resultWithoutProperty.isLeft()).toBe(true);
			expect(resultWithoutProperty.value).toBeInstanceOf(ValidationError);

			// Test with present required property
			const nodeWithProperty = createMockAspectableNode({
				[propertyName]: "test value",
			});
			const resultWithProperty = specification.isSatisfiedBy(nodeWithProperty);

			expect(resultWithProperty.isRight()).toBe(true);
		});

		it("should handle false boolean values for required properties", () => {
			const property: AspectProperty = {
				name: "bool-prop",
				title: "Boolean Property",
				type: "boolean",
				required: true,
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			// Test with false boolean value (should be valid for required property)
			const nodeWithFalse = createMockAspectableNode({
				[propertyName]: false,
			});
			const result = specification.isSatisfiedBy(nodeWithFalse);

			expect(result.isRight(), (result.value as ValidationError).message).toBe(
				true,
			);
		});

		it("should handle zero values for required number properties", () => {
			const property: AspectProperty = {
				name: "number-prop",
				title: "Number Property",
				type: "number",
				required: true,
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			const nodeWithZero = createMockAspectableNode({
				[propertyName]: 0,
			});
			const result = specification.isSatisfiedBy(nodeWithZero);

			expect(result.isRight(), (result.value as ValidationError).message).toBe(true);
		});

		it("should validate string property types", () => {
			const property: AspectProperty = {
				name: "string-prop",
				title: "String Property",
				type: "string",
				required: false,
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			// Test with correct string type
			const nodeWithString = createMockAspectableNode({
				[propertyName]: "test string",
			});
			const stringResult = specification.isSatisfiedBy(nodeWithString);

			expect(stringResult.isRight()).toBe(true);

			// Test with incorrect type
			const nodeWithNumber = createMockAspectableNode({
				[propertyName]: 123,
			});
			const numberResult = specification.isSatisfiedBy(nodeWithNumber);

			expect(numberResult.isLeft()).toBe(true);
			expect(numberResult.value).toBeInstanceOf(ValidationError);
		});

		it("should validate number property types", () => {
			const property: AspectProperty = {
				name: "number-prop",
				title: "Number Property",
				type: "number",
				required: false,
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			// Test with correct number type
			const nodeWithNumber = createMockAspectableNode({
				[propertyName]: 42,
			});
			const numberResult = specification.isSatisfiedBy(nodeWithNumber);

			expect(numberResult.isRight()).toBe(true);

			// Test with incorrect type
			const nodeWithString = createMockAspectableNode({
				[propertyName]: "not a number",
			});
			const stringResult = specification.isSatisfiedBy(nodeWithString);

			expect(stringResult.isLeft()).toBe(true);
			expect(stringResult.value).toBeInstanceOf(ValidationError);
		});

		it("should validate boolean property types", () => {
			const property: AspectProperty = {
				name: "bool-prop",
				title: "Boolean Property",
				type: "boolean",
				required: false,
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			// Test with correct boolean type
			const nodeWithBoolean = createMockAspectableNode({
				[propertyName]: true,
			});
			const booleanResult = specification.isSatisfiedBy(nodeWithBoolean);

			expect(booleanResult.isRight()).toBe(true);

			// Test with false boolean
			const nodeWithFalse = createMockAspectableNode({
				[propertyName]: false,
			});
			const falseResult = specification.isSatisfiedBy(nodeWithFalse);

			expect(falseResult.isRight()).toBe(true);

			// Test with incorrect type
			const nodeWithString = createMockAspectableNode({
				[propertyName]: "not a boolean",
			});
			const stringResult = specification.isSatisfiedBy(nodeWithString);

			expect(stringResult.isLeft()).toBe(true);
			expect(stringResult.value).toBeInstanceOf(ValidationError);
		});

		it("should skip type validation for undefined/null values", () => {
			const property: AspectProperty = {
				name: "optional-prop",
				title: "Optional Property",
				type: "string",
				required: false,
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			// Test with undefined value
			const nodeWithUndefined = createMockAspectableNode({
				[propertyName]: undefined,
			});
			const undefinedResult = specification.isSatisfiedBy(nodeWithUndefined);

			expect(undefinedResult.isRight()).toBe(true);

			// Test with null value
			const nodeWithNull = createMockAspectableNode({
				[propertyName]: null,
			});
			const nullResult = specification.isSatisfiedBy(nodeWithNull);

			expect(nullResult.isRight()).toBe(true);

			// Test with empty string
			const nodeWithEmpty = createMockAspectableNode({
				[propertyName]: "",
			});
			const emptyResult = specification.isSatisfiedBy(nodeWithEmpty);

			expect(emptyResult.isRight()).toBe(true);
		});

		it("should handle non-primitive types gracefully", () => {
			const properties: AspectProperty[] = [
				{ name: "uuid-prop", title: "UUID Property", type: "uuid" },
				{ name: "object_prop", title: "Object Property", type: "object" },
				{ name: "array_prop", title: "Array Property", type: "array" },
			];

			const aspect = createMockAspectData(properties);
			const specification = Aspects.specificationFrom(aspect);

			const node = createMockAspectableNode({
				[`${aspect.uuid}:uuid-prop`]: "some-uuid",
				[`${aspect.uuid}:object_prop`]: { key: "value" },
				[`${aspect.uuid}:array_prop`]: [1, 2, 3],
			});

			const result = specification.isSatisfiedBy(node);

			// These should pass as the type validation for non-primitive types returns right(true)
			expect(result.isRight(), (result.value as ValidationError).message).toBe(
				true,
			);
		});

		it("should combine multiple property validations", () => {
			const properties: AspectProperty[] = [
				{
					name: "required-string",
					title: "Required String",
					type: "string",
					required: true,
				},
				{
					name: "optional-number",
					title: "Optional Number",
					type: "number",
					required: false,
				},
			];

			const aspect = createMockAspectData(properties);
			const specification = Aspects.specificationFrom(aspect);

			// Test with all valid properties
			const validNode = createMockAspectableNode({
				[`${aspect.uuid}:required-string`]: "valid string",
				[`${aspect.uuid}:optional-number`]: 42,
			});
			const validResult = specification.isSatisfiedBy(validNode);

			expect(validResult.isRight()).toBe(true);

			// Test with missing required property
			const invalidNode = createMockAspectableNode({
				[`${aspect.uuid}:optional-number`]: 42,
			});
			const invalidResult = specification.isSatisfiedBy(invalidNode);

			expect(invalidResult.isLeft()).toBe(true);
			expect(invalidResult.value).toBeInstanceOf(ValidationError);

			// Test with type mismatch
			const typeMismatchNode = createMockAspectableNode({
				[`${aspect.uuid}:required-string`]: "valid string",
				[`${aspect.uuid}:optional-number`]: "not a number",
			});
			const typeMismatchResult = specification.isSatisfiedBy(typeMismatchNode);

			expect(typeMismatchResult.isLeft()).toBe(true);
			expect(typeMismatchResult.value).toBeInstanceOf(ValidationError);
		});

		it("should handle empty property name", () => {
			const property: AspectProperty = {
				name: "",
				title: "Empty Name Property",
				type: "string",
			};

			const aspect = createMockAspectData([property]);
			const propertyName = Aspects.propertyName(aspect, property);

			expect(propertyName).toBe(`${aspect.uuid}:`);
		});

		it("should validate validationList for string properties", () => {
			const property: AspectProperty = {
				name: "list-prop",
				title: "List Property",
				type: "string",
				validationList: ["apple", "banana", "cherry"],
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			// Test with a valid value
			const nodeWithValidValue = createMockAspectableNode({
				[propertyName]: "banana",
			});
			const validResult = specification.isSatisfiedBy(nodeWithValidValue);
			expect(validResult.isRight(), (validResult.value as ValidationError)?.message)
				.toBe(true);

			// Test with an invalid value
			const nodeWithInvalidValue = createMockAspectableNode({
				[propertyName]: "grape",
			});
			const invalidResult = specification.isSatisfiedBy(nodeWithInvalidValue);
			expect(invalidResult.isLeft()).toBe(true);
			expect(invalidResult.value).toBeInstanceOf(ValidationError);
		});

		it("should validate validationList for number properties", () => {
			const property: AspectProperty = {
				name: "credit-limit",
				title: "Credit Limit",
				type: "number",
				validationList: [0, 1250000, 2500000],
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			const nodeWithZero = createMockAspectableNode({
				[propertyName]: 0,
			});
			const zeroResult = specification.isSatisfiedBy(nodeWithZero);
			expect(zeroResult.isRight(), (zeroResult.value as ValidationError)?.message)
				.toBe(true);

			const nodeWithValidValue = createMockAspectableNode({
				[propertyName]: 1250000,
			});
			const validResult = specification.isSatisfiedBy(nodeWithValidValue);
			expect(validResult.isRight(), (validResult.value as ValidationError)?.message)
				.toBe(true);

			const nodeWithInvalidValue = createMockAspectableNode({
				[propertyName]: 999,
			});
			const invalidResult = specification.isSatisfiedBy(nodeWithInvalidValue);
			expect(invalidResult.isLeft()).toBe(true);
			expect(invalidResult.value).toBeInstanceOf(ValidationError);

			const propertyExcludingZero: AspectProperty = {
				...property,
				validationList: [1250000, 2500000],
			};
			const aspectExcludingZero = createMockAspectData([propertyExcludingZero]);
			const zeroExcludingSpecification = Aspects.specificationFrom(aspectExcludingZero);
			const nodeWithExcludedZero = createMockAspectableNode({
				[Aspects.propertyName(aspectExcludingZero, propertyExcludingZero)]: 0,
			});
			const excludedZeroResult = zeroExcludingSpecification.isSatisfiedBy(nodeWithExcludedZero);
			expect(excludedZeroResult.isLeft()).toBe(true);
		});

		it("should validate validationList for array of strings", () => {
			const property: AspectProperty = {
				name: "list-array-prop",
				title: "List Array Property",
				type: "array",
				arrayType: "string",
				validationList: ["apple", "banana", "cherry"],
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			// Test with a valid array
			const nodeWithValidArray = createMockAspectableNode({
				[propertyName]: ["apple", "cherry"],
			});
			const validResult = specification.isSatisfiedBy(nodeWithValidArray);
			expect(validResult.isRight(), (validResult.value as ValidationError)?.message)
				.toBe(true);

			// Test with an array containing an invalid value
			const nodeWithInvalidArray = createMockAspectableNode({
				[propertyName]: ["apple", "grape"],
			});
			const invalidResult = specification.isSatisfiedBy(nodeWithInvalidArray);
			expect(invalidResult.isLeft()).toBe(true);
			expect(invalidResult.value).toBeInstanceOf(ValidationError);
		});

		it("should validate validationRegex for string properties", () => {
			const property: AspectProperty = {
				name: "regex-prop",
				title: "Regex Property",
				type: "string",
				validationRegex: "^[a-z]+$",
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			// Test with a valid value
			const nodeWithValidValue = createMockAspectableNode({
				[propertyName]: "abc",
			});
			const validResult = specification.isSatisfiedBy(nodeWithValidValue);
			expect(validResult.isRight(), (validResult.value as ValidationError)?.message)
				.toBe(true);

			// Test with an invalid value
			const nodeWithInvalidValue = createMockAspectableNode({
				[propertyName]: "aBc",
			});
			const invalidResult = specification.isSatisfiedBy(nodeWithInvalidValue);
			expect(invalidResult.isLeft()).toBe(true);
			expect(invalidResult.value).toBeInstanceOf(ValidationError);
		});

		it("should validate validationRegex for array of strings", () => {
			const property: AspectProperty = {
				name: "regex-array-prop",
				title: "Regex Array Property",
				type: "array",
				arrayType: "string",
				validationRegex: "^[a-z]+$",
			};

			const aspect = createMockAspectData([property]);
			const specification = Aspects.specificationFrom(aspect);
			const propertyName = Aspects.propertyName(aspect, property);

			// Test with a valid array
			const nodeWithValidArray = createMockAspectableNode({
				[propertyName]: ["abc", "xyz"],
			});
			const validResult = specification.isSatisfiedBy(nodeWithValidArray);
			expect(validResult.isRight(), (validResult.value as ValidationError)?.message)
				.toBe(true);

			// Test with an array containing an invalid value
			const nodeWithInvalidArray = createMockAspectableNode({
				[propertyName]: ["abc", "xYz"],
			});
			const invalidResult = specification.isSatisfiedBy(nodeWithInvalidArray);
			expect(invalidResult.isLeft()).toBe(true);
			expect(invalidResult.value).toBeInstanceOf(ValidationError);
		});
	});

	describe("invalid stored validationRegex", () => {
		it("returns a validation error instead of throwing", () => {
			const property: AspectProperty = {
				name: "code",
				title: "Code",
				type: "string",
				validationRegex: "[unclosed",
			};
			const aspect = createMockAspectData([property]);
			const node = createMockAspectableNode({ [Aspects.propertyName(aspect, property)]: "x" });

			const result = Aspects.specificationFrom(aspect).isSatisfiedBy(node);

			expect(result.isLeft()).toBe(true);
			expect(result.value).toBeInstanceOf(ValidationError);
			expect((result.value as ValidationError).message).toContain("validationRegex");
		});
	});

	describe("empty arrays and minItems / maxItems", () => {
		it("treats [] as empty for array properties only", () => {
			const arrayProp: AspectProperty = {
				name: "items",
				title: "Items",
				type: "array",
				arrayType: "string",
			};
			const objectProp: AspectProperty = { name: "data", title: "Data", type: "object" };

			expect(Aspects.isEmptyValue(arrayProp, [])).toBe(true);
			expect(Aspects.isEmptyValue(arrayProp, ["a"])).toBe(false);
			expect(Aspects.isEmptyValue(objectProp, [])).toBe(false);
		});

		it("rejects [] on a required array property with PropertyRequiredError", () => {
			const property: AspectProperty = {
				name: "items",
				title: "Items",
				type: "array",
				arrayType: "string",
				required: true,
			};
			const aspect = createMockAspectData([property]);
			const node = createMockAspectableNode({ [Aspects.propertyName(aspect, property)]: [] });

			const result = Aspects.specificationFrom(aspect).isSatisfiedBy(node);
			expect(result.isLeft()).toBe(true);
			expect((result.value as ValidationError).has("PropertyRequiredError")).toBe(true);
		});

		it("enforces minItems and maxItems on non-empty arrays", () => {
			const property: AspectProperty = {
				name: "items",
				title: "Items",
				type: "array",
				arrayType: "string",
				minItems: 2,
				maxItems: 3,
			};
			const aspect = createMockAspectData([property]);
			const spec = Aspects.specificationFrom(aspect);
			const check = (value: unknown) =>
				spec.isSatisfiedBy(
					createMockAspectableNode({ [Aspects.propertyName(aspect, property)]: value }),
				);

			// Optional array with minItems accepts missing / empty values
			expect(check(undefined).isRight()).toBe(true);
			expect(check([]).isRight()).toBe(true);

			// Below minItems
			const tooFew = check(["a"]);
			expect(tooFew.isLeft()).toBe(true);
			expect((tooFew.value as ValidationError).has("PropertyMinItemsError")).toBe(true);

			// Within bounds
			expect(check(["a", "b"]).isRight()).toBe(true);
			expect(check(["a", "b", "c"]).isRight()).toBe(true);

			// Above maxItems
			const tooMany = check(["a", "b", "c", "d"]);
			expect(tooMany.isLeft()).toBe(true);
			expect((tooMany.value as ValidationError).has("PropertyMaxItemsError")).toBe(true);
		});
	});

	describe("class behavior", () => {
		it("should not be instantiable", () => {
			// The constructor is private, so this should cause a TypeScript error
			// but we can test that the class behaves as a utility class
			expect(typeof Aspects).toBe("function");
			expect(typeof Aspects.propertyName).toBe("function");
			expect(typeof Aspects.specificationFrom).toBe("function");
		});

		// Removed test for AspectNode creation validation - AspectData is now validated by Zod schema in AspectsService
	});
});
