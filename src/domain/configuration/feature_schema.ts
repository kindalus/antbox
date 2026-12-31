import { z } from "zod";
import {
	FULLTEXT_FILTER_ERROR,
	hasFulltextFilter,
	selfReferenceField,
} from "domain/nodes/node_filter.ts";

const REFERENCE_FIELD = /^[^@\s{}$][^\s{}$]*$/;

function hasInvalidSelfReference(filters: readonly [string, string, unknown][]): boolean {
	return filters.some(([, , value]) => {
		const field = selfReferenceField(value);
		return field !== undefined && (!REFERENCE_FIELD.test(field) || field === "fulltext");
	});
}
import {
	ACTION_UUIDS_PARAMETER_ERROR,
	hasRequiredActionUuidsParameter,
	isReservedAIToolName,
	toSnakeCase,
} from "./feature_data.ts";

/**
 * Zod schema for FeatureParameter validation
 */
const FeatureParameterSchema = z.object({
	name: z.string().regex(/^[a-z][a-zA-Z0-9]*$/, "Parameter name must be camelCase"),
	type: z.enum(["string", "date", "number", "boolean", "object", "array", "file"]),
	arrayType: z.enum(["string", "number", "file", "object"]).optional(),
	contentType: z.string().optional(),
	required: z.boolean(),
	description: z.string().optional(),
	defaultValue: z.union([z.string(), z.number(), z.boolean(), z.object({}), z.array(z.unknown())])
		.optional(),
});

/**
 * Zod schema for NodeFilter validation
 */
const NodeFilterSchema = z.tuple([
	z.string(),
	z.string(),
	z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
]);

/**
 * Zod schema for FeatureData validation
 */
export const FeatureDataSchema = z.object({
	uuid: z.string().regex(/^[a-z][a-zA-Z0-9]{3,}$/, "UUID must be camelCase (min 4 chars)"),
	title: z.string().min(1, "Feature title is required"),
	description: z.string().min(1, "Feature description is required"),
	exposeAction: z.boolean().default(false),
	runOnCreates: z.boolean().default(false),
	runOnUpdates: z.boolean().default(false),
	runOnDeletes: z.boolean().default(false),
	runOnEmbeddingsCreated: z.boolean().default(false),
	runOnEmbeddingsUpdated: z.boolean().default(false),
	runManually: z.boolean().default(false),
	filters: z.array(NodeFilterSchema).refine((filters) => !hasFulltextFilter(filters), {
		message: FULLTEXT_FILTER_ERROR,
	}).refine((filters) => !hasInvalidSelfReference(filters), {
		message:
			"A ${field} value must name a field of the node itself, such as ${invoice:date}; @ fields are not allowed",
	}).default([]),
	exposeExtension: z.boolean().default(false),
	exposeAITool: z.boolean().default(false),
	runAs: z.string().optional(),
	groupsAllowed: z.array(z.string()).default([]),
	parameters: z.array(FeatureParameterSchema).default([]),
	returnType: z.enum(["string", "number", "boolean", "array", "object", "file", "void"]).default(
		"void",
	),
	returnDescription: z.string().optional(),
	returnContentType: z.string().optional(),
	tags: z.array(z.string()).optional(),
	run: z.string().min(1, "Feature run is required"),
	createdTime: z.string(),
	modifiedTime: z.string(),
}).superRefine((feature, ctx) => {
	if (!feature.exposeAction && !feature.exposeExtension && !feature.exposeAITool) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: "Feature must be exposed as action, extension, or AI tool",
			path: ["exposeAction"],
		});
	}

	if (
		(feature.runOnCreates || feature.runOnUpdates || feature.runOnDeletes ||
			feature.runOnEmbeddingsCreated || feature.runOnEmbeddingsUpdated) &&
		!feature.exposeAction
	) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: "Automatic feature execution requires exposeAction to be true",
			path: ["runOnCreates"],
		});
	}

	if (feature.exposeAction && !hasRequiredActionUuidsParameter(feature.parameters)) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: ACTION_UUIDS_PARAMETER_ERROR,
			path: ["parameters"],
		});
	}

	if (feature.exposeAITool && isReservedAIToolName(feature.uuid)) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: `AI tool name '${toSnakeCase(feature.uuid)}' is reserved for a built-in tool`,
			path: ["uuid"],
		});
	}
});
