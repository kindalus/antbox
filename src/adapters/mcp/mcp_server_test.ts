import fs from "node:fs/promises";
import { describe, it } from "bdd";
import { expect } from "expect";
import { parse as parseYaml } from "yaml";
import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { InMemoryEventBus } from "adapters/inmem/inmem_event_bus.ts";
import { InMemoryNodeRepository } from "adapters/inmem/inmem_node_repository.ts";
import { InMemoryStorageProvider } from "adapters/inmem/inmem_storage_provider.ts";
import { AspectHierarchy } from "application/aspects/aspect_hierarchy.ts";
import { AspectsService } from "application/aspects/aspects_service.ts";
import { NodeService } from "application/nodes/node_service.ts";
import type { AuthenticationContext } from "application/security/authentication_context.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { Groups } from "domain/users_groups/groups.ts";
import { BadRequestError } from "shared/antbox_error.ts";
import { left, right } from "shared/either.ts";
import { APP_NAME, APP_VERSION } from "shared/app_metadata.ts";
import {
	type JsonRpcResponse,
	MCP_PROTOCOL_VERSION,
	type McpPromptDefinition,
	type McpRequestContext,
	processMcpRequest,
} from "./mcp_server.ts";

function toolResultOf<T = unknown>(
	response: JsonRpcResponse | null,
): ResultEnvelope & { isError?: boolean; structuredContent?: T } {
	if (!response || !response.result || typeof response.result !== "object") {
		throw new Error(`Expected MCP result response, got: ${JSON.stringify(response)}`);
	}
	return response.result as ResultEnvelope & { isError?: boolean; structuredContent?: T };
}

const PROTOCOL_META_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo";

function modernParams(extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		_meta: {
			[PROTOCOL_META_KEY]: MCP_PROTOCOL_VERSION,
			[CAPABILITIES_META_KEY]: {},
		},
		...extra,
	};
}

function modernRequest(
	id: number,
	method: string,
	params: Record<string, unknown> = {},
): Record<string, unknown> {
	return { jsonrpc: "2.0", id, method, params: modernParams(params) };
}

interface ResultEnvelope {
	resultType?: string;
	ttlMs?: number;
	cacheScope?: string;
	_meta?: Record<string, { name?: string; version?: string }>;
	[key: string]: unknown;
}

async function createFixture() {
	const configRepo = new InMemoryConfigurationRepository();
	const repository = new InMemoryNodeRepository();
	const aspectHierarchy = new AspectHierarchy(configRepo);
	const nodeService = new NodeService({
		repository,
		storage: new InMemoryStorageProvider(),
		bus: new InMemoryEventBus(),
		configRepo,
		aspectHierarchy,
	});
	const aspectsService = new AspectsService(configRepo, {
		hierarchy: aspectHierarchy,
		countNodes: (ctx, filters, hierarchy) => nodeService.count(ctx, filters, hierarchy),
	});

	const adminAuthContext: AuthenticationContext = {
		tenant: "default",
		mode: "Direct",
		principal: {
			email: "root@antbox.io",
			groups: [Groups.ADMINS_GROUP_UUID],
		},
	};

	await nodeService.create(adminAuthContext, {
		uuid: "public-folder",
		title: "Public Folder",
		mimetype: Nodes.FOLDER_MIMETYPE,
		parent: Nodes.ROOT_FOLDER_UUID,
		permissions: {
			group: ["Read", "Write", "Export"],
			authenticated: ["Read"],
			anonymous: [],
			advanced: {},
		},
	});

	await nodeService.createFile(
		adminAuthContext,
		new File(["hello from mcp"], "public.txt", { type: "text/plain" }),
		{
			uuid: "public-file",
			parent: "public-folder",
		},
	);

	await nodeService.create(adminAuthContext, {
		uuid: "anonymous-folder",
		title: "Anonymous Folder",
		mimetype: Nodes.FOLDER_MIMETYPE,
		parent: Nodes.ROOT_FOLDER_UUID,
		permissions: {
			group: ["Read", "Write", "Export"],
			authenticated: ["Read"],
			anonymous: ["Read"],
			advanced: {},
		},
	});

	await nodeService.createFile(
		adminAuthContext,
		new File(["hello anonymous"], "anonymous.txt", { type: "text/plain" }),
		{
			uuid: "anonymous-file",
			parent: "anonymous-folder",
		},
	);

	await nodeService.create(adminAuthContext, {
		uuid: "restricted-folder",
		title: "Restricted Folder",
		mimetype: Nodes.FOLDER_MIMETYPE,
		parent: Nodes.ROOT_FOLDER_UUID,
		permissions: {
			group: ["Read", "Write", "Export"],
			authenticated: [],
			anonymous: [],
			advanced: {},
		},
		group: Groups.ADMINS_GROUP_UUID,
	});

	await nodeService.createFile(
		adminAuthContext,
		new File(["top secret"], "secret.txt", { type: "text/plain" }),
		{
			uuid: "restricted-file",
			parent: "restricted-folder",
			group: Groups.ADMINS_GROUP_UUID,
		},
	);

	const memberAuthContext: AuthenticationContext = {
		tenant: "default",
		mode: "Direct",
		principal: {
			email: "user@example.com",
			groups: ["group1"],
		},
	};

	const outsiderAuthContext: AuthenticationContext = {
		tenant: "default",
		mode: "Direct",
		principal: {
			email: "outsider@example.com",
			groups: ["group2"],
		},
	};

	const anonymousAuthContext: AuthenticationContext = {
		tenant: "default",
		mode: "Direct",
		principal: {
			email: "anonymous@antbox.io",
			groups: [],
		},
	};

	const base = {
		tenant: "default",
		nodeService,
		aspectsService,
	};

	return {
		repository,
		nodeService,
		aspectsService,
		adminAuthContext,
		adminContext: {
			...base,
			authContext: adminAuthContext,
			toolsEnabled: true,
		} satisfies McpRequestContext,
		memberContext: {
			...base,
			authContext: memberAuthContext,
			toolsEnabled: true,
		} satisfies McpRequestContext,
		outsiderContext: {
			...base,
			authContext: outsiderAuthContext,
			toolsEnabled: true,
		} satisfies McpRequestContext,
		anonymousContext: {
			...base,
			authContext: anonymousAuthContext,
			toolsEnabled: false,
		} satisfies McpRequestContext,
	};
}

