import { z } from "zod";
import { Aspects } from "domain/aspects/aspects.ts";
import type { AspectProperty } from "domain/configuration/aspect_data.ts";
import {
	FULLTEXT_FILTER_ERROR,
	hasFulltextFilter,
	hasSelfReference,
	NodeFiltersSchema as AnyNodeFiltersSchema,
	SELF_REFERENCE_FILTER_ERROR,
} from "domain/nodes/node_filter.ts";

// Aspect filters are checked against one node in memory, where fulltext search is unavailable.
const NodeFiltersSchema = AnyNodeFiltersSchema.refine((filters) => !hasFulltextFilter(filters), {
	message: FULLTEXT_FILTER_ERROR,
});

// The aspect's own filters already test the node itself: ${field} values are for validationFilters.
const AspectFiltersSchema = NodeFiltersSchema.refine((filters) => !hasSelfReference(filters), {
	message: SELF_REFERENCE_FILTER_ERROR,
});

const BCP47_LANGUAGE_TAG_REGEX = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

const NonEmptyTrimmedStringSchema = z.string().trim().min(1, "Value cannot be empty");

const LabelsSchema = z.record(z.string(), z.string()).superRefine((labels, ctx) => {
	for (const [lang, value] of Object.entries(labels)) {
		if (!BCP47_LANGUAGE_TAG_REGEX.test(lang)) {
			ctx.addIssue({
				code: "custom",
				message: `'${lang}' is not a BCP 47 language tag`,
			});
		}

		if (value.trim().length === 0) {
			ctx.addIssue({
				code: "custom",
				path: [lang],
				message: "Value cannot be empty",
			});
		}
	}
}).transform((labels) =>
	Object.fromEntries(Object.entries(labels).map(([lang, value]) => [lang, value.trim()]))
);

const AliasesSchema = z.array(z.string()).superRefine((aliases, ctx) => {
	const seen = new Set<string>();
	const reportedDuplicates = new Set<string>();

	for (const [index, raw] of aliases.entries()) {
		const trimmed = raw.trim();
		if (trimmed.length === 0) {
			ctx.addIssue({
				code: "custom",
				path: [index],
				message: "Value cannot be empty",
			});
			continue;
		}

		const normalized = trimmed.replace(/\s+/g, " ").toLowerCase();
		if (seen.has(normalized)) {
			if (!reportedDuplicates.has(normalized)) {
				reportedDuplicates.add(normalized);
				ctx.addIssue({
					code: "custom",
					message: `duplicate alias '${normalized}'`,
				});
			}
		} else {
			seen.add(normalized);
		}
	}
}).transform((aliases) => aliases.map((alias) => alias.trim()));

const AspectValidationListValueSchema = z.union([z.string(), z.number()]);
// Schema for AspectProperty
const AspectPropertySchema = z.object({
	name: z.string().regex(
		/^[a-z][a-z0-9-]{2,}$/,
		"Property name must be kebab-case (min 3 chars)",
	),
	title: z.string().min(1, "Property title is required"),
	description: NonEmptyTrimmedStringSchema.optional(),
	labels: LabelsSchema.optional(),
	aliases: AliasesSchema.optional(),
	type: z.enum(["uuid", "string", "number", "boolean", "object", "array", "date"]),
	arrayType: z.enum(["string", "number", "uuid"]).optional(),
	contentType: z.string().optional(),
	readonly: z.boolean().optional(),
	searchable: z.boolean().optional(),
	validationRegex: z.string().optional(),
	validationList: z.array(AspectValidationListValueSchema).optional(),
	validationFilters: NodeFiltersSchema.optional(),
	required: z.boolean().optional(),
	defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
}).superRefine((property, ctx) => {
	const regexError = property.validationRegex === undefined
		? undefined
		: Aspects.regexError(property.validationRegex);
	if (regexError) {
		ctx.addIssue({
			code: "custom",
			path: ["validationRegex"],
			message:
				`validationRegex of property '${property.name}' is not a valid JavaScript regular expression: ${regexError}`,
		});
	}

	// A default that breaks the property's own rules would make every node without a value invalid.
	if (property.defaultValue === undefined || regexError) return;
	const valid = Aspects.validateValue(property as AspectProperty, property.defaultValue);
	const reason = property.defaultValue === "" && property.type !== "string"
		? `an empty string is not a ${property.type} value`
		: valid.isLeft()
		? valid.value.message
		: undefined;
	if (reason) {
		ctx.addIssue({
			code: "custom",
			path: ["defaultValue"],
			message: `defaultValue of property '${property.name}' is invalid: ${reason}`,
		});
	}
});

const AspectPropertiesSchema = z.array(AspectPropertySchema).superRefine((properties, ctx) => {
	const seen = new Set<string>();
	for (const [index, property] of properties.entries()) {
		if (seen.has(property.name)) {
			ctx.addIssue({
				code: "custom",
				path: [index, "name"],
				message: `Duplicate property name '${property.name}'`,
			});
		}
		seen.add(property.name);
	}
});

// Schema for AspectData
export const AspectDataSchema = z.object({
	uuid: z.string().regex(
		/^([a-z][a-z0-9-]{3,}|--[a-z][a-z0-9-]+--)$/,
		"UUID must be kebab-case (min 4 chars) or a builtin wrapped in --",
	),
	title: z.string().min(3, "Aspect title must be at least 3 characters"),
	description: z.string().optional(),
	labels: LabelsSchema.optional(),
	aliases: AliasesSchema.optional(),
	scopeNote: NonEmptyTrimmedStringSchema.optional(),
	filters: AspectFiltersSchema,
	properties: AspectPropertiesSchema,
	createdTime: z.string(),
	modifiedTime: z.string(),
});

export type AspectDataSchemaType = z.infer<typeof AspectDataSchema>;
