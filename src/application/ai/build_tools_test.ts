import { describe, it } from "bdd";
import { expect } from "expect";
import { fileURLToPath } from "node:url";
import { validateToolArguments } from "@earendil-works/pi-ai";
import {
	buildToolSet,
	type BuildToolSetContext,
	FIND_DOCUMENTS_DESCRIPTION,
} from "./build_tools.ts";
import { loadSkills } from "./skills_loader.ts";
import { BadRequestError } from "shared/antbox_error.ts";
import { left, right } from "shared/either.ts";
import type { AgentData } from "domain/configuration/agent_data.ts";
import { type FeatureData, RESERVED_AI_TOOL_NAMES } from "domain/configuration/feature_data.ts";
import type { AuthenticationContext } from "application/security/authentication_context.ts";

const authContext: AuthenticationContext = {
	tenant: "tenant",
	principal: { email: "user@example.com", groups: [] },
	mode: "Direct",
};

function agent(overrides: Partial<AgentData> = {}): AgentData {
	return {
		uuid: "test-agent",
		name: "Test",
		exposedToUsers: true,
		createdTime: "2026-01-01T00:00:00.000Z",
		modifiedTime: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

function context(overrides: Partial<BuildToolSetContext> = {}): BuildToolSetContext {
	return {
		nodeService: {} as BuildToolSetContext["nodeService"],
		aspectsService: {} as BuildToolSetContext["aspectsService"],
		featuresService: {
			listAITools: () => Promise.resolve(right([])),
		} as unknown as BuildToolSetContext["featuresService"],
		skills: [],
		...overrides,
	};
}

describe("buildToolSet", () => {
	it("builds Pi tools and keeps read as the default", async () => {
		const built = await buildToolSet(context(), agent(), authContext);
		expect(built.isRight()).toBe(true);
		if (built.isLeft()) throw built.value;
		expect(built.value.toolNames).toEqual(["read"]);
		expect(built.value.tools[0].name).toBe("read");
		expect((built.value.tools[0].parameters as { type?: string }).type).toBe("object");
	});

	it("describes the run_code SDK contract to the model", async () => {
		const built = await buildToolSet(context(), agent({ tools: ["run_code"] }), authContext);
		if (built.isLeft()) throw built.value;
		const runCode = built.value.tools.find((tool) => tool.name === "run_code");
		expect(runCode?.description).toContain("{ nodes, aspects, custom }");
		expect(runCode?.description).toContain("isLeft()");
	});

	it("registers find_documents as a thin adapter over NodeService.findDocuments", async () => {
		const received: unknown[] = [];
		const ctx = context({
			nodeService: {
				findDocuments: (ctx: AuthenticationContext, options: unknown) => {
					received.push({ email: ctx.principal.email, options });
					return Promise.resolve(right({ mode: "filters", total: 0, returned: 0, nodes: [] }));
				},
			} as unknown as BuildToolSetContext["nodeService"],
		});
		const built = await buildToolSet(ctx, agent({ tools: ["find_documents"] }), authContext);
		if (built.isLeft()) throw built.value;
		expect(built.value.toolNames).toEqual(["find_documents", "read"]);
		const tool = built.value.tools.find((candidate) => candidate.name === "find_documents");
		if (!tool) throw new Error("find_documents missing");
		expect(tool.description).toBe(FIND_DOCUMENTS_DESCRIPTION);
		expect(tool.description).toContain("exact total");
		expect(tool.description).toContain('"aspectUuid:propertyName"');
		const properties = (tool.parameters as { properties: Record<string, unknown> }).properties;
		expect(Object.keys(properties).sort()).toEqual([
			"filters",
			"include_content",
			"limit",
			"max_chars_per_node",
			"query",
		]);

		const filters = [["aspects", "contains", "invoice"]];
		// The agent loop validates arguments first: both filter forms must pass unchanged.
		for (
			const args of [{ filters }, { filters: [filters] }, { filters: JSON.stringify(filters) }]
		) {
			const call = {
				type: "toolCall",
				id: "c",
				name: "find_documents",
				arguments: args,
			} as const;
			expect(validateToolArguments(tool, call)).toEqual(args);
		}
		const result = await tool.execute("call", { filters, query: "late", limit: 5 });
		await tool.execute("call", {
			filters: JSON.stringify(filters),
			include_content: false,
			max_chars_per_node: 100,
		});
		expect(received).toEqual([
			{
				email: "user@example.com",
				options: {
					filters,
					query: "late",
					limit: 5,
					includeContent: undefined,
					maxCharsPerNode: undefined,
				},
			},
			{
				email: "user@example.com",
				options: {
					filters,
					query: undefined,
					limit: undefined,
					includeContent: false,
					maxCharsPerNode: 100,
				},
			},
		]);
		expect(result.content).toEqual([{
			type: "text",
			text: '{"mode":"filters","total":0,"returned":0,"nodes":[]}',
		}]);
		await expect(tool.execute("call", { filters: "[not json" })).rejects.toThrow(
			"filters must be an array",
		);
	});

	it("reports find_documents service errors as tool errors", async () => {
		const ctx = context({
			nodeService: {
				findDocuments: () =>
					Promise.resolve(left(new BadRequestError("find_documents needs a query"))),
			} as unknown as BuildToolSetContext["nodeService"],
		});
		const built = await buildToolSet(ctx, agent({ tools: ["find_documents"] }), authContext);
		if (built.isLeft()) throw built.value;
		const tool = built.value.tools.find((candidate) => candidate.name === "find_documents");
		await expect(tool!.execute("call", {})).rejects.toThrow("find_documents needs a query");
	});

	it("loads only skills allowed for the agent", async () => {
		const builtinSkillsDir = fileURLToPath(new URL("./builtin_skills", import.meta.url));
		const skills = await loadSkills(builtinSkillsDir, undefined, {
			includeDocumentationSkills: false,
		});
		const built = await buildToolSet(
			context({ skills }),
			agent({ skills: ["sdk-consumer"] }),
			authContext,
		);
		if (built.isLeft()) throw built.value;
		const read = built.value.tools.find((tool) => tool.name === "read");
		if (!read) throw new Error("read missing");
		const sdkConsumer = skills.find((s) => s.frontmatter.name === "sdk-consumer");
		const ontologyPlanner = skills.find((s) => s.frontmatter.name === "ontology-planner");
		expect(sdkConsumer).toBeDefined();
		expect(ontologyPlanner).toBeDefined();
		const result = await read.execute("call", { path: sdkConsumer!.skillFile });
		expect(result.content[0].type).toBe("text");
		if (result.content[0].type === "text") {
			expect(result.content[0].text).toContain("SDK documentation specialist");
		}
		await expect(read.execute("call", { path: ontologyPlanner!.skillFile })).rejects.toThrow();
		await expect(read.execute("call", { path: "/etc/passwd" })).rejects.toThrow();
	});

	it("maps feature aliases and parameters for Pi execution", async () => {
		const feature: FeatureData = {
			uuid: "calculateTotal",
			title: "Calculate total",
			description: "Calculate a total",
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
			parameters: [{ name: "itemCount", type: "number", required: true }],
			returnType: "object",
			run: "",
			createdTime: "2026-01-01T00:00:00.000Z",
			modifiedTime: "2026-01-01T00:00:00.000Z",
		};
		let received: Record<string, unknown> | undefined;
		const built = await buildToolSet(
			context({
				featuresService: {
					listAITools: () => Promise.resolve(right([feature])),
				} as unknown as BuildToolSetContext["featuresService"],
				featureAIToolExecutor: {
					runAITool: <T>(
						_ctx: AuthenticationContext,
						_uuid: string,
						parameters: Record<string, unknown>,
					) => {
						received = parameters;
						return Promise.resolve(right({ total: 4 } as T));
					},
				},
			}),
			agent({ tools: ["calculateTotal"] }),
			authContext,
		);
		if (built.isLeft()) throw built.value;
		expect(built.value.toolNames).toEqual(["read", "calculate_total"]);
		const tool = built.value.tools.find((candidate) => candidate.name === "calculate_total");
		if (!tool) throw new Error("feature tool missing");
		const result = await tool.execute("call", { item_count: 4 });
		expect(received).toEqual({ itemCount: 4 });
		expect(result.content).toEqual([{ type: "text", text: '{"total":4}' }]);
	});

	it("keeps the built-in tool when a feature collides with a reserved name", async () => {
		const feature = (uuid: string): FeatureData => ({
			uuid,
			title: uuid,
			description: "Colliding feature",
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
			parameters: [],
			returnType: "object",
			run: "",
			createdTime: "2026-01-01T00:00:00.000Z",
			modifiedTime: "2026-01-01T00:00:00.000Z",
		});
		const colliding = RESERVED_AI_TOOL_NAMES.map((name) =>
			feature(name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()))
		);
		const ctx = context({
			featuresService: {
				listAITools: () => Promise.resolve(right([...colliding, feature("safeTool")])),
			} as unknown as BuildToolSetContext["featuresService"],
			featureAIToolExecutor: {
				runAITool: () => {
					throw new Error("feature must not run");
				},
			},
		});

		const restricted = await buildToolSet(ctx, agent({ tools: false }), authContext);
		if (restricted.isLeft()) throw restricted.value;
		expect(restricted.value.toolNames).toEqual(["read"]);
		expect(restricted.value.featureVersions).toEqual([]);

		const all = await buildToolSet(ctx, agent({ tools: true }), authContext);
		if (all.isLeft()) throw all.value;
		expect(all.value.toolNames.length).toBe(RESERVED_AI_TOOL_NAMES.length + 1);
		expect(all.value.featureVersions.map((version) => version.uuid)).toEqual(["safeTool"]);
		// Guards against the reserved list drifting from the tools actually built.
		for (const name of RESERVED_AI_TOOL_NAMES) expect(all.value.toolNames).toContain(name);
	});
});
