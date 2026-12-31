import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "bdd";
import { expect } from "expect";
import type { AuthenticationContext } from "application/security/authentication_context.ts";
import type { AgentData } from "domain/configuration/agent_data.ts";
import type { FeatureData } from "domain/configuration/feature_data.ts";
import { right } from "shared/either.ts";
import { buildToolSet, type BuildToolSetContext } from "./build_tools.ts";

const FIXTURE_PATH = fileURLToPath(
	new URL("./testdata/tool_schemas_0.84.json", import.meta.url),
);

const SAMPLE_FEATURE: FeatureData = {
	uuid: "sampleAllTypes",
	title: "Sample All Types",
	description: "Exercises every feature parameter schema",
	exposeAction: false,
	runOnCreates: false,
	runOnUpdates: false,
	runOnDeletes: false,
	runOnEmbeddingsCreated: false,
	runOnEmbeddingsUpdated: false,
	runManually: false,
	filters: [],
	exposeExtension: false,
	exposeAITool: true,
	groupsAllowed: [],
	parameters: [
		{ name: "reqStr", type: "string", required: true, description: "Required string" },
		{ name: "optStr", type: "string", required: false, description: "Optional string" },
		{ name: "dueDate", type: "date", required: true, description: "Due date" },
		{ name: "amount", type: "number", required: true, description: "Amount" },
		{ name: "isActive", type: "boolean", required: false, description: "Active flag" },
		{ name: "metaObj", type: "object", required: false, description: "Metadata object" },
		{ name: "attachment", type: "file", required: false, description: "File input" },
		{
			name: "strList",
			type: "array",
			arrayType: "string",
			required: true,
			description: "Strings",
		},
		{
			name: "numList",
			type: "array",
			arrayType: "number",
			required: false,
			description: "Numbers",
		},
		{
			name: "objList",
			type: "array",
			arrayType: "object",
			required: false,
			description: "Objects",
		},
		{ name: "fileList", type: "array", arrayType: "file", required: false, description: "Files" },
		{ name: "defaultList", type: "array", required: false, description: "Untyped array" },
	],
	returnType: "object",
	run: "",
	createdTime: "2026-01-01T00:00:00.000Z",
	modifiedTime: "2026-01-01T00:00:00.000Z",
};

/**
 * Normalizes inevitable structural differences between TypeBox (0.84.1) and pi-schema (1.12.0):
 * 1. `obj()` emits `additionalProperties: false` on closed objects (TypeBox omitted it).
 * 2. `map(unknown())` emits `additionalProperties: {}` instead of TypeBox's
 *    `patternProperties: { "^.*$": {} }`.
 * 3. Object keys are sorted recursively for order-independent comparison.
 */
function normalizeSchema(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(normalizeSchema);
	}
	if (!value || typeof value !== "object") {
		return value;
	}

	const input = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};

	for (const key of Object.keys(input).sort()) {
		if (key === "additionalProperties" && input[key] === false) {
			continue;
		}
		if (
			key === "patternProperties" &&
			typeof input[key] === "object" &&
			input[key] !== null &&
			Object.keys(input[key] as Record<string, unknown>).length === 1 &&
			"^.*$" in (input[key] as Record<string, unknown>)
		) {
			out.additionalProperties = normalizeSchema(
				(input[key] as Record<string, unknown>)["^.*$"],
			);
			continue;
		}
		out[key] = normalizeSchema(input[key]);
	}

	// Re-sort after potential patternProperties -> additionalProperties normalization
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(out).sort()) {
		sorted[key] = out[key];
	}
	return sorted;
}

describe("tool_schemas (Pi 0.84.1 -> 1.12.0 compatibility)", () => {
	it("produces JSON Schemas equivalent to the 0.84.1 fixture for all built-in and feature tools", async () => {
		const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as Record<string, unknown>;

		const ctx: BuildToolSetContext = {
			nodeService: {} as BuildToolSetContext["nodeService"],
			aspectsService: {} as BuildToolSetContext["aspectsService"],
			featuresService: {
				listAITools: () => Promise.resolve(right([SAMPLE_FEATURE])),
			} as unknown as BuildToolSetContext["featuresService"],
			skills: [],
		};
		const agent: AgentData = {
			uuid: "fixture-agent",
			name: "Fixture",
			exposedToUsers: true,
			tools: true,
			createdTime: "2026-01-01T00:00:00.000Z",
			modifiedTime: "2026-01-01T00:00:00.000Z",
		};
		const auth: AuthenticationContext = {
			tenant: "test",
			principal: { email: "user@example.com", groups: [] },
			mode: "Direct",
		};

		const built = await buildToolSet(ctx, agent, auth);
		expect(built.isRight()).toBe(true);
		if (built.isLeft()) throw built.value;

		const actual: Record<string, unknown> = {};
		for (const tool of built.value.tools) {
			actual[tool.name] = JSON.parse(JSON.stringify(tool.parameters));
		}

		expect(Object.keys(actual).sort()).toEqual(Object.keys(fixture).sort());
		for (const name of Object.keys(fixture)) {
			expect(normalizeSchema(actual[name]), name).toEqual(normalizeSchema(fixture[name]));
		}
	});
});