describe("mcp_server", () => {
	it("supports only the 2026-07-28 protocol version", () => {
		expect(MCP_PROTOCOL_VERSION).toBe("2026-07-28");
	});

	it("discovers the modern contract with private zero-ttl cache hints", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(1, "server/discover"),
			fixture.memberContext,
		);

		expect(response?.error).toBeUndefined();
		const result = response?.result as ResultEnvelope & {
			supportedVersions: string[];
			capabilities: { tools?: unknown; prompts?: unknown; resources: unknown };
			instructions: string;
		};

		expect(result.supportedVersions).toEqual(["2026-07-28"]);
		expect(result.capabilities.resources).toBeDefined();
		expect(result.capabilities.tools).toBeDefined();
		expect(result.capabilities.prompts).toBeDefined();
		expect(typeof result.instructions).toBe("string");
		expect(result.resultType).toBe("complete");
		expect(result.ttlMs).toBe(0);
		expect(result.cacheScope).toBe("private");
		expect(result._meta?.[SERVER_INFO_META_KEY]).toEqual({
			name: APP_NAME,
			version: APP_VERSION,
		});
	});

	it("omits tools and prompts capabilities during anonymous discover", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(10, "server/discover"),
			fixture.anonymousContext,
		);

		expect(response?.error).toBeUndefined();
		const result = response?.result as {
			capabilities: { tools?: unknown; prompts?: unknown; resources: unknown };
		};
		expect(result.capabilities.resources).toBeDefined();
		expect(result.capabilities.tools).toBeUndefined();
		expect(result.capabilities.prompts).toBeUndefined();
	});

	it("requires modern request metadata on every request", async () => {
		const fixture = await createFixture();

		const missingMetadata = await processMcpRequest(
			{ jsonrpc: "2.0", id: 20, method: "server/discover" },
			fixture.memberContext,
		);
		expect(missingMetadata?.error?.code).toBe(-32602);
		expect(missingMetadata?.result).toBeUndefined();

		const missingCapabilities = await processMcpRequest(
			{
				jsonrpc: "2.0",
				id: 21,
				method: "tools/list",
				params: { _meta: { [PROTOCOL_META_KEY]: MCP_PROTOCOL_VERSION } },
			},
			fixture.memberContext,
		);
		expect(missingCapabilities?.error?.code).toBe(-32602);
	});

	it("accepts optional clientInfo and trace metadata without trusting identity", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			{
				jsonrpc: "2.0",
				id: 22,
				method: "server/discover",
				params: {
					_meta: {
						[PROTOCOL_META_KEY]: MCP_PROTOCOL_VERSION,
						[CAPABILITIES_META_KEY]: {},
						"io.modelcontextprotocol/clientInfo": {
							name: "root@antbox.io",
							version: "1.0.0",
						},
						"io.modelcontextprotocol/logLevel": "debug",
						traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
						"com.example/vendor": { anything: [1, 2, 3] },
					},
				},
			},
			fixture.anonymousContext,
		);

		expect(response?.error).toBeUndefined();
		const result = response?.result as { capabilities: { tools?: unknown } };
		expect(result.capabilities.tools).toBeUndefined();
	});

	it("rejects malformed known optional metadata but keeps vendor metadata passthrough", async () => {
		const fixture = await createFixture();

		const withMeta = (meta: Record<string, unknown>, id: number) =>
			processMcpRequest(
				{
					jsonrpc: "2.0",
					id,
					method: "server/discover",
					params: {
						_meta: {
							[PROTOCOL_META_KEY]: MCP_PROTOCOL_VERSION,
							[CAPABILITIES_META_KEY]: {},
							...meta,
						},
					},
				},
				fixture.memberContext,
			);

		const malformedClientInfo = await withMeta({
			"io.modelcontextprotocol/clientInfo": { name: "client-without-version" },
		}, 24);
		expect(malformedClientInfo?.error?.code).toBe(-32602);

		const numericTraceparent = await withMeta({ traceparent: 42 }, 26);
		expect(numericTraceparent?.error?.code).toBe(-32602);

		const malformedTraceparentFormat = await withMeta(
			{ traceparent: "not-a-w3c-traceparent" },
			27,
		);
		expect(malformedTraceparentFormat?.error?.code).toBe(-32602);

		const vendorMetadata = await withMeta(
			{ "com.example/vendor": { anything: [1, 2, 3] } },
			28,
		);
		expect(vendorMetadata?.error).toBeUndefined();
	});

	it("accepts every official LoggingLevel and rejects out-of-enum values", async () => {
		const fixture = await createFixture();
		const officialLevels = [
			"debug",
			"info",
			"notice",
			"warning",
			"error",
			"critical",
			"alert",
			"emergency",
		];

		for (const [index, level] of officialLevels.entries()) {
			const response = await processMcpRequest(
				{
					jsonrpc: "2.0",
					id: 100 + index,
					method: "server/discover",
					params: {
						_meta: {
							[PROTOCOL_META_KEY]: MCP_PROTOCOL_VERSION,
							[CAPABILITIES_META_KEY]: {},
							"io.modelcontextprotocol/logLevel": level,
						},
					},
				},
				fixture.memberContext,
			);
			expect(response?.error).toBeUndefined();
		}

		const outOfEnum = await processMcpRequest(
			{
				jsonrpc: "2.0",
				id: 120,
				method: "server/discover",
				params: {
					_meta: {
						[PROTOCOL_META_KEY]: MCP_PROTOCOL_VERSION,
						[CAPABILITIES_META_KEY]: {},
						"io.modelcontextprotocol/logLevel": "verbose",
					},
				},
			},
			fixture.memberContext,
		);
		expect(outOfEnum?.error?.code).toBe(-32602);
	});

	it("rejects unsupported protocol versions with the supported list", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			{
				jsonrpc: "2.0",
				id: 23,
				method: "server/discover",
				params: {
					_meta: {
						[PROTOCOL_META_KEY]: "2025-11-25",
						[CAPABILITIES_META_KEY]: {},
					},
				},
			},
			fixture.memberContext,
		);

		expect(response?.error?.code).toBe(-32022);
		expect(response?.error?.data).toEqual({
			supported: ["2026-07-28"],
			requested: "2025-11-25",
		});
	});

	it("does not support initialize, ping or initialized notifications", async () => {
		const fixture = await createFixture();

		const initializeResponse = await processMcpRequest(
			modernRequest(30, "initialize", { protocolVersion: MCP_PROTOCOL_VERSION }),
			fixture.memberContext,
		);
		expect(initializeResponse?.error?.code).toBe(-32601);

		const pingResponse = await processMcpRequest(
			modernRequest(31, "ping"),
			fixture.memberContext,
		);
		expect(pingResponse?.error?.code).toBe(-32601);

		const initializedAsNotification = await processMcpRequest(
			{
				jsonrpc: "2.0",
				method: "notifications/initialized",
				params: modernParams(),
			},
			fixture.memberContext,
		);
		expect(initializedAsNotification?.error?.code).toBe(-32601);
		expect(initializedAsNotification?.result).toBeUndefined();

		const initializedWithoutMetadata = await processMcpRequest(
			{ jsonrpc: "2.0", method: "notifications/initialized" },
			fixture.memberContext,
		);
		expect(initializedWithoutMetadata?.error?.code).toBe(-32602);

		const unknownNotification = await processMcpRequest(
			{
				jsonrpc: "2.0",
				method: "notifications/unknown",
				params: modernParams(),
			},
			fixture.memberContext,
		);
		expect(unknownNotification?.error?.code).toBe(-32601);
	});

	it("lists available MCP tools deterministically with private cache hints", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(2, "tools/list"),
			fixture.memberContext,
		);

		expect(response?.error).toBeUndefined();

		const result = response?.result as ResultEnvelope & {
			tools: Array<{
				name: string;
				inputSchema: {
					properties?: {
						filters?: {
							anyOf?: Array<Record<string, unknown>>;
						};
					};
				};
			}>;
		};

		const names = result.tools.map((tool) => tool.name);
		expect(names).toEqual([
			"nodes.get",
			"nodes.find",
			"nodes.list",
			"nodes.content",
			"aspects.list",
			"aspects.get",
			"aspects.validate",
			"aspects.upload",
			"aspects.export",
		]);
		expect(result.resultType).toBe("complete");
		expect(result.ttlMs).toBe(300000);
		expect(result.cacheScope).toBe("private");
		expect(result._meta?.[SERVER_INFO_META_KEY]).toEqual({
			name: APP_NAME,
			version: APP_VERSION,
		});

		const nodesFindTool = result.tools.find((tool) => tool.name === "nodes.find");
		const filtersAnyOf = nodesFindTool?.inputSchema.properties?.filters?.anyOf;
		expect(filtersAnyOf?.length).toBe(2);
	});

	it("executes nodes.find tool", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(3, "tools/call", {
				name: "nodes.find",
				arguments: {
					filters: [["parent", "==", "public-folder"]],
					pageSize: 10,
					pageToken: 1,
				},
			}),
			fixture.memberContext,
		);

		expect(response?.error).toBeUndefined();

		const toolResult = response?.result as ResultEnvelope & {
			isError?: boolean;
			structuredContent?: { nodes: Array<{ uuid: string }> };
		};

		expect(toolResult.isError).toBeUndefined();
		expect(toolResult.structuredContent?.nodes).toHaveLength(1);
		expect(toolResult.structuredContent?.nodes[0].uuid).toBe("public-file");
		expect(toolResult.resultType).toBe("complete");
		expect(toolResult._meta?.[SERVER_INFO_META_KEY]).toEqual({
			name: APP_NAME,
			version: APP_VERSION,
		});
	});

	it("executes nodes.list tool", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(31, "tools/call", {
				name: "nodes.list",
				arguments: {
					parent: "public-folder",
				},
			}),
			fixture.memberContext,
		);

		expect(response?.error).toBeUndefined();

		const toolResult = response?.result as {
			isError?: boolean;
			structuredContent?: { nodes: Array<{ uuid: string }> };
		};

		expect(toolResult.isError).toBeUndefined();
		expect(toolResult.structuredContent?.nodes).toHaveLength(1);
		expect(toolResult.structuredContent?.nodes[0].uuid).toBe("public-file");
	});

	it("keeps known-tool business failures as isError results", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(33, "tools/call", {
				name: "nodes.get",
				arguments: { uuid: "missing-node" },
			}),
			fixture.memberContext,
		);

		expect(response?.error).toBeUndefined();
		const toolResult = response?.result as ResultEnvelope & { isError?: boolean };
		expect(toolResult.isError).toBe(true);
		expect(toolResult.resultType).toBe("complete");
	});

	it("returns -32602 for unknown tool names", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(34, "tools/call", { name: "nodes.nope", arguments: {} }),
			fixture.memberContext,
		);

		expect(response?.error?.code).toBe(-32602);
		expect(response?.result).toBeUndefined();
	});

	it("rejects tools/list anonymously", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(11, "tools/list"),
			fixture.anonymousContext,
		);

		expect(response?.error?.code).toBe(-32601);
		expect(response?.error?.message).toBe("Method not found: tools/list");
	});

	it("rejects tools/call anonymously", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(12, "tools/call", {
				name: "nodes.list",
				arguments: {
					parent: "anonymous-folder",
				},
			}),
			fixture.anonymousContext,
		);

		expect(response?.error?.code).toBe(-32601);
		expect(response?.error?.message).toBe("Method not found: tools/call");
	});

	it("lists curated documentation resources and skill:// resources with private cache hints", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(40, "resources/list"),
			fixture.memberContext,
		);

		expect(response?.error).toBeUndefined();

		const result = response?.result as ResultEnvelope & {
			resources: Array<{ uri: string; name: string; description: string; mimeType: string }>;
		};
		const uris = result.resources.map((resource) => resource.uri).sort();

		expect(uris).toEqual([
			"antbox://docs/features",
			"antbox://docs/llms",
			"antbox://docs/node-querying",
			"antbox://docs/nodes-and-aspects",
			"antbox://docs/overview",
			"antbox://docs/webdav",
			"skill://ontology-planner/SKILL.md",
			"skill://ontology-planner/references/aspect-reference.md",
			"skill://ontology-planner/references/rules.md",
		]);
		expect(result.resources.map((resource) => resource.name).sort()).toEqual([
			"features",
			"llms",
			"node-querying",
			"nodes-and-aspects",
			"ontology-planner",
			"ontology-planner-aspect-reference",
			"ontology-planner-rules",
			"overview",
			"webdav",
		]);
		expect(result.resultType).toBe("complete");
		expect(result.ttlMs).toBe(300000);
		expect(result.cacheScope).toBe("private");

		const repeat = await processMcpRequest(
			modernRequest(41, "resources/list"),
			fixture.memberContext,
		);
		expect((repeat?.result as { resources: unknown }).resources).toEqual(result.resources);
	});

	it("lists resource templates with private cache hints", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(42, "resources/templates/list"),
			fixture.memberContext,
		);

		expect(response?.error).toBeUndefined();
		const result = response?.result as ResultEnvelope & {
			resourceTemplates: Array<{ uriTemplate: string }>;
		};
		expect(result.resourceTemplates).toHaveLength(1);
		expect(result.resultType).toBe("complete");
		expect(result.ttlMs).toBe(300000);
		expect(result.cacheScope).toBe("private");
	});

	it("reads feature documentation anonymously with public cache hints", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(43, "resources/read", { uri: "antbox://docs/features" }),
			fixture.anonymousContext,
		);

		expect(response?.error).toBeUndefined();
		const result = response?.result as ResultEnvelope & {
			contents: Array<{ text: string }>;
		};
		expect(result.contents).toHaveLength(1);
		expect(result.contents[0].text).toContain("## Actions");
		expect(result.contents[0].text).toContain("## Extensions");
		expect(result.contents[0].text).toContain("## AI Tools");
		expect(result.resultType).toBe("complete");
		expect(result.ttlMs).toBe(300000);
		expect(result.cacheScope).toBe("public");
	});

	it("reads anonymous node resource with private cache hints", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(44, "resources/read", { uri: "antbox://nodes/anonymous-file" }),
			fixture.anonymousContext,
		);

		expect(response?.error).toBeUndefined();
		const result = response?.result as ResultEnvelope & {
			contents: Array<{ text: string }>;
		};
		expect(result.contents).toHaveLength(1);
		expect(result.contents[0].text).toContain("anonymous-file");
		expect(result.resultType).toBe("complete");
		expect(result.ttlMs).toBe(0);
		expect(result.cacheScope).toBe("private");
	});

	it("reads node resources for authenticated clients", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(4, "resources/read", { uri: "antbox://nodes/anonymous-file" }),
			fixture.memberContext,
		);

		expect(response?.error).toBeUndefined();

		const contents = (response?.result as {
			contents: Array<{ text: string }>;
		}).contents;

		expect(contents).toHaveLength(1);
		expect(contents[0].text).toContain("anonymous-file");
	});

	it("uses -32602 for missing resources", async () => {
		const fixture = await createFixture();

		const response = await processMcpRequest(
			modernRequest(45, "resources/read", { uri: "antbox://docs/getting-started" }),
			fixture.memberContext,
		);

		expect(response?.error?.code).toBe(-32602);
	});

	it("never exposes public cache scope for protected node reads", async () => {
		const fixture = await createFixture();

		// public-file is authenticated-only, so an anonymous read must be denied without leaking content.
		const anonymousRead = await processMcpRequest(
			modernRequest(5, "resources/read", { uri: "antbox://nodes/public-file" }),
			fixture.anonymousContext,
		);
		expect(anonymousRead?.error?.code).toBe(-32602);
		expect(anonymousRead?.result).toBeUndefined();

		const authorizedRead = await processMcpRequest(
			modernRequest(6, "resources/read", { uri: "antbox://nodes/public-file" }),
			fixture.memberContext,
		);
		expect(authorizedRead?.error).toBeUndefined();
		const authorizedResult = authorizedRead?.result as ResultEnvelope & {
			contents: Array<{ text: string }>;
		};
		expect(authorizedResult.contents[0].text).toContain("public-file");
		expect(authorizedResult.cacheScope).toBe("private");
		expect(authorizedResult.ttlMs).toBe(0);

		const outsiderRestricted = await processMcpRequest(
			modernRequest(7, "resources/read", { uri: "antbox://nodes/restricted-file" }),
			fixture.outsiderContext,
		);
		expect(outsiderRestricted?.error?.code).toBe(-32602);
		expect(outsiderRestricted?.result).toBeUndefined();
	});

	describe("prompts", () => {
		const samplePrompt: McpPromptDefinition = {
			name: "sample-prompt",
			description: "A test prompt",
			arguments: [{ name: "mode", description: "Mode", required: false }],
			render: (args) =>
				Promise.resolve({
					description: "A test prompt",
					messages: [{
						role: "user",
						content: { type: "text", text: `mode=${args.mode ?? "default"}` },
					}],
				}),
		};

		it("hides prompts/list and prompts/get when unauthenticated", async () => {
			const fixture = await createFixture();

			const listRes = await processMcpRequest(
				modernRequest(100, "prompts/list"),
				{ ...fixture.anonymousContext, prompts: [samplePrompt] },
			);
			expect(listRes?.error?.code).toBe(-32601);

			const getRes = await processMcpRequest(
				modernRequest(101, "prompts/get", { name: "sample-prompt" }),
				{ ...fixture.anonymousContext, prompts: [samplePrompt] },
			);
			expect(getRes?.error?.code).toBe(-32601);
		});

		it("lists prompts with private cache hints and renders known prompts", async () => {
			const fixture = await createFixture();
			const ctx = { ...fixture.memberContext, prompts: [samplePrompt] };

			const listRes = await processMcpRequest(modernRequest(102, "prompts/list"), ctx);
			expect(listRes?.error).toBeUndefined();
			const listResult = listRes?.result as ResultEnvelope & {
				prompts: Array<{ name: string; description: string; arguments?: unknown[] }>;
			};
			expect(listResult.prompts).toEqual([{
				name: "sample-prompt",
				description: "A test prompt",
				arguments: [{ name: "mode", description: "Mode", required: false }],
			}]);
			expect(listResult.ttlMs).toBe(300000);
			expect(listResult.cacheScope).toBe("private");

			const getRes = await processMcpRequest(
				modernRequest(103, "prompts/get", {
					name: "sample-prompt",
					arguments: { mode: "expand" },
				}),
				ctx,
			);
			expect(getRes?.error).toBeUndefined();
			const getResult = getRes?.result as ResultEnvelope & {
				description: string;
				messages: Array<{ role: string; content: { type: string; text: string } }>;
			};
			expect(getResult.description).toBe("A test prompt");
			expect(getResult.messages).toEqual([{
				role: "user",
				content: { type: "text", text: "mode=expand" },
			}]);

			const unknownRes = await processMcpRequest(
				modernRequest(104, "prompts/get", { name: "does-not-exist" }),
				ctx,
			);
			expect(unknownRes?.error?.code).toBe(-32602);
		});

		it("exposes ontology-planner prompt (respecting mode) and antbox://skills/ontology-planner resource with bundled references", async () => {
			const fixture = await createFixture();

			// Default mcpPrompts lists ontology-planner
			const listRes = await processMcpRequest(
				modernRequest(110, "prompts/list"),
				fixture.memberContext,
			);
			expect(listRes?.error).toBeUndefined();
			const listed = (toolResultOf(listRes) as {
				prompts: Array<{ name: string; arguments?: Array<{ name: string }> }>;
			}).prompts;
			expect(listed.map((p) => p.name)).toContain("ontology-planner");
			const plannerPrompt = listed.find((p) => p.name === "ontology-planner");
			expect(plannerPrompt?.arguments?.some((a) => a.name === "mode")).toBe(true);

			// prompts/get without mode returns SKILL.md body + both references
			const baseRes = await processMcpRequest(
				modernRequest(111, "prompts/get", { name: "ontology-planner" }),
				fixture.memberContext,
			);
			expect(baseRes?.error).toBeUndefined();
			const baseText = (toolResultOf(baseRes) as {
				messages: Array<{ role: string; content: { type: string; text: string } }>;
			}).messages[0].content.text;
			expect(baseText).toContain("# Ontology Planner");
			expect(baseText).toContain("# Antbox Ontology Modeling Rules");
			expect(baseText).toContain("# Antbox Aspect Upload JSON Reference");
			expect(baseText).not.toContain("Requested mode:");

			// prompts/get with mode: "expand" includes the mode directive
			const expandRes = await processMcpRequest(
				modernRequest(112, "prompts/get", {
					name: "ontology-planner",
					arguments: { mode: "expand" },
				}),
				fixture.memberContext,
			);
			expect(expandRes?.error).toBeUndefined();
			const expandText = (toolResultOf(expandRes) as {
				messages: Array<{ content: { text: string } }>;
			}).messages[0].content.text;
			expect(expandText).toContain("Requested mode:** `expand`");

			// Invalid mode -> -32602
			const invalidModeRes = await processMcpRequest(
				modernRequest(113, "prompts/get", {
					name: "ontology-planner",
					arguments: { mode: "invalid" },
				}),
				fixture.memberContext,
			);
			expect(invalidModeRes?.error?.code).toBe(-32602);

			// Resource antbox://skills/ontology-planner returns the same bundled markdown
			const skillRes = await processMcpRequest(
				modernRequest(114, "resources/read", { uri: "antbox://skills/ontology-planner" }),
				fixture.anonymousContext,
			);
			expect(skillRes?.error).toBeUndefined();
			const skillResult = toolResultOf(skillRes) as ResultEnvelope & {
				contents: Array<{ uri: string; mimeType: string; text: string }>;
			};
			expect(skillResult.contents[0].uri).toBe("antbox://skills/ontology-planner");
			expect(skillResult.contents[0].mimeType).toBe("text/markdown");
			expect(skillResult.contents[0].text).toBe(baseText);
			expect(skillResult.cacheScope).toBe("public");
		});

		it("validates the JSON example embedded in ontology-planner/references/aspect-reference.md via aspects.validate", async () => {
			const fixture = await createFixture();
			const refMarkdown = await fs.readFile(
				new URL(
					"../../application/ai/builtin_skills/ontology-planner/references/aspect-reference.md",
					import.meta.url,
				),
				"utf-8",
			);
			const jsonBlock = /```json\r?\n([\s\S]*?)\r?\n```/.exec(refMarkdown);
			expect(jsonBlock).not.toBeNull();
			const exampleAspects = JSON.parse(jsonBlock![1]) as unknown[];
			expect(Array.isArray(exampleAspects)).toBe(true);
			expect(exampleAspects.length).toBeGreaterThanOrEqual(3);

			const validateRes = await processMcpRequest(
				modernRequest(115, "tools/call", {
					name: "aspects.validate",
					arguments: { aspects: exampleAspects },
				}),
				fixture.memberContext,
			);
			const body = toolResultOf<{
				valid: boolean;
				results: Array<{ uuid: string; errors: string[]; warnings: string[] }>;
			}>(validateRes);
			expect(body.isError).toBeUndefined();
			expect(body.structuredContent?.valid).toBe(true);
			for (const item of body.structuredContent?.results ?? []) {
				expect(item.errors).toEqual([]);
				expect(item.warnings).toEqual([]);
			}
		});
	});

	describe("nodes.content tool", () => {
		it("returns stripped body, truncates by code points, reports unindexed nodes, and enforces Read permission", async () => {
			const fixture = await createFixture();

			// Unindexed node (frontmatter only, empty body)
			const unindexedRes = await processMcpRequest(
				modernRequest(200, "tools/call", {
					name: "nodes.content",
					arguments: { uuid: "public-file" },
				}),
				fixture.memberContext,
			);
			expect(unindexedRes?.error).toBeUndefined();
			expect(toolResultOf(unindexedRes).structuredContent)
				.toEqual({ text: "", indexed: false });

			// Indexed node with YAML frontmatter and emoji characters
			await fixture.repository.saveContent("public-file", {
				markdown: "---\ntitle: public.txt\n---\n\nOlá 🚀🌍 mundo",
			});

			const fullRes = await processMcpRequest(
				modernRequest(201, "tools/call", {
					name: "nodes.content",
					arguments: { uuid: "public-file" },
				}),
				fixture.memberContext,
			);
			expect(toolResultOf(fullRes).structuredContent).toEqual({
				text: "Olá 🚀🌍 mundo",
				indexed: true,
				truncated: false,
			});

			// Truncate by code points (must not split emoji surrogate pairs)
			const truncRes = await processMcpRequest(
				modernRequest(202, "tools/call", {
					name: "nodes.content",
					arguments: { uuid: "public-file", maxChars: 6 },
				}),
				fixture.memberContext,
			);
			expect(toolResultOf(truncRes).structuredContent).toEqual({
				text: "Olá 🚀🌍",
				indexed: true,
				truncated: true,
			});

			// Unreadable node returns isError
			const deniedRes = await processMcpRequest(
				modernRequest(203, "tools/call", {
					name: "nodes.content",
					arguments: { uuid: "restricted-file" },
				}),
				fixture.outsiderContext,
			);
			expect(toolResultOf(deniedRes).isError).toBe(true);

			// Invalid maxChars returns isError
			const invalidRes = await processMcpRequest(
				modernRequest(204, "tools/call", {
					name: "nodes.content",
					arguments: { uuid: "public-file", maxChars: 100_000 },
				}),
				fixture.memberContext,
			);
			expect(toolResultOf(invalidRes).isError).toBe(true);
		});
	});

	describe("aspects tools", () => {
		it("aspects.list lists summaries and counts only readable nodes (including descendants) when withUsage is true", async () => {
			const fixture = await createFixture();

			await fixture.aspectsService.createAspect(fixture.adminAuthContext, {
				uuid: "document",
				title: "Document",
				description: "Base doc",
				filters: [],
				properties: [{ name: "date", title: "Date", type: "date" }],
			});
			await fixture.aspectsService.createAspect(fixture.adminAuthContext, {
				uuid: "invoice",
				title: "Invoice",
				description: "Fiscal invoice",
				extends: ["document"],
				locations: ["/Invoices/"],
				locationPolicy: "create-if-missing",
				filters: [],
				properties: [{ name: "amount", title: "Amount", type: "number" }],
			});

			// 1 readable invoice in public-folder, 1 unreadable document in restricted-folder
			await fixture.nodeService.create(fixture.adminAuthContext, {
				title: "Readable Invoice",
				parent: "public-folder",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["invoice"],
				properties: { "document:date": "2026-01-01", "invoice:amount": 100 },
			});
			await fixture.nodeService.create(fixture.adminAuthContext, {
				title: "Secret Document",
				parent: "restricted-folder",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["document"],
				properties: { "document:date": "2026-01-02" },
			});

			const memberRes = await processMcpRequest(
				modernRequest(300, "tools/call", {
					name: "aspects.list",
					arguments: { withUsage: true },
				}),
				fixture.memberContext,
			);
			const memberBody = toolResultOf<{
				aspects: Array<{
					uuid: string;
					extends: string[];
					ownPropertiesCount: number;
					hasLocations: boolean;
					usage?: number;
				}>;
			}>(memberRes).structuredContent!;

			// member cannot read restricted-folder, so document counts 1 (the invoice descendant), invoice counts 1
			const docForMember = memberBody.aspects.find((a) => a.uuid === "document");
			const invForMember = memberBody.aspects.find((a) => a.uuid === "invoice");
			expect(docForMember).toMatchObject({
				uuid: "document",
				extends: [],
				ownPropertiesCount: 1,
				hasLocations: false,
				usage: 1,
			});
			expect(invForMember).toMatchObject({
				uuid: "invoice",
				extends: ["document"],
				ownPropertiesCount: 1,
				hasLocations: true,
				usage: 1,
			});

			// admin can read both -> document usage is 2
			const adminRes = await processMcpRequest(
				modernRequest(301, "tools/call", {
					name: "aspects.list",
					arguments: { withUsage: true },
				}),
				fixture.adminContext,
			);
			const adminBody = toolResultOf<{
				aspects: Array<{ uuid: string; usage?: number }>;
			}>(adminRes).structuredContent!;
			expect(adminBody.aspects.find((a) => a.uuid === "document")?.usage).toBe(2);

			// Invalid argument
			const badRes = await processMcpRequest(
				modernRequest(302, "tools/call", {
					name: "aspects.list",
					arguments: { withUsage: "yes" },
				}),
				fixture.memberContext,
			);
			expect(toolResultOf(badRes).isError).toBe(true);
		});

		it("aspects.get returns full AspectData and effective properties with defining aspect", async () => {
			const fixture = await createFixture();

			await fixture.aspectsService.createAspect(fixture.adminAuthContext, {
				uuid: "document",
				title: "Document",
				description: "Base doc",
				filters: [],
				properties: [{ name: "date", title: "Date", type: "date" }],
			});
			await fixture.aspectsService.createAspect(fixture.adminAuthContext, {
				uuid: "invoice",
				title: "Invoice",
				description: "Invoice",
				extends: ["document"],
				filters: [],
				refinements: { "document:date": { required: true } },
				properties: [{ name: "amount", title: "Amount", type: "number", required: true }],
			});

			const getRes = await processMcpRequest(
				modernRequest(310, "tools/call", {
					name: "aspects.get",
					arguments: { uuid: "invoice" },
				}),
				fixture.memberContext,
			);
			const body = toolResultOf<{
				uuid: string;
				effectiveProperties: Array<{
					key: string;
					definedBy: string;
					inherited: boolean;
					refined: boolean;
				}>;
			}>(getRes);
			expect(body.isError).toBeUndefined();
			expect(body.structuredContent?.uuid).toBe("invoice");
			expect(body.structuredContent?.effectiveProperties).toEqual([
				expect.objectContaining({
					key: "invoice:amount",
					definedBy: "invoice",
					inherited: false,
				}),
				expect.objectContaining({
					key: "document:date",
					definedBy: "document",
					inherited: true,
					refined: true,
				}),
			]);

			const missingRes = await processMcpRequest(
				modernRequest(311, "tools/call", {
					name: "aspects.get",
					arguments: { uuid: "does-not-exist" },
				}),
				fixture.memberContext,
			);
			expect(toolResultOf(missingRes).isError).toBe(true);
		});

		it("aspects.validate validates drafts against existing + draft overlay (extends, cycles, widening refinements, draft targets, invalid locations)", async () => {
			const fixture = await createFixture();

			await fixture.aspectsService.createAspect(fixture.adminAuthContext, {
				uuid: "document",
				title: "Document",
				description: "Base document",
				filters: [],
				properties: [
					{
						name: "status",
						title: "Status",
						type: "string",
						validationList: ["draft", "final"],
					},
				],
			});

			// 1. Valid draft: extends existing `document`, references draft `client` as target, no createdTime/modifiedTime
			const validRes = await processMcpRequest(
				modernRequest(320, "tools/call", {
					name: "aspects.validate",
					arguments: {
						aspects: [
							{
								uuid: "client",
								title: "Client",
								description: "Customer entity",
								properties: [],
							},
							{
								uuid: "invoice",
								title: "Invoice",
								description: "Invoice",
								extends: ["document"],
								refinements: { "document:status": { validationList: ["final"] } },
								locations: ["/Invoices/{document:status}/"],
								properties: [
									{
										name: "customer",
										title: "Customer",
										type: "uuid",
										target: "client",
									},
								],
							},
						],
					},
				}),
				fixture.memberContext,
			);
			const validBody = toolResultOf<{
				valid: boolean;
				results: Array<{ uuid: string; errors: string[]; warnings: string[] }>;
			}>(validRes);
			expect(validBody.isError).toBeUndefined();
			expect(validBody.structuredContent?.valid).toBe(true);
			// Target `client` is in the draft so no "target does not exist" warning!
			const invoiceResult = validBody.structuredContent?.results.find((r) =>
				r.uuid === "invoice"
			);
			expect(invoiceResult?.errors).toEqual([]);
			expect(invoiceResult?.warnings.some((w) => w.includes("client"))).toBe(false);

			// Confirm nothing was saved
			expect(
				(await fixture.aspectsService.getAspect(fixture.adminAuthContext, "invoice")).isLeft(),
			).toBe(true);

			// 2. Cycle within draft
			const cycleRes = await processMcpRequest(
				modernRequest(321, "tools/call", {
					name: "aspects.validate",
					arguments: {
						aspects: [
							{ uuid: "alpha", title: "Alpha", extends: ["beta"], properties: [] },
							{ uuid: "beta", title: "Beta", extends: ["alpha"], properties: [] },
						],
					},
				}),
				fixture.memberContext,
			);
			const cycleBody = toolResultOf<{
				valid: boolean;
				results: Array<{ uuid: string; errors: string[] }>;
			}>(cycleRes).structuredContent!;
			expect(cycleBody.valid).toBe(false);
			expect(
				cycleBody.results.some((r) => r.errors.some((e) => e.toLowerCase().includes("cycle"))),
			).toBe(true);

			// 3. Widening refinement & invalid location (< 3 char literal segment)
			const badRes = await processMcpRequest(
				modernRequest(322, "tools/call", {
					name: "aspects.validate",
					arguments: {
						aspects: [
							{
								uuid: "widening-invoice",
								title: "Widening Invoice",
								description: "Widens validationList",
								extends: ["document"],
								refinements: {
									"document:status": {
										validationList: ["draft", "final", "widened"],
									},
								},
								properties: [],
							},
							{
								uuid: "bad-loc-invoice",
								title: "Bad Loc Invoice",
								description: "Invalid short literal location",
								extends: ["document"],
								locations: ["/AB/"],
								properties: [],
							},
						],
					},
				}),
				fixture.memberContext,
			);
			const badBody = toolResultOf<{
				valid: boolean;
				results: Array<{ uuid: string; errors: string[] }>;
			}>(badRes).structuredContent!;
			expect(badBody.valid).toBe(false);
			expect(
				badBody.results.find((r) => r.uuid === "widening-invoice")?.errors.length,
			).toBeGreaterThan(0);
			expect(
				badBody.results.find((r) => r.uuid === "bad-loc-invoice")?.errors.length,
			).toBeGreaterThan(0);
		});

		it("aspects.upload enforces admin-only, saves parents before children, and saves nothing on validation errors", async () => {
			const fixture = await createFixture();

			// 1. Non-admin -> Forbidden (isError: true)
			const forbiddenRes = await processMcpRequest(
				modernRequest(330, "tools/call", {
					name: "aspects.upload",
					arguments: {
						aspects: [{ uuid: "note", title: "Note", description: "Note", properties: [] }],
					},
				}),
				fixture.memberContext,
			);
			const forbiddenBody = toolResultOf<{ errorCode?: string }>(forbiddenRes);
			expect(forbiddenBody.isError).toBe(true);
			expect(forbiddenBody.structuredContent?.errorCode).toBe("ForbiddenError");

			// 2. Validation error saves NOTHING (even valid sibling aspect in same batch)
			const invalidUploadRes = await processMcpRequest(
				modernRequest(331, "tools/call", {
					name: "aspects.upload",
					arguments: {
						aspects: [
							{ uuid: "good-one", title: "Good One", description: "Valid", properties: [] },
							{
								uuid: "broken-one",
								title: "Broken One",
								extends: ["nonexistent-parent"],
								properties: [],
							},
						],
					},
				}),
				fixture.adminContext,
			);
			expect(toolResultOf(invalidUploadRes).isError).toBe(true);
			expect(
				(await fixture.aspectsService.getAspect(fixture.adminAuthContext, "good-one")).isLeft(),
			).toBe(true);

			// 3. Reverse order [child, parent] -> saved topologically ["parent-doc", "child-invoice"]
			const okRes = await processMcpRequest(
				modernRequest(332, "tools/call", {
					name: "aspects.upload",
					arguments: {
						aspects: [
							{
								uuid: "child-invoice",
								title: "Child Invoice",
								extends: ["parent-doc"],
								properties: [{ name: "total", title: "Total", type: "number" }],
							},
							{
								uuid: "parent-doc",
								title: "Parent Document",
								description: "Base",
								properties: [{ name: "date", title: "Date", type: "date" }],
							},
						],
					},
				}),
				fixture.adminContext,
			);
			const okBody = toolResultOf<{
				saved: string[];
				warnings: Record<string, string[]>;
			}>(okRes);
			expect(okBody.isError).toBeUndefined();
			expect(okBody.structuredContent?.saved).toEqual(["parent-doc", "child-invoice"]);
			// child-invoice has no description -> warning recorded under child-invoice
			expect(okBody.structuredContent?.warnings["child-invoice"]?.length).toBeGreaterThan(0);

			expect(
				(await fixture.aspectsService.getAspect(fixture.adminAuthContext, "parent-doc"))
					.isRight(),
			).toBe(true);
			expect(
				(await fixture.aspectsService.getAspect(fixture.adminAuthContext, "child-invoice"))
					.isRight(),
			).toBe(true);
		});

		it("aspects.export returns Turtle text for stored aspects and drafts, and errors on invalid drafts", async () => {
			const fixture = await createFixture();

			await fixture.aspectsService.createAspect(fixture.adminAuthContext, {
				uuid: "document",
				title: "Documento",
				description: "Base",
				filters: [],
				properties: [{ name: "date", title: "Data", type: "date", required: true }],
			});

			// Stored OWL export (available to non-admin authenticated member)
			const storedOwlRes = await processMcpRequest(
				modernRequest(340, "tools/call", {
					name: "aspects.export",
					arguments: { format: "owl" },
				}),
				fixture.memberContext,
			);
			const storedOwl = toolResultOf(storedOwlRes) as {
				isError?: boolean;
				content: Array<{ type: string; text: string }>;
			};
			expect(storedOwl.isError).toBeUndefined();
			expect(storedOwl.content[0].text).toContain("<urn:antbox:aspect:document> a owl:Class ;");

			// Draft SHACL export with custom baseIri
			const draftShaclRes = await processMcpRequest(
				modernRequest(341, "tools/call", {
					name: "aspects.export",
					arguments: {
						format: "shacl",
						baseIri: "https://example.org/onto/",
						aspects: [
							{
								uuid: "invoice",
								title: "Factura",
								description: "Invoice",
								extends: ["document"],
								properties: [
									{ name: "amount", title: "Valor", type: "number", required: true },
								],
							},
						],
					},
				}),
				fixture.memberContext,
			);
			const draftShacl = toolResultOf(draftShaclRes) as {
				isError?: boolean;
				content: Array<{ type: string; text: string }>;
			};
			expect(draftShacl.isError).toBeUndefined();
			expect(draftShacl.content[0].text).toContain(
				"<https://example.org/onto/shape/invoice> a sh:NodeShape ;",
			);
			expect(draftShacl.content[0].text).toContain(
				"sh:path <https://example.org/onto/property/document/date>",
			);

			// Invalid draft -> isError: true
			const badDraftRes = await processMcpRequest(
				modernRequest(342, "tools/call", {
					name: "aspects.export",
					arguments: {
						format: "owl",
						aspects: [{ uuid: "bad-asp", title: "Bad", extends: ["ghost"], properties: [] }],
					},
				}),
				fixture.memberContext,
			);
			expect(toolResultOf(badDraftRes).isError).toBe(true);
		});

		it("skips existing-node impact checks for non-admins in aspects.validate so secret nodes/values never leak (M1-B1)", async () => {
			const configRepo = new InMemoryConfigurationRepository();
			const repository = new InMemoryNodeRepository();
			const aspectHierarchy = new AspectHierarchy(configRepo);
			let findNodesPageCalls = 0;
			const aspectsService = new AspectsService(configRepo, {
				hierarchy: aspectHierarchy,
				findNodesPage: async (filters, pageSize, pageToken) => {
					findNodesPageCalls++;
					const page = await repository.filter(filters, pageSize, pageToken);
					return right(page.nodes);
				},
				getNode: (uuid) => repository.getById(uuid),
			});
			const nodeService = new NodeService({
				repository,
				storage: new InMemoryStorageProvider(),
				bus: new InMemoryEventBus(),
				configRepo,
				aspectHierarchy,
			});
			const adminAuthContext: AuthenticationContext = {
				tenant: "default",
				mode: "Direct",
				principal: { email: "root@antbox.io", groups: [Groups.ADMINS_GROUP_UUID] },
			};
			const memberAuthContext: AuthenticationContext = {
				tenant: "default",
				mode: "Direct",
				principal: { email: "user@example.com", groups: ["group1"] },
			};

			await aspectsService.createAspect(adminAuthContext, {
				uuid: "base-code",
				title: "Base Code",
				description: "Base",
				filters: [],
				properties: [{ name: "code", title: "Code", type: "string" }],
			});
			await aspectsService.createAspect(adminAuthContext, {
				uuid: "strict-parent",
				title: "Strict Parent",
				description: "Parent with regex refinement",
				extends: ["base-code"],
				filters: [],
				refinements: { "base-code:code": { validationRegex: "^B" } },
				properties: [],
			});
			await aspectsService.createAspect(adminAuthContext, {
				uuid: "child-record",
				title: "Child Record",
				description: "Child",
				extends: ["base-code"],
				filters: [],
				properties: [],
			});

			// Create a secret node in an admin-only folder with property value "ABC123" (fails "^B")
			await nodeService.create(adminAuthContext, {
				uuid: "secret-folder",
				title: "Secret Folder",
				mimetype: Nodes.FOLDER_MIMETYPE,
				parent: Nodes.ROOT_FOLDER_UUID,
				group: Groups.ADMINS_GROUP_UUID,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: [],
					anonymous: [],
					advanced: {},
				},
			});
			await nodeService.create(adminAuthContext, {
				uuid: "secret-node-1",
				title: "Top Secret",
				mimetype: Nodes.META_NODE_MIMETYPE,
				parent: "secret-folder",
				aspects: ["child-record"],
				properties: { "base-code:code": "ABC123" },
			});

			const draft = [{
				uuid: "child-record",
				title: "Child Record",
				description: "Child",
				extends: ["strict-parent"],
				properties: [],
			}];

			// Non-admin: must NOT call findNodesPage, must NOT leak uuid or "ABC123", must warn
			const memberRes = await processMcpRequest(
				modernRequest(350, "tools/call", {
					name: "aspects.validate",
					arguments: { aspects: draft },
				}),
				{
					tenant: "default",
					authContext: memberAuthContext,
					toolsEnabled: true,
					nodeService,
					aspectsService,
				},
			);
			const memberBody = toolResultOf<{
				valid: boolean;
				results: Array<{ uuid: string; errors: string[]; warnings: string[] }>;
			}>(memberRes).structuredContent!;
			const serialized = JSON.stringify(memberBody);
			expect(findNodesPageCalls).toBe(0);
			expect(memberBody.valid).toBe(true);
			expect(serialized).not.toContain("secret-node-1");
			expect(serialized).not.toContain("ABC123");
			expect(memberBody.results[0].warnings).toContain(
				"Existing-node impact checks are only run for administrators",
			);

			// Admin: DOES run the check and reports the conflict
			const adminRes = await processMcpRequest(
				modernRequest(351, "tools/call", {
					name: "aspects.validate",
					arguments: { aspects: draft },
				}),
				{
					tenant: "default",
					authContext: adminAuthContext,
					toolsEnabled: true,
					nodeService,
					aspectsService,
				},
			);
			const adminBody = toolResultOf<{
				valid: boolean;
				results: Array<{ uuid: string; errors: string[]; warnings: string[] }>;
			}>(adminRes).structuredContent!;
			expect(findNodesPageCalls).toBeGreaterThan(0);
			expect(adminBody.valid).toBe(false);
			expect(adminBody.results[0].errors.join("\n")).toContain("secret-node-1");
		});

		it("reports partial failure when aspects.upload fails midway on the second save (M1-M3)", async () => {
			const configRepo = new InMemoryConfigurationRepository();
			const originalSave = configRepo.save.bind(configRepo);
			let saveCount = 0;
			configRepo.save = (collection, data) => {
				if (collection === "aspects") {
					saveCount++;
					if (saveCount === 2) {
						return Promise.resolve(left(new BadRequestError("disk full on second aspect")));
					}
				}
				return originalSave(collection, data);
			};

			const aspectHierarchy = new AspectHierarchy(configRepo);
			const aspectsService = new AspectsService(configRepo, { hierarchy: aspectHierarchy });
			const nodeService = new NodeService({
				repository: new InMemoryNodeRepository(),
				storage: new InMemoryStorageProvider(),
				bus: new InMemoryEventBus(),
				configRepo,
				aspectHierarchy,
			});

			const adminCtx: McpRequestContext = {
				tenant: "default",
				authContext: {
					tenant: "default",
					mode: "Direct",
					principal: { email: "root@antbox.io", groups: [Groups.ADMINS_GROUP_UUID] },
				},
				toolsEnabled: true,
				nodeService,
				aspectsService,
			};

			const res = await processMcpRequest(
				modernRequest(360, "tools/call", {
					name: "aspects.upload",
					arguments: {
						aspects: [
							{
								uuid: "child-aspect",
								title: "Child Aspect",
								description: "Child",
								extends: ["parent-aspect"],
								properties: [],
							},
							{
								uuid: "parent-aspect",
								title: "Parent Aspect",
								description: "Parent",
								properties: [],
							},
						],
					},
				}),
				adminCtx,
			);
			const body = toolResultOf<{
				errorCode: string;
				saved: string[];
				failed: { uuid: string; error: string };
			}>(res);
			expect(body.isError).toBe(true);
			expect(body.structuredContent?.errorCode).toBe("PartialUploadError");
			expect(body.structuredContent?.saved).toEqual(["parent-aspect"]);
			expect(body.structuredContent?.failed.uuid).toBe("child-aspect");
		});

		it("enforces max 200 draft aspects (M1-I1) and strict argument schemas (M1-M2)", async () => {
			const fixture = await createFixture();

			const tooMany = Array.from({ length: 201 }, (_, i) => ({
				uuid: `asp-${String(i).padStart(3, "0")}`,
				title: `Aspect ${i}`,
				properties: [],
			}));
			const overLimitRes = await processMcpRequest(
				modernRequest(370, "tools/call", {
					name: "aspects.validate",
					arguments: { aspects: tooMany },
				}),
				fixture.memberContext,
			);
			expect(toolResultOf(overLimitRes).isError).toBe(true);

			// Unexpected extra keys are rejected by .strict()
			const extraKeyRes = await processMcpRequest(
				modernRequest(371, "tools/call", {
					name: "aspects.list",
					arguments: { withUsage: false, unknownArg: true },
				}),
				fixture.memberContext,
			);
			expect(toolResultOf(extraKeyRes).isError).toBe(true);

			const extraContentRes = await processMcpRequest(
				modernRequest(372, "tools/call", {
					name: "nodes.content",
					arguments: { uuid: "public-file", unexpected: 1 },
				}),
				fixture.memberContext,
			);
			expect(toolResultOf(extraContentRes).isError).toBe(true);
		});
	});

	describe("SEP-2640 skills extension and MCP metadata quality", () => {
		it("advertises io.modelcontextprotocol/skills and serves skill:// resources, skills/list, and skills/get with matching SHA-256 and byte sizes", async () => {
			const fixture = await createFixture();

			// server/discover declares resources + io.modelcontextprotocol/skills + instructions hint
			const discoverRes = await processMcpRequest(
				modernRequest(400, "server/discover"),
				fixture.memberContext,
			);
			const discover = discoverRes?.result as {
				capabilities: {
					resources?: unknown;
					extensions?: Record<string, unknown>;
				};
				instructions: string;
			};
			expect(discover.capabilities.resources).toEqual({});
			expect(discover.capabilities.extensions).toEqual({
				"io.modelcontextprotocol/skills": {},
			});
			expect(discover.instructions).toContain("skill://ontology-planner/SKILL.md");

			// skills/list returns ontology-planner with parsed frontmatter, SHA-256 digests, and integer UTF-8 byte sizes
			const listRes = await processMcpRequest(
				modernRequest(401, "skills/list"),
				fixture.anonymousContext,
			);
			expect(listRes?.error).toBeUndefined();
			const listResult = listRes?.result as ResultEnvelope & {
				skills: Array<{
					uri: string;
					frontmatter: Record<string, unknown>;
					resources: Array<{ uri: string; digest: string; size: number }>;
				}>;
			};
			expect(listResult.resultType).toBe("complete");
			expect(listResult.cacheScope).toBe("private");
			expect(listResult.skills).toHaveLength(1);

			const skill = listResult.skills[0];
			expect(skill.uri).toBe("skill://ontology-planner/SKILL.md");
			expect(skill.frontmatter.name).toBe("ontology-planner");
			expect(skill.resources.map((r) => r.uri)).toEqual([
				"skill://ontology-planner/SKILL.md",
				"skill://ontology-planner/references/rules.md",
				"skill://ontology-planner/references/aspect-reference.md",
			]);

			// skills/get returns the exact same skill object as skills/list
			const getRes = await processMcpRequest(
				modernRequest(402, "skills/get", { uri: "skill://ontology-planner/SKILL.md" }),
				fixture.anonymousContext,
			);
			expect(getRes?.error).toBeUndefined();
			const getResult = getRes?.result as ResultEnvelope & { skill: unknown };
			expect(getResult.skill).toEqual(skill);

			// Read each skill:// file via resources/read and verify SHA-256, UTF-8 byte size, and YAML frontmatter
			const encoder = new TextEncoder();
			for (const entry of skill.resources) {
				const readRes = await processMcpRequest(
					modernRequest(403, "resources/read", { uri: entry.uri }),
					fixture.anonymousContext,
				);
				expect(readRes?.error).toBeUndefined();
				const readResult = readRes?.result as ResultEnvelope & {
					contents: Array<{ uri: string; mimeType: string; text: string }>;
				};
				expect(readResult.contents).toHaveLength(1);
				const content = readResult.contents[0];
				expect(content.uri).toBe(entry.uri);
				expect(content.mimeType).toBe("text/markdown");

				const bytes = encoder.encode(content.text);
				const copy = new Uint8Array(bytes.byteLength);
				copy.set(bytes);
				const digestBuf = await crypto.subtle.digest("SHA-256", copy);
				const expectedHex = Array.from(
					new Uint8Array(digestBuf),
					(b) => b.toString(16).padStart(2, "0"),
				).join("");

				expect(typeof entry.size).toBe("number");
				expect(Number.isInteger(entry.size)).toBe(true);
				expect(entry.size).toBe(bytes.byteLength);
				expect(entry.digest).toBe(`sha256:${expectedHex}`);

				if (entry.uri === "skill://ontology-planner/SKILL.md") {
					expect(content.text.startsWith("---\n")).toBe(true);
					const fmMatch = content.text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
					expect(fmMatch).not.toBeNull();
					expect(parseYaml(fmMatch![1])).toEqual(skill.frontmatter);
				}
			}

			// Section 9 error cases -> -32602
			for (
				const req of [
					modernRequest(404, "resources/read", {
						uri: "skill://ontology-planner/nao-existe.md",
					}),
					modernRequest(405, "skills/get", { uri: "skill://nao-existe/SKILL.md" }),
					modernRequest(406, "skills/get", {
						uri: "skill://ontology-planner/references/rules.md",
					}),
					modernRequest(407, "skills/get", { uri: "antbox://docs/overview" }),
				]
			) {
				const errRes = await processMcpRequest(req, fixture.anonymousContext);
				expect(errRes?.error?.code).toBe(-32602);
				expect(errRes?.result).toBeUndefined();
			}
		});

		it("exposes tool annotations, aspect JSON schemas ($defs), updated doc descriptions, and clean doc links", async () => {
			const fixture = await createFixture();

			const toolsRes = await processMcpRequest(
				modernRequest(410, "tools/list"),
				fixture.memberContext,
			);
			const toolsResult = toolsRes?.result as {
				tools: Array<{
					name: string;
					description: string;
					inputSchema: Record<string, unknown>;
					annotations: {
						readOnlyHint: boolean;
						destructiveHint?: boolean;
						openWorldHint: boolean;
					};
				}>;
			};
			const tools = toolsResult.tools;

			expect(tools.map((t) => t.name)).toEqual([
				"nodes.get",
				"nodes.find",
				"nodes.list",
				"nodes.content",
				"aspects.list",
				"aspects.get",
				"aspects.validate",
				"aspects.upload",
				"aspects.export",
			]);

			for (const tool of tools) {
				expect(tool.annotations.openWorldHint).toBe(false);
				if (tool.name === "aspects.upload") {
					expect(tool.annotations.readOnlyHint).toBe(false);
					expect(tool.annotations.destructiveHint).toBe(true);
					expect(tool.description).toContain("DESTRUCTIVE");
				} else {
					expect(tool.annotations.readOnlyHint).toBe(true);
					expect(tool.annotations.destructiveHint).toBeUndefined();
				}

				if (
					tool.name === "aspects.validate" ||
					tool.name === "aspects.upload" ||
					tool.name === "aspects.export"
				) {
					const defs = tool.inputSchema.$defs as Record<string, unknown> | undefined;
					expect(defs?.aspect).toBeDefined();
					expect(defs?.property).toBeDefined();
				}
			}

			// Verify all 6 antbox://docs/* descriptions and ensure no broken .md links or missing antbox://docs/ targets
			const resourcesRes = await processMcpRequest(
				modernRequest(411, "resources/list"),
				fixture.memberContext,
			);
			const resourcesResult = resourcesRes?.result as {
				resources: Array<{ uri: string; name: string; description: string }>;
			};
			const resources = resourcesResult.resources;
			const exposedDocUris = new Set(
				resources.filter((r) => r.uri.startsWith("antbox://docs/")).map((r) => r.uri),
			);
			expect(exposedDocUris.size).toBe(6);

			const byName = new Map(resources.map((r) => [r.name, r.description]));
			expect(byName.get("overview")).toBe("Executive overview of the Antbox platform");
			expect(byName.get("nodes-and-aspects")).toBe(
				"Reference for node types and fields, aspect JSON schema, property validation, inheritance, auto-filing locations, AI property extraction, and OWL/SHACL export",
			);
			expect(byName.get("node-querying")).toBe(
				"Filter syntax for nodes_find: operators, AND/OR groups, aspect fields, parent-folder filters, full-text and semantic search, pagination. Read before writing complex filters",
			);
			expect(byName.get("features")).toBe(
				"How to write and upload server-side feature modules (actions, HTTP extensions, triggers, AI tools) through the HTTP API. Not executable through MCP",
			);
			expect(byName.get("llms")).toBe(
				"HTTP API playbook for agents: authentication, nodes, aspects, features, users, and agents, with cURL examples. Most operations are not available as MCP tools",
			);
			expect(byName.get("webdav")).toBe("WebDAV desktop mounting guide and protocol details");

			for (const uri of exposedDocUris) {
				const readRes = await processMcpRequest(
					modernRequest(412, "resources/read", { uri }),
					fixture.anonymousContext,
				);
				const readResult = readRes?.result as { contents: Array<{ text: string }> };
				const text = readResult.contents[0].text;
				expect(text).not.toMatch(/\]\([^)]*\.md(?:#[^)]*)?\)/);
				for (const match of text.matchAll(/antbox:\/\/docs\/[a-z0-9-]+/g)) {
					expect(exposedDocUris.has(match[0])).toBe(true);
				}
			}
		});

		it("executes all 4 documented nodes.find examples and matches '0. Importações' with match (not contains)", async () => {
			const fixture = await createFixture();

			for (const aspectUuid of ["import-process", "proforma-document", "goods-invoice"]) {
				const created = await fixture.aspectsService.createAspect(
					fixture.adminAuthContext,
					{
						uuid: aspectUuid,
						title: aspectUuid,
						description: `Aspect ${aspectUuid}`,
						filters: [],
						properties: [],
					},
				);
				expect(created.isRight()).toBe(true);
			}

			const folder = await fixture.nodeService.create(fixture.adminAuthContext, {
				uuid: "imports-root",
				title: "0. Importações",
				mimetype: Nodes.FOLDER_MIMETYPE,
				parent: Nodes.ROOT_FOLDER_UUID,
				aspects: ["import-process"],
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read"],
					anonymous: [],
					advanced: {},
				},
			});
			expect(folder.isRight()).toBe(true);

			// All 4 examples from docs/node-querying.md run without error
			for (
				const args of [
					{ filters: [["aspects", "contains", "import-process"]], pageSize: 50 },
					{
						filters: [
							["title", "match", "factura"],
							["mimetype", "==", "application/pdf"],
						],
					},
					{
						filters: [
							[["aspects", "contains", "proforma-document"]],
							[["aspects", "contains", "goods-invoice"]],
						],
					},
					{ filters: "?pagamento de impostos aduaneiros" },
				]
			) {
				const res = await processMcpRequest(
					modernRequest(420, "tools/call", { name: "nodes.find", arguments: args }),
					fixture.memberContext,
				);
				expect(res?.error).toBeUndefined();
				expect(toolResultOf(res).isError).toBeUndefined();
			}

			// ["title","match","Import"] finds "0. Importações", whereas ["title","contains","Import"] returns empty
			const matchRes = await processMcpRequest(
				modernRequest(421, "tools/call", {
					name: "nodes.find",
					arguments: { filters: [["title", "match", "Import"]] },
				}),
				fixture.memberContext,
			);
			const matchNodes = toolResultOf<{ nodes: Array<{ title: string }> }>(matchRes)
				.structuredContent?.nodes ?? [];
			expect(matchNodes.map((n) => n.title)).toContain("0. Importações");

			const containsRes = await processMcpRequest(
				modernRequest(422, "tools/call", {
					name: "nodes.find",
					arguments: { filters: [["title", "contains", "Import"]] },
				}),
				fixture.memberContext,
			);
			expect(toolResultOf(containsRes).isError).toBeUndefined();
			const containsNodes = toolResultOf<{ nodes: Array<{ title: string }> }>(containsRes)
				.structuredContent?.nodes ?? [];
			expect(containsNodes).toEqual([]);
		});

		it("validates and uploads drafts with valid and invalid $uuid= anchored locations via MCP", async () => {
			const fixture = await createFixture();

			// Valid anchored draft passes validation and uploads cleanly
			const validDraft = [
				{
					uuid: "import-proc",
					title: "Import Process",
					description: "Process container folder.",
					filters: [["mimetype", "==", Nodes.FOLDER_MIMETYPE]],
					properties: [],
				},
				{
					uuid: "import-doc",
					title: "Import Document",
					description: "Document anchored on process.",
					locations: ["$uuid={import-doc:process}/Lotes/", "/Importações/Por classificar/"],
					locationPolicy: "create-if-missing",
					filters: [],
					properties: [
						{
							name: "process",
							title: "Process",
							type: "uuid",
							target: "import-proc",
							required: true,
						},
					],
				},
			];

			const validateOk = await processMcpRequest(
				modernRequest(430, "tools/call", {
					name: "aspects.validate",
					arguments: { aspects: validDraft },
				}),
				fixture.adminContext,
			);
			const validBody = toolResultOf<{
				valid: boolean;
				results: Array<{ uuid: string; errors: string[]; warnings: string[] }>;
			}>(validateOk);
			expect(validBody.isError).toBeUndefined();
			expect(validBody.structuredContent?.valid).toBe(true);
			expect(validBody.structuredContent?.results.every((r) => r.errors.length === 0)).toBe(
				true,
			);

			const uploadOk = await processMcpRequest(
				modernRequest(431, "tools/call", {
					name: "aspects.upload",
					arguments: { aspects: validDraft },
				}),
				fixture.adminContext,
			);
			const uploadBody = toolResultOf<{ saved: string[] }>(uploadOk);
			expect(uploadBody.isError).toBeUndefined();
			expect(uploadBody.structuredContent?.saved).toEqual(["import-proc", "import-doc"]);

			// Invalid anchored drafts (array<uuid> anchor and non-first $uuid=) fail validation
			const invalidDraft = [
				{
					uuid: "bad-array-anchor",
					title: "Bad Array Anchor",
					description: "Array anchor rejected by hierarchy validation.",
					locations: ["$uuid={bad-array-anchor:procs}/"],
					filters: [],
					properties: [
						{ name: "procs", title: "Procs", type: "array", arrayType: "uuid" },
					],
				},
				{
					uuid: "bad-pos-anchor",
					title: "Bad Position Anchor",
					description: "Non-first $uuid= rejected by parser.",
					locations: ["/Importações/$uuid=abc12345/"],
					filters: [],
					properties: [],
				},
			];
			const validateBad = await processMcpRequest(
				modernRequest(432, "tools/call", {
					name: "aspects.validate",
					arguments: { aspects: invalidDraft },
				}),
				fixture.adminContext,
			);
			const badBody = toolResultOf<{
				valid: boolean;
				results: Array<{ uuid: string; errors: string[] }>;
			}>(validateBad);
			expect(badBody.structuredContent?.valid).toBe(false);
			expect(badBody.structuredContent?.results[0].errors.length).toBeGreaterThan(0);
			expect(badBody.structuredContent?.results[1].errors.length).toBeGreaterThan(0);

			// A4: aspects.validate warns with readable node count when adding an anchored location to an aspect with existing nodes
			await fixture.aspectsService.createAspect(fixture.adminAuthContext, {
				uuid: "existing-anchored",
				title: "Existing Anchored",
				description: "Aspect with existing nodes",
				filters: [],
				properties: [{ name: "folder", title: "Folder", type: "uuid", required: true }],
			});
			await fixture.nodeService.create(fixture.adminAuthContext, {
				uuid: "existing-anchored-node",
				title: "Existing Node",
				parent: "public-folder",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["existing-anchored"],
				properties: { "existing-anchored:folder": "public-folder" },
			});

			const validateA4 = await processMcpRequest(
				modernRequest(433, "tools/call", {
					name: "aspects.validate",
					arguments: {
						aspects: [
							{
								uuid: "existing-anchored",
								title: "Existing Anchored",
								description: "Aspect with existing nodes",
								locations: ["$uuid={existing-anchored:folder}/"],
								locationPolicy: "existing",
								filters: [],
								properties: [
									{
										name: "folder",
										title: "Folder",
										type: "uuid",
										required: true,
									},
								],
							},
						],
					},
				}),
				fixture.memberContext,
			);
			const a4Body = toolResultOf<{
				valid: boolean;
				results: Array<{ uuid: string; warnings: string[] }>;
			}>(validateA4);
			expect(a4Body.structuredContent?.valid).toBe(true);
			expect(
				a4Body.structuredContent?.results[0].warnings.some(
					(w) => w.includes("1 existing node(s)") && w.includes("/-/refile"),
				),
			).toBe(true);
		});
	});
});
