import { z } from "zod";
import { Aspects } from "domain/aspects/aspects.ts";
import { parseLocationTemplate } from "domain/aspects/location_template.ts";
import type { AspectProperty } from "domain/configuration/aspect_data.ts";
import { areAllFilterGroupsContradictory } from "domain/nodes/filter_contradictions.ts";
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

const ASPECT_UUID_REGEX = /^([a-z][a-z0-9-]{3,}|--[a-z][a-z0-9-]+--)$/;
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
	target: z.union([z.string(), z.array(z.string())]).optional(),
	minItems: z.number().optional(),
	maxItems: z.number().optional(),
	onDelete: z.enum(["restrict", "unset"]).optional(),
}).superRefine((property, ctx) => {
	const isUuidProperty = property.type === "uuid" ||
		(property.type === "array" && property.arrayType === "uuid");

	if (property.target !== undefined) {
		if (!isUuidProperty) {
			ctx.addIssue({
				code: "custom",
				path: ["target"],
				message: "target is only allowed on uuid properties",
			});
		} else {
			const targets = Array.isArray(property.target) ? property.target : [property.target];
			if (targets.length === 0) {
				ctx.addIssue({
					code: "custom",
					path: ["target"],
					message: "target cannot be empty",
				});
			}

			const seen = new Set<string>();
			const reportedDuplicates = new Set<string>();
			for (const targetUuid of targets) {
				if (!ASPECT_UUID_REGEX.test(targetUuid)) {
					ctx.addIssue({
						code: "custom",
						path: ["target"],
						message:
							`target '${targetUuid}' must be a valid aspect UUID (kebab-case, min 4 chars)`,
					});
				}
				if (seen.has(targetUuid)) {
					if (!reportedDuplicates.has(targetUuid)) {
						reportedDuplicates.add(targetUuid);
						ctx.addIssue({
							code: "custom",
							path: ["target"],
							message: `duplicate target '${targetUuid}'`,
						});
					}
				} else {
					seen.add(targetUuid);
				}
			}
		}
	}

	if (property.onDelete !== undefined && !isUuidProperty) {
		ctx.addIssue({
			code: "custom",
			path: ["onDelete"],
			message: "onDelete is only allowed on uuid properties",
		});
	}

	if (property.minItems !== undefined) {
		if (property.type !== "array") {
			ctx.addIssue({
				code: "custom",
				path: ["minItems"],
				message: "minItems is only allowed on array properties",
			});
		} else if (!Number.isInteger(property.minItems) || property.minItems < 1) {
			ctx.addIssue({
				code: "custom",
				path: ["minItems"],
				message: "minItems must be an integer >= 1",
			});
		}
	}

	if (property.maxItems !== undefined) {
		if (property.type !== "array") {
			ctx.addIssue({
				code: "custom",
				path: ["maxItems"],
				message: "maxItems is only allowed on array properties",
			});
		} else if (!Number.isInteger(property.maxItems) || property.maxItems < 2) {
			ctx.addIssue({
				code: "custom",
				path: ["maxItems"],
				message: "maxItems must be an integer >= 2",
			});
		}
	}

	if (
		property.type === "array" &&
		property.minItems !== undefined &&
		property.maxItems !== undefined &&
		Number.isInteger(property.minItems) &&
		Number.isInteger(property.maxItems) &&
		property.minItems > property.maxItems
	) {
		ctx.addIssue({
			code: "custom",
			path: ["minItems"],
			message:
				`minItems (${property.minItems}) cannot be greater than maxItems (${property.maxItems})`,
		});
	}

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

	if (
		property.validationRegex !== undefined &&
		!regexError &&
		property.validationList !== undefined &&
		(property.type === "string" ||
			(property.type === "array" && property.arrayType === "string"))
	) {
		const regex = new RegExp(property.validationRegex);
		for (const item of property.validationList) {
			if (typeof item === "string" && !regex.test(item)) {
				ctx.addIssue({
					code: "custom",
					path: ["validationList"],
					message:
						`validationList value '${item}' of property '${property.name}' does not match validationRegex '${property.validationRegex}'`,
				});
			}
		}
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

const AspectRefinementSchema = z.object({
	required: z.literal(true, { message: "Refinement 'required' can only be true" }).optional(),
	readonly: z.literal(true, { message: "Refinement 'readonly' can only be true" }).optional(),
	validationList: z.array(AspectValidationListValueSchema).optional(),
	validationRegex: z.string().optional(),
	validationFilters: NodeFiltersSchema.optional(),
	minItems: z.number().optional(),
	maxItems: z.number().optional(),
}).strict().superRefine((refinement, ctx) => {
	if (refinement.minItems !== undefined) {
		if (!Number.isInteger(refinement.minItems) || refinement.minItems < 1) {
			ctx.addIssue({
				code: "custom",
				path: ["minItems"],
				message: "minItems must be an integer >= 1",
			});
		}
	}

	if (refinement.maxItems !== undefined) {
		if (!Number.isInteger(refinement.maxItems) || refinement.maxItems < 2) {
			ctx.addIssue({
				code: "custom",
				path: ["maxItems"],
				message: "maxItems must be an integer >= 2",
			});
		}
	}

	if (
		refinement.minItems !== undefined &&
		refinement.maxItems !== undefined &&
		Number.isInteger(refinement.minItems) &&
		Number.isInteger(refinement.maxItems) &&
		refinement.minItems > refinement.maxItems
	) {
		ctx.addIssue({
			code: "custom",
			path: ["minItems"],
			message:
				`minItems (${refinement.minItems}) cannot be greater than maxItems (${refinement.maxItems})`,
		});
	}

	const regexError = refinement.validationRegex === undefined
		? undefined
		: Aspects.regexError(refinement.validationRegex);
	if (regexError) {
		ctx.addIssue({
			code: "custom",
			path: ["validationRegex"],
			message: `validationRegex is not a valid JavaScript regular expression: ${regexError}`,
		});
	}

	if (
		refinement.validationRegex !== undefined &&
		!regexError &&
		refinement.validationList !== undefined
	) {
		const regex = new RegExp(refinement.validationRegex);
		for (const item of refinement.validationList) {
			if (typeof item === "string" && !regex.test(item)) {
				ctx.addIssue({
					code: "custom",
					path: ["validationList"],
					message:
						`validationList value '${item}' does not match validationRegex '${refinement.validationRegex}'`,
				});
			}
		}
	}
});

const AspectExtendsSchema = z.array(z.string()).superRefine((parents, ctx) => {
	const seen = new Set<string>();
	const reportedDuplicates = new Set<string>();

	for (const [index, parentUuid] of parents.entries()) {
		if (!ASPECT_UUID_REGEX.test(parentUuid)) {
			ctx.addIssue({
				code: "custom",
				path: [index],
				message: `'${parentUuid}' must be a valid aspect UUID (kebab-case, min 4 chars)`,
			});
		}

		if (seen.has(parentUuid)) {
			if (!reportedDuplicates.has(parentUuid)) {
				reportedDuplicates.add(parentUuid);
				ctx.addIssue({
					code: "custom",
					message: `duplicate parent '${parentUuid}'`,
				});
			}
		} else {
			seen.add(parentUuid);
		}
	}
});

// Schema for AspectData
export const AspectDataSchema = z.object({
	uuid: z.string().regex(
		ASPECT_UUID_REGEX,
		"UUID must be kebab-case (min 4 chars) or a builtin wrapped in --",
	),
	title: z.string().min(3, "Aspect title must be at least 3 characters"),
	description: z.string().trim().optional(),
	labels: LabelsSchema.optional(),
	aliases: AliasesSchema.optional(),
	scopeNote: NonEmptyTrimmedStringSchema.optional(),
	extends: AspectExtendsSchema.optional(),
	refinements: z.record(z.string(), AspectRefinementSchema).optional(),
	locations: z.array(z.string()).min(1, "locations cannot be empty").optional(),
	locationPolicy: z.enum(["existing", "create-if-missing"]).optional(),
	filters: AspectFiltersSchema,
	properties: AspectPropertiesSchema,
	createdTime: z.string(),
	modifiedTime: z.string(),
}).superRefine((aspect, ctx) => {
	if (aspect.locationPolicy !== undefined && !aspect.locations?.length) {
		ctx.addIssue({
			code: "custom",
			path: ["locationPolicy"],
			message: "locationPolicy cannot be set without locations",
		});
	}

	if (aspect.locations) {
		for (const [index, template] of aspect.locations.entries()) {
			const parsed = parseLocationTemplate(template);
			if (parsed.isLeft()) {
				ctx.addIssue({
					code: "custom",
					path: ["locations", index],
					message: parsed.value,
				});
			}
		}
	}

	if (aspect.extends?.includes(aspect.uuid)) {
		ctx.addIssue({
			code: "custom",
			path: ["extends"],
			message: `Aspect inheritance cycle: ${aspect.uuid} → ${aspect.uuid}`,
		});
	}

	if (aspect.refinements) {
		for (const key of Object.keys(aspect.refinements)) {
			if (!key.includes(":")) {
				ctx.addIssue({
					code: "custom",
					path: ["refinements", key],
					message:
						`Refinement key '${key}' must be a qualified property name (<aspect>:<property>)`,
				});
			}
		}
	}

	const contradiction = areAllFilterGroupsContradictory(aspect.filters);
	if (contradiction.contradictory) {
		ctx.addIssue({
			code: "custom",
			path: ["filters"],
			message: `Contradictory filters: ${contradiction.reasons.join("; ")}`,
		});
	}
});

export type AspectDataSchemaType = z.infer<typeof AspectDataSchema>;
