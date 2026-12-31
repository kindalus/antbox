import { describe, it } from "bdd";
import { expect } from "expect";
import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { InMemoryEventBus } from "adapters/inmem/inmem_event_bus.ts";
import { InMemoryNodeRepository } from "adapters/inmem/inmem_node_repository.ts";
import { InMemoryStorageProvider } from "adapters/inmem/inmem_storage_provider.ts";
import { NullOCRProvider } from "adapters/ocr/null_ocr_provider.ts";
import type { ChatMessage } from "domain/ai/chat_message.ts";
import {
	CALL_AGENT_FEATURE_UUID,
	EXTRACT_PROPERTIES_FEATURE_UUID,
} from "domain/configuration/builtin_features.ts";
import type { FeatureData } from "domain/configuration/feature_data.ts";
import { EmbeddingCreatedEvent } from "domain/nodes/embedding_created_event.ts";
import { EmbeddingUpdatedEvent } from "domain/nodes/embedding_updated_event.ts";
import type { NodeMetadata } from "domain/nodes/node_metadata.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { Groups } from "domain/users_groups/groups.ts";
import { Users } from "domain/users_groups/users.ts";
import { type AntboxError, BadRequestError, UnknownError } from "shared/antbox_error.ts";
import { type Either, right } from "shared/either.ts";
import type { AuthenticationContext } from "application/security/authentication_context.ts";
import { NodeService } from "application/nodes/node_service.ts";
import { FeaturesEngine } from "./features_engine.ts";
import { FeaturesService } from "./features_service.ts";
import { AspectsService } from "application/aspects/aspects_service.ts";
import { AspectHierarchy } from "application/aspects/aspect_hierarchy.ts";
import {
	type ExtractionReport,
	PropertyExtractionService,
} from "application/aspects/property_extraction_service.ts";
import { NodeAspectRules } from "application/nodes/node_aspect_rules.ts";
import { createRootFolder } from "application/nodes/root_folder.ts";
import { ASPECT_FIELD_EXTRACTOR_AGENT_UUID } from "application/ai/builtin_agents/aspect_field_extractor_agent.ts";
import type { AgentAnswerExecutor } from "./features_engine.ts";

interface Harness {
	repository: InMemoryNodeRepository;
	eventBus: InMemoryEventBus;
	nodeService: NodeService;
	featuresService: FeaturesService;
	aspectsService: AspectsService;
	engine: FeaturesEngine;
}

const adminCtx: AuthenticationContext = {
	tenant: "test",
	mode: "Direct",
	principal: {
		email: Users.ROOT_USER_EMAIL,
		groups: [Groups.ADMINS_GROUP_UUID],
	},
};

class MockAgentsEngine implements AgentAnswerExecutor {
	calls: Array<{ authCtx: AuthenticationContext; agentUuid: string; text: string }> = [];
	internalAnswerImpl: (
		authCtx: AuthenticationContext,
		agentUuid: string,
		text: string,
	) => Promise<Either<AntboxError, ChatMessage>> = (_authCtx, _agentUuid, _text) =>
		Promise.resolve(right({ role: "model", parts: [{ text: "ok" }] }));

	runInternalAnswer(authCtx: AuthenticationContext, agentUuid: string, text: string) {
		this.calls.push({ authCtx, agentUuid, text });
		return this.internalAnswerImpl(authCtx, agentUuid, text);
	}
}

function createHarness(useOCR = false, agentsEngine?: AgentAnswerExecutor): Harness {
	const configRepo = new InMemoryConfigurationRepository();
	const eventBus = new InMemoryEventBus();
	const repository = new InMemoryNodeRepository();
	const aspectHierarchy = new AspectHierarchy(configRepo);
	const nodeService = new NodeService({
		repository,
		storage: new InMemoryStorageProvider(),
		bus: eventBus,
		configRepo,
		aspectHierarchy,
	});
	const featuresService = new FeaturesService({ configRepo });
	const aspectsService = new AspectsService(configRepo, { hierarchy: aspectHierarchy });
	const nodeAspectRules = new NodeAspectRules(
		configRepo,
		(uuid) =>
			uuid === Nodes.ROOT_FOLDER_UUID
				? Promise.resolve(right(createRootFolder()))
				: repository.getById(uuid),
		aspectHierarchy,
	);
	const propertyExtractionService = new PropertyExtractionService({
		nodeService,
		agentsEngine,
		aspectHierarchy,
		nodeAspectRules,
	});
	const engine = new FeaturesEngine({
		featuresService,
		nodeService,
		agentsEngine,
		aspectsService,
		propertyExtractionService,
		ocrProvider: useOCR ? new NullOCRProvider() : undefined,
		eventBus,
	});

	return { repository, eventBus, nodeService, featuresService, aspectsService, engine };
}

function createFeatureRun(
	opts: {
		exposeAction?: boolean;
		runOnCreates?: boolean;
		runManually?: boolean;
		exposeExtension?: boolean;
		exposeAITool?: boolean;
		filters?: unknown[];
		returnType?: string;
		runBody?: string;
	} = {},
): string {
	const { runBody = "return args;" } = opts;

	return `async function(ctx, args) {
		${runBody}
	}`;
}

let featureCounter = 0;

const defaultActionParameters: FeatureData["parameters"] = [
	{
		name: "uuids",
		type: "array",
		arrayType: "string",
		required: true,
		description: "Node UUIDs",
	},
];

function createFeatureInput(
	overrides: Partial<Omit<FeatureData, "uuid" | "createdTime" | "modifiedTime">>,
) {
	featureCounter += 1;
	const parameters = overrides.parameters ??
		(overrides.exposeAction === false ? [] : defaultActionParameters);

	return {
		uuid: `engineFeature${featureCounter}`,
		title: "Test Feature",
		description: "Feature used in tests",
		exposeAction: true,
		runOnCreates: false,
		runOnUpdates: false,
		runOnDeletes: false,
		runOnEmbeddingsCreated: false,
		runOnEmbeddingsUpdated: false,
		runManually: true,
		filters: [],
		exposeExtension: false,
		exposeAITool: false,
		runAs: undefined,
		groupsAllowed: [],
		parameters,
		returnType: "object" as const,
		returnDescription: "Returns test data",
		returnContentType: "application/json",
		tags: ["test"],
		run: createFeatureRun(),
		...overrides,
	};
}

async function createFeature(
	harness: Harness,
	overrides: Partial<Omit<FeatureData, "uuid" | "createdTime" | "modifiedTime">>,
): Promise<string> {
	const featureOrErr = await harness.featuresService.createFeature(
		adminCtx,
		createFeatureInput(overrides),
	);

	expect(featureOrErr.isRight()).toBe(true);
	if (featureOrErr.isLeft()) {
		throw featureOrErr.value;
	}

	return featureOrErr.value.uuid;
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 1000): Promise<boolean> {
	const startedAt = Date.now();

	while (Date.now() - startedAt < timeoutMs) {
		if (await condition()) {
			return true;
		}

		await new Promise((resolve) => setTimeout(resolve, 20));
	}

	return false;
}

async function createInvoiceAspect(harness: Harness): Promise<void> {
	const aspectOrErr = await harness.aspectsService.createAspect(adminCtx, {
		uuid: "invoice-aspect",
		title: "Invoice Aspect",
		description: "Invoice fields",
		filters: [],
		properties: [
			{ name: "invoice-number", title: "Invoice Number", type: "string" },
			{ name: "total-amount", title: "Total Amount", type: "number" },
		],
	});

	expect(aspectOrErr.isRight()).toBe(true);
	if (aspectOrErr.isLeft()) {
		throw aspectOrErr.value;
	}
}

describe("FeaturesEngine", () => {
	it("runAction executes feature and filters uuids by feature filters", async () => {
		const harness = createHarness();

		await harness.nodeService.create(adminCtx, {
			uuid: "features-folder",
			title: "Features Folder",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		await harness.nodeService.createFile(
			adminCtx,
			new File(["allowed content"], "allowed.txt", { type: "text/plain" }),
			{
				uuid: "allowed-file",
				title: "allowed.txt",
				mimetype: "text/plain",
				parent: "features-folder",
			},
		);

		await harness.nodeService.createFile(
			adminCtx,
			new File(["blocked content"], "blocked.jpg", { type: "image/jpeg" }),
			{
				uuid: "blocked-file",
				title: "blocked.jpg",
				mimetype: "image/jpeg",
				parent: "features-folder",
			},
		);

		const featureUuid = await createFeature(harness, {
			filters: [["mimetype", "==", "text/plain"]],
			run: createFeatureRun({
				filters: [["mimetype", "==", "text/plain"]],
				runBody: "return { uuids: args.uuids };",
			}),
		});

		const result = await harness.engine.runAction<{ uuids: string[] }>(
			adminCtx,
			featureUuid,
			["allowed-file", "blocked-file"],
		);

		expect(result.isRight()).toBe(true);
		if (result.isRight()) {
			expect(result.value.uuids).toEqual(["allowed-file"]);
		}
	});

	it("feature filters evaluate @ conditions against the node's parent folder", async () => {
		const harness = createHarness();
		for (const [uuid, title] of [["invoices-folder", "Invoices"], ["other-folder", "Other"]]) {
			await harness.nodeService.create(adminCtx, {
				uuid,
				title,
				mimetype: Nodes.FOLDER_MIMETYPE,
				parent: Nodes.ROOT_FOLDER_UUID,
			});
		}
		for (
			const [uuid, parent] of [["in-invoices", "invoices-folder"], ["in-other", "other-folder"]]
		) {
			await harness.nodeService.createFile(
				adminCtx,
				new File(["content"], `${uuid}.txt`, { type: "text/plain" }),
				{ uuid, title: `${uuid}.txt`, mimetype: "text/plain", parent },
			);
		}

		const filters: FeatureData["filters"] = [
			["@title", "==", "Invoices"],
			["mimetype", "==", "text/plain"],
		];
		const manual = await createFeature(harness, {
			filters,
			run: createFeatureRun({ runBody: "return { uuids: args.uuids };" }),
		});
		const result = await harness.engine.runAction<{ uuids: string[] }>(
			adminCtx,
			manual,
			["in-invoices", "in-other"],
		);
		expect(result.isRight()).toBe(true);
		if (result.isRight()) expect(result.value.uuids).toEqual(["in-invoices"]);

		await createFeature(harness, {
			filters,
			runOnCreates: true,
			runManually: false,
			run: createFeatureRun({
				runBody: `
					await ctx.nodeService.update(args.uuids[0], { description: "tagged" });
					return {};
				`,
			}),
		});
		for (
			const [uuid, parent] of [["new-invoice", "invoices-folder"], ["new-other", "other-folder"]]
		) {
			await harness.nodeService.createFile(
				adminCtx,
				new File(["content"], `${uuid}.txt`, { type: "text/plain" }),
				{ uuid, title: `${uuid}.txt`, mimetype: "text/plain", parent },
			);
		}
		const tagged = (uuid: string) => async () => {
			const node = await harness.nodeService.get(adminCtx, uuid);
			return node.isRight() && node.value.description === "tagged";
		};
		expect(await waitFor(tagged("new-invoice"), 1200)).toBe(true);
		expect(await tagged("new-other")()).toBe(false);
	});

	it("runAction rejects features not exposed as action", async () => {
		const harness = createHarness();
		const featureUuid = await createFeature(harness, {
			exposeAction: false,
			exposeAITool: true,
			run: createFeatureRun({
				exposeAction: false,
				exposeAITool: true,
			}),
		});

		const result = await harness.engine.runAction(adminCtx, featureUuid, []);

		expect(result.isLeft()).toBe(true);
		if (result.isLeft()) {
			expect(result.value).toBeInstanceOf(BadRequestError);
			expect(result.value.message).toContain("not exposed as action");
		}
	});

	it("runAction can call an agent with node metadata and embedded content", async () => {
		const agentsEngine = new MockAgentsEngine();
		const harness = createHarness(false, agentsEngine);

		await harness.nodeService.create(adminCtx, {
			uuid: "agent-folder",
			title: "Agent Folder",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		await harness.nodeService.createFile(
			adminCtx,
			new File(["Agent source content"], "agent.txt", { type: "text/plain" }),
			{
				uuid: "agent-file",
				title: "agent.txt",
				mimetype: "text/plain",
				parent: "agent-folder",
			},
		);
		await harness.repository.saveContent("agent-file", {
			markdown: "---\nuuid: agent-file\ntitle: agent.txt\n---\n\nEmbedded node content",
		});
		await harness.repository.upsertEmbeddings("agent-file", [[1]]);

		const result = await harness.engine.runAction<{
			status: "completed";
			message: ChatMessage;
		}>(
			adminCtx,
			CALL_AGENT_FEATURE_UUID,
			["agent-file"],
			{
				agentUuid: "--rag-agent--",
				prompt: "Summarize this node",
				runSync: true,
			},
		);

		expect(result.isRight()).toBe(true);
		if (result.isRight()) {
			expect(result.value.status).toBe("completed");
			expect(result.value.message.parts[0].text).toBe("ok");
		}

		expect(agentsEngine.calls).toHaveLength(1);
		expect(agentsEngine.calls[0].agentUuid).toBe("--rag-agent--");
		expect(agentsEngine.calls[0].text).toContain("Summarize this node");
		expect(agentsEngine.calls[0].text).toContain("Relevant nodes metadata:");
		expect(agentsEngine.calls[0].text).not.toContain("[ metadata for node 0 ]");
		expect(agentsEngine.calls[0].text).toContain("Embedded node content");
	});

	it("runAction sends the stored frontmatter when no text was extracted", async () => {
		const agentsEngine = new MockAgentsEngine();
		const harness = createHarness(false, agentsEngine);
		await harness.nodeService.create(adminCtx, {
			uuid: "frontmatter-node",
			title: "Frontmatter Node",
			description: "Metadata only node",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		const result = await harness.engine.runAction(adminCtx, CALL_AGENT_FEATURE_UUID, [
			"frontmatter-node",
		], { agentUuid: "--rag-agent--", prompt: "Summarize metadata", runSync: true });

		expect(result.isRight()).toBe(true);
		expect(agentsEngine.calls[0].text).not.toContain("[ metadata for node 0 ]");
		expect(agentsEngine.calls[0].text).toContain("---\nuuid: frontmatter-node");
		expect(agentsEngine.calls[0].text).toContain("description: Metadata only node");
	});

	it("runAction falls back to metadata when stored content is unavailable", async () => {
		const agentsEngine = new MockAgentsEngine();
		const harness = createHarness(false, agentsEngine);

		await harness.nodeService.create(adminCtx, {
			uuid: "metadata-folder",
			title: "Metadata Folder",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		await harness.nodeService.create(adminCtx, {
			uuid: "metadata-node",
			title: "Metadata Node",
			description: "Metadata only node",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: "metadata-folder",
		});
		// Re-adding the records drops their content, like nodes the search migration has not reached.
		const records = harness.repository.records;
		harness.repository.records = records;

		const result = await harness.engine.runAction<{
			status: "completed";
			message: ChatMessage;
		}>(
			adminCtx,
			CALL_AGENT_FEATURE_UUID,
			["metadata-node"],
			{
				agentUuid: "--rag-agent--",
				prompt: "Summarize metadata",
				runSync: true,
			},
		);

		expect(result.isRight()).toBe(true);
		expect(agentsEngine.calls).toHaveLength(1);
		expect(agentsEngine.calls[0].text).toContain("[ metadata for node 0 ]");
		expect(agentsEngine.calls[0].text).toContain("uuid: metadata-node");
		expect(agentsEngine.calls[0].text).toContain("description: Metadata only node");
	});

	it("runAction resolves kebab-case action uuids to camelCase custom features when exact lookup fails", async () => {
		const harness = createHarness();
		const featureOrErr = await harness.featuresService.createFeature(adminCtx, {
			uuid: "camelFeature",
			title: "Camel Feature",
			description: "Feature with camelCase uuid",
			exposeAction: true,
			runOnCreates: false,
			runOnUpdates: false,
			runOnDeletes: false,
			runOnEmbeddingsCreated: false,
			runOnEmbeddingsUpdated: false,
			runManually: true,
			filters: [],
			exposeExtension: false,
			exposeAITool: false,
			runAs: undefined,
			groupsAllowed: [],
			parameters: defaultActionParameters,
			returnType: "object",
			returnDescription: "Returns args",
			returnContentType: "application/json",
			tags: [],
			run: createFeatureRun({ runBody: "return { uuids: args.uuids };" }),
		});
		expect(featureOrErr.isRight()).toBe(true);

		const result = await harness.engine.runAction<{ uuids: string[] }>(
			adminCtx,
			"camel-feature",
			[],
		);

		expect(result.isRight()).toBe(true);
		if (result.isRight()) {
			expect(result.value.uuids).toEqual([]);
		}
	});

	it("auto_tag action is removed and fails like any unknown feature", async () => {
		const harness = createHarness();
		const actions = await harness.featuresService.listActions(adminCtx);
		expect(actions.isRight()).toBe(true);
		if (actions.isRight()) {
			expect(actions.value.some((a) => a.uuid === "auto_tag")).toBe(false);
			expect(actions.value.some((a) => a.uuid === EXTRACT_PROPERTIES_FEATURE_UUID)).toBe(true);
		}

		const res = await harness.engine.runAction(adminCtx, "auto_tag", ["n1"], {
			aspects: ["invoice-aspect"],
		});
		expect(res.isLeft()).toBe(true);
		if (res.isLeft()) {
			expect(res.value.message).toContain("not found");
		}
	});

	it("extract_properties action runs via FeaturesEngine and returns per-node report", async () => {
		const agentsEngine = new MockAgentsEngine();
		agentsEngine.internalAnswerImpl = () =>
			Promise.resolve(
				right({
					role: "model",
					parts: [{
						text: JSON.stringify({
							aspect: "invoice-aspect",
							properties: {
								"invoice-aspect:invoice-number": "INV-123",
								"invoice-aspect:total-amount": "42",
								"invoice-aspect:not-a-real-property": "ignored",
							},
						}),
					}],
				}),
			);
		const harness = createHarness(false, agentsEngine);
		await createInvoiceAspect(harness);

		await harness.nodeService.create(adminCtx, {
			uuid: "invoice-node",
			title: "Invoice Node",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});
		await harness.repository.saveContent("invoice-node", {
			markdown: "---\nuuid: invoice-node\ntitle: Invoice Node\n---\n\nInvoice INV-123 total 42",
		});

		const result = await harness.engine.runAction<ExtractionReport>(
			adminCtx,
			EXTRACT_PROPERTIES_FEATURE_UUID,
			["invoice-node"],
			{ targets: ["invoice-aspect"] },
		);

		expect(result.isRight(), result.isLeft() ? result.value.message : undefined).toBe(true);
		expect(agentsEngine.calls).toHaveLength(1);
		expect(agentsEngine.calls[0].agentUuid).toBe(ASPECT_FIELD_EXTRACTOR_AGENT_UUID);
		expect(agentsEngine.calls[0].text).toContain("Invoice INV-123 total 42");
		expect(agentsEngine.calls[0].text).toContain("invoice-aspect:invoice-number");

		if (result.isRight()) {
			expect(result.value.results).toHaveLength(1);
			expect(result.value.results[0].status).toBe("applied");
			expect(result.value.results[0].modelChoice).toBe("invoice-aspect");
			expect(result.value.results[0].aspect).toBe("invoice-aspect");
			expect(result.value.results[0].filled).toEqual({
				"invoice-aspect:invoice-number": "INV-123",
				"invoice-aspect:total-amount": 42,
			});
		}

		const nodeOrErr = await harness.nodeService.get(adminCtx, "invoice-node");
		expect(nodeOrErr.isRight()).toBe(true);
		if (nodeOrErr.isRight()) {
			expect(nodeOrErr.value.aspects).toEqual(["invoice-aspect"]);
			expect(nodeOrErr.value.properties?.["invoice-aspect:invoice-number"]).toBe("INV-123");
			expect(nodeOrErr.value.properties?.["invoice-aspect:total-amount"]).toBe(42);
			expect(nodeOrErr.value.properties?.["invoice-aspect:not-a-real-property"]).toBeUndefined();
		}
	});

	it("runAction returns immediately when agent action runs in background", async () => {
		const agentsEngine = new MockAgentsEngine();
		let resolveAnswer: (() => void) | undefined;
		const pendingAnswer = new Promise<Either<AntboxError, ChatMessage>>((resolve) => {
			resolveAnswer = () => resolve(right({ role: "model", parts: [{ text: "done" }] }));
		});
		agentsEngine.internalAnswerImpl = () => pendingAnswer;
		const harness = createHarness(false, agentsEngine);

		await harness.nodeService.create(adminCtx, {
			uuid: "background-agent-folder",
			title: "Background Agent Folder",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		await harness.nodeService.createFile(
			adminCtx,
			new File(["Background content"], "background.txt", { type: "text/plain" }),
			{
				uuid: "background-agent-file",
				title: "background.txt",
				mimetype: "text/plain",
				parent: "background-agent-folder",
			},
		);

		try {
			const result = await harness.engine.runAction<{ status: "started" }>(
				adminCtx,
				CALL_AGENT_FEATURE_UUID,
				["background-agent-file"],
				{
					agentUuid: "--rag-agent--",
					prompt: "Run in background",
				},
			);

			expect(result.isRight()).toBe(true);
			if (result.isRight()) {
				expect(result.value.status).toBe("started");
			}

			expect(agentsEngine.calls).toHaveLength(1);
		} finally {
			resolveAnswer?.();
			await pendingAnswer;
		}
	});

	it("runAITool routes built-in NodeService methods", async () => {
		const harness = createHarness();

		await harness.nodeService.create(adminCtx, {
			uuid: "tool-folder",
			title: "Tool Folder",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		const result = await harness.engine.runAITool<NodeMetadata[]>(adminCtx, "NodeService:list", {
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		expect(result.isRight()).toBe(true);
		if (result.isRight()) {
			expect(result.value.some((node) => node.uuid === "tool-folder")).toBe(true);
		}
	});

	it("runAITool returns export error for OcrModel when node is missing", async () => {
		const harness = createHarness(true);

		const result = await harness.engine.runAITool<string>(adminCtx, "OcrModel:ocr", {
			uuid: "missing-node",
		});

		expect(result.isLeft()).toBe(true);
		if (result.isLeft()) {
			expect(result.value.message).toContain("missing-node");
		}
	});

	it("runAITool executes a custom feature with validated parameters", async () => {
		const harness = createHarness();
		const featureUuid = await createFeature(harness, {
			exposeAction: false,
			exposeAITool: true,
			parameters: [
				{ name: "itemCount", type: "number", required: true },
				{ name: "label", type: "string", required: true },
			],
			run: createFeatureRun({
				runBody:
					"return { total: args.itemCount * 2, label: args.label, principal: ctx.authenticationContext.principal.email };",
			}),
		});

		const result = await harness.engine.runAITool<{
			total: number;
			label: string;
			principal: string;
		}>(adminCtx, featureUuid, { itemCount: 4, label: "invoice" });

		expect(result.isRight()).toBe(true);
		if (result.isRight()) {
			expect(result.value).toEqual({
				total: 8,
				label: "invoice",
				principal: Users.ROOT_USER_EMAIL,
			});
		}

		const invalid = await harness.engine.runAITool(adminCtx, featureUuid, {
			itemCount: "four",
			label: "invoice",
		});
		expect(invalid.isLeft()).toBe(true);
	});

	it("runAITool converts non-Error throws to UnknownError", async () => {
		const harness = createHarness();
		const featureUuid = await createFeature(harness, {
			exposeAction: false,
			exposeAITool: true,
			run: createFeatureRun({ runBody: 'throw "feature failed";' }),
		});

		const result = await harness.engine.runAITool(adminCtx, featureUuid, {});

		expect(result.isLeft()).toBe(true);
		if (result.isLeft()) {
			expect(result.value.errorCode).toBe("UnknownError");
			expect(result.value.message).toBe("feature failed");
		}
	});

	it("runAITool rejects a feature not exposed as an AI tool", async () => {
		const harness = createHarness();
		const featureUuid = await createFeature(harness, {
			exposeAction: true,
			exposeAITool: false,
		});

		const result = await harness.engine.runAITool(adminCtx, featureUuid, {});

		expect(result.isLeft()).toBe(true);
		if (result.isLeft()) {
			expect(result.value).toBeInstanceOf(BadRequestError);
			expect(result.value.message).toContain("not exposed as AI tool");
		}
	});

	it("runExtension executes extension features and returns JSON payload", async () => {
		const harness = createHarness();

		const featureUuid = await createFeature(harness, {
			exposeAction: false,
			exposeExtension: true,
			returnType: "object",
			run: createFeatureRun({
				exposeAction: false,
				exposeExtension: true,
				returnType: "object",
				runBody: "return { ok: true, value: args.value ?? null };",
			}),
		});

		const request = new Request("http://localhost/v2/extensions/test", {
			method: "POST",
			headers: new Headers({
				"content-type": "application/json",
			}),
			body: JSON.stringify({ value: "hello" }),
		});

		const response = await harness.engine.runExtension(adminCtx, featureUuid, request);

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("application/json");

		const payload = await response.json() as { ok: boolean; value: string };
		expect(payload).toEqual({ ok: true, value: "hello" });
	});

	it("runExtension exposes the actual sanitized request URL", async () => {
		const harness = createHarness();
		const featureUuid = await createFeature(harness, {
			exposeAction: false,
			exposeExtension: true,
			returnType: "object",
			run: createFeatureRun({
				runBody: `return {
					href: ctx.requestUrl?.href,
					origin: ctx.requestUrl?.origin,
					pathname: ctx.requestUrl?.pathname,
					search: ctx.requestUrl?.search,
				};`,
			}),
		});
		const request = new Request(
			"https://vpim.example/api/extensions/product-detail?api_key=secret&sku=ABC",
			{
				headers: {
					forwarded: "host=attacker.example;proto=http",
					"x-forwarded-host": "attacker.example",
					"x-forwarded-prefix": "/attacker",
				},
			},
		);

		const response = await harness.engine.runExtension(adminCtx, featureUuid, request);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			href: "https://vpim.example/api/extensions/product-detail",
			origin: "https://vpim.example",
			pathname: "/api/extensions/product-detail",
			search: "",
		});
	});

	it("runExtension passes through a native Response from feature code", async () => {
		const harness = createHarness();
		const featureUuid = await createFeature(harness, {
			exposeAction: false,
			exposeExtension: true,
			returnType: "object",
			run: createFeatureRun({
				runBody: `return Response.json(
					{ ok: false, error: "SKU conflict" },
					{ status: 409, headers: { "x-conflict": "sku" } },
				);`,
			}),
		});

		const response = await harness.engine.runExtension(
			adminCtx,
			featureUuid,
			new Request("https://vpim.example/api/extensions/product-detail"),
		);

		expect(response.status).toBe(409);
		expect(response.headers.get("x-conflict")).toBe("sku");
		expect(await response.json()).toEqual({ ok: false, error: "SKU conflict" });
	});

	it("does not expose requestUrl to actions or AI tools", async () => {
		const harness = createHarness();
		const featureUuid = await createFeature(harness, {
			exposeAction: true,
			exposeAITool: true,
			parameters: defaultActionParameters,
			run: createFeatureRun({
				runBody: "return { hasRequestUrl: ctx.requestUrl !== undefined };",
			}),
		});

		const actionResult = await harness.engine.runAction<{ hasRequestUrl: boolean }>(
			adminCtx,
			featureUuid,
			[],
		);
		const aiToolResult = await harness.engine.runAITool<{ hasRequestUrl: boolean }>(
			adminCtx,
			featureUuid,
			{ uuids: [] },
		);

		expect(actionResult.isRight() && actionResult.value.hasRequestUrl).toBe(false);
		expect(aiToolResult.isRight() && aiToolResult.value.hasRequestUrl).toBe(false);
	});

	it("runExtension serializes file, text, and void results", async () => {
		const harness = createHarness();
		const request = () => new Request("http://localhost/v2/extensions/test", { method: "GET" });

		const fileUuid = await createFeature(harness, {
			exposeAction: false,
			exposeExtension: true,
			returnType: "file",
			run: createFeatureRun({
				runBody: 'return new File(["report body"], "report.txt", { type: "text/plain" });',
			}),
		});
		const fileResponse = await harness.engine.runExtension(adminCtx, fileUuid, request());
		expect(fileResponse.status).toBe(200);
		expect(fileResponse.headers.get("Content-Type")).toBe("text/plain");
		expect(fileResponse.headers.get("Content-Disposition")).toBe(
			'attachment; filename="report.txt"',
		);
		await expect(fileResponse.text()).resolves.toBe("report body");

		const textUuid = await createFeature(harness, {
			exposeAction: false,
			exposeExtension: true,
			returnType: "string",
			returnContentType: "text/custom",
			run: createFeatureRun({ runBody: 'return "custom text";' }),
		});
		const textResponse = await harness.engine.runExtension(adminCtx, textUuid, request());
		expect(textResponse.headers.get("Content-Type")).toBe("text/custom");
		await expect(textResponse.text()).resolves.toBe("custom text");

		const voidUuid = await createFeature(harness, {
			exposeAction: false,
			exposeExtension: true,
			returnType: "void",
			run: createFeatureRun({ runBody: "return undefined;" }),
		});
		const voidResponse = await harness.engine.runExtension(adminCtx, voidUuid, request());
		expect(voidResponse.status).toBe(200);
		await expect(voidResponse.text()).resolves.toBe("OK");
	});

	it("runExtension coerces and validates typed parameters", async () => {
		const harness = createHarness();

		const featureUuid = await createFeature(harness, {
			exposeAction: false,
			exposeExtension: true,
			parameters: [
				{ name: "count", type: "number", required: true },
				{ name: "enabled", type: "boolean", required: true },
				{ name: "when", type: "date", required: true },
				{ name: "filters", type: "object", required: true },
				{ name: "tags", type: "array", arrayType: "string", required: true },
			],
			returnType: "object",
			run: createFeatureRun({
				runBody:
					"return { count: args.count, enabled: args.enabled, when: args.when, filters: args.filters, tags: args.tags };",
			}),
		});

		const request = new Request("http://localhost/v2/extensions/test?count=42&enabled=true", {
			method: "POST",
			headers: new Headers({ "content-type": "application/json" }),
			body: JSON.stringify({
				count: "42",
				enabled: "true",
				when: "2025-01-02T03:04:05.000Z",
				filters: '{"status":"open"}',
				tags: '["a","b"]',
			}),
		});

		const response = await harness.engine.runExtension(adminCtx, featureUuid, request);

		const payload = await response.json() as Record<string, unknown>;
		expect(response.status).toBe(200);
		expect(payload).toEqual({
			count: 42,
			enabled: true,
			when: "2025-01-02T03:04:05.000Z",
			filters: { status: "open" },
			tags: ["a", "b"],
		});
	});

	it("runExtension rejects invalid typed parameters before feature execution", async () => {
		const harness = createHarness();

		const featureUuid = await createFeature(harness, {
			exposeAction: false,
			exposeExtension: true,
			parameters: [{ name: "count", type: "number", required: true }],
			returnType: "object",
			run: createFeatureRun({ runBody: "return { ok: true };" }),
		});

		const request = new Request("http://localhost/v2/extensions/test", {
			method: "POST",
			headers: new Headers({ "content-type": "application/json" }),
			body: JSON.stringify({ count: "not-a-number" }),
		});

		const response = await harness.engine.runExtension(adminCtx, featureUuid, request);

		expect(response.status).toBe(400);
		await expect(response.text()).resolves.toBe("Parameter 'count' must be a number");
	});

	it("runExtension returns bad request for malformed JSON bodies", async () => {
		const harness = createHarness();

		const featureUuid = await createFeature(harness, {
			exposeAction: false,
			exposeExtension: true,
			parameters: [],
			returnType: "object",
			run: createFeatureRun({ runBody: "return { ok: true };" }),
		});

		const request = new Request("http://localhost/v2/extensions/test", {
			method: "POST",
			headers: new Headers({ "content-type": "application/json" }),
			body: "{",
		});

		const response = await harness.engine.runExtension(adminCtx, featureUuid, request);

		expect(response.status).toBe(400);
		await expect(response.text()).resolves.toBe("Invalid JSON body");
	});

	it("runExtension validates file parameter content type", async () => {
		const harness = createHarness();

		const featureUuid = await createFeature(harness, {
			exposeAction: false,
			exposeExtension: true,
			parameters: [
				{ name: "upload", type: "file", contentType: "text/plain", required: true },
			],
			returnType: "object",
			run: createFeatureRun({ runBody: "return { ok: true };" }),
		});

		const formData = new FormData();
		formData.set("upload", new File(["image"], "image.png", { type: "image/png" }));

		const request = new Request("http://localhost/v2/extensions/test", {
			method: "POST",
			body: formData,
		});

		const response = await harness.engine.runExtension(adminCtx, featureUuid, request);

		expect(response.status).toBe(400);
		await expect(response.text()).resolves.toBe(
			"Parameter 'upload' must have content type 'text/plain'",
		);
	});

	it("exposes ctx.logger to features", async () => {
		const harness = createHarness();
		const originalInfo = console.info;
		const logged: unknown[][] = [];
		console.info = (...args: unknown[]) => {
			logged.push(args);
		};

		try {
			await harness.nodeService.create(adminCtx, {
				uuid: "logger-folder",
				title: "Logger Folder",
				mimetype: Nodes.FOLDER_MIMETYPE,
				parent: Nodes.ROOT_FOLDER_UUID,
			});

			await harness.nodeService.createFile(
				adminCtx,
				new File(["logger body"], "logger.txt", { type: "text/plain" }),
				{
					uuid: "logger-file",
					title: "logger.txt",
					mimetype: "text/plain",
					parent: "logger-folder",
				},
			);

			const featureUuid = await createFeature(harness, {
				run: createFeatureRun({
					runBody: `
						ctx.logger.info("feature log", args.uuids);
						return { ok: true };
					`,
				}),
			});

			const result = await harness.engine.runAction<{ ok: boolean }>(
				adminCtx,
				featureUuid,
				["logger-file"],
			);

			expect(result.isRight()).toBe(true);
			expect(logged).toHaveLength(1);
			expect(logged[0][0]).toBe("[INFO]");
			expect(logged[0][1]).toBe(`[feature=${featureUuid}] [tenant=test]`);
			expect(logged[0][2]).toBe("feature log");
		} finally {
			console.info = originalInfo;
		}
	});

	it("runs automatic onCreate actions when a node is created", async () => {
		const harness = createHarness();

		await harness.nodeService.create(adminCtx, {
			uuid: "auto-folder",
			title: "Auto Folder",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		await createFeature(harness, {
			runOnCreates: true,
			runManually: false,
			run: createFeatureRun({
				runOnCreates: true,
				runManually: false,
				runBody: `
					if (Array.isArray(args.uuids) && args.uuids.length > 0) {
						await ctx.nodeService.update(args.uuids[0], {
							description: "triggered-by-onCreate",
						});
					}
					return { done: true };
				`,
			}),
		});

		await harness.nodeService.createFile(
			adminCtx,
			new File(["auto body"], "auto.txt", { type: "text/plain" }),
			{
				uuid: "auto-file",
				title: "auto.txt",
				mimetype: "text/plain",
				parent: "auto-folder",
			},
		);

		const updated = await waitFor(async () => {
			const nodeOrErr = await harness.nodeService.get(adminCtx, "auto-file");
			return nodeOrErr.isRight() && nodeOrErr.value.description === "triggered-by-onCreate";
		}, 1200);

		expect(updated).toBe(true);
	});

	it("runs automatic onCreate actions through the action pipeline", async () => {
		const harness = createHarness();

		await harness.nodeService.create(adminCtx, {
			uuid: "auto-pipeline-folder",
			title: "Auto Pipeline Folder",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		await createFeature(harness, {
			runOnCreates: true,
			runManually: false,
			runAs: "--reviewers--",
			run: createFeatureRun({
				runOnCreates: true,
				runManually: false,
				runBody: `
					if (JSON.stringify(ctx.authenticationContext.principal.groups) !== '["--reviewers--"]') {
						throw new Error("runAs must replace the caller groups");
					}
					if (ctx.authenticationContext.principal.email !== "root@antbox.io") {
						throw new Error("runAs must preserve the caller identity");
					}

					if (Array.isArray(args.uuids) && args.uuids.length > 0) {
						await ctx.nodeService.update(args.uuids[0], {
							description: "triggered-via-runAction",
						});
					}

					return { done: true };
				`,
			}),
		});

		await harness.nodeService.createFile(
			adminCtx,
			new File(["auto pipeline body"], "auto-pipeline.txt", { type: "text/plain" }),
			{
				uuid: "auto-pipeline-file",
				title: "auto-pipeline.txt",
				mimetype: "text/plain",
				parent: "auto-pipeline-folder",
			},
		);

		const updated = await waitFor(async () => {
			const nodeOrErr = await harness.nodeService.get(adminCtx, "auto-pipeline-file");
			return nodeOrErr.isRight() && nodeOrErr.value.description === "triggered-via-runAction";
		}, 1200);

		expect(updated).toBe(true);
	});

	it("runs automatic onUpdate actions through the action pipeline", async () => {
		const harness = createHarness();

		await harness.nodeService.create(adminCtx, {
			uuid: "auto-update-folder",
			title: "Auto Update Folder",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		await harness.nodeService.create(adminCtx, {
			uuid: "auto-update-target",
			title: "Auto Update Target",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		await harness.nodeService.createFile(
			adminCtx,
			new File(["update body"], "update.txt", { type: "text/plain" }),
			{
				uuid: "auto-update-file",
				title: "update.txt",
				mimetype: "text/plain",
				parent: "auto-update-folder",
			},
		);

		await createFeature(harness, {
			filters: [["uuid", "==", "auto-update-file"]],
			runOnUpdates: true,
			runManually: false,
			runAs: "--reviewers--",
			run: createFeatureRun({
				runBody: `
					if (!ctx.authenticationContext.principal.groups.includes("--reviewers--")) {
						throw new Error("missing runAs group");
					}

					await ctx.nodeService.update("auto-update-target", {
						description: Array.isArray(args.uuids) ? args.uuids.join(",") : "missing-uuids",
					});

					return { done: true };
				`,
			}),
		});

		await harness.nodeService.update(adminCtx, "auto-update-file", {
			description: "updated-source-node",
		});

		const updated = await waitFor(async () => {
			const nodeOrErr = await harness.nodeService.get(adminCtx, "auto-update-target");
			return nodeOrErr.isRight() && nodeOrErr.value.description === "auto-update-file";
		}, 1200);

		expect(updated).toBe(true);
	});

	it("does not re-trigger automatic onUpdate actions for no-op self updates", async () => {
		const harness = createHarness();
		const globalWithMarker = globalThis as typeof globalThis & {
			__noopSelfUpdateRuns?: number;
		};

		delete globalWithMarker.__noopSelfUpdateRuns;

		try {
			await harness.nodeService.create(adminCtx, {
				uuid: "noop-self-update-node",
				title: "Stable Interaction Title",
				mimetype: Nodes.FOLDER_MIMETYPE,
				parent: Nodes.ROOT_FOLDER_UUID,
			});

			await createFeature(harness, {
				filters: [["uuid", "==", "noop-self-update-node"]],
				runOnUpdates: true,
				runManually: false,
				run: createFeatureRun({
					runBody: `
						globalThis.__noopSelfUpdateRuns = (globalThis.__noopSelfUpdateRuns ?? 0) + 1;
						const uuid = Array.isArray(args.uuids) ? args.uuids[0] : undefined;
						if (uuid) {
							await ctx.nodeService.update(uuid, { title: "Stable Interaction Title" });
						}
						return { done: true };
					`,
				}),
			});

			await harness.nodeService.update(adminCtx, "noop-self-update-node", {
				description: "trigger automatic update",
			});

			const ranOnce = await waitFor(async () => {
				return (globalWithMarker.__noopSelfUpdateRuns ?? 0) >= 1;
			}, 1200);
			expect(ranOnce).toBe(true);

			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(globalWithMarker.__noopSelfUpdateRuns as number | undefined).toBe(1);
		} finally {
			delete globalWithMarker.__noopSelfUpdateRuns;
		}
	});

	it("runs automatic onDelete actions through the action pipeline", async () => {
		const harness = createHarness();

		await harness.nodeService.create(adminCtx, {
			uuid: "auto-delete-folder",
			title: "Auto Delete Folder",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		await harness.nodeService.create(adminCtx, {
			uuid: "auto-delete-target",
			title: "Auto Delete Target",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		await harness.nodeService.createFile(
			adminCtx,
			new File(["delete body"], "delete.txt", { type: "text/plain" }),
			{
				uuid: "auto-delete-file",
				title: "delete.txt",
				mimetype: "text/plain",
				parent: "auto-delete-folder",
			},
		);

		await createFeature(harness, {
			runOnDeletes: true,
			runManually: false,
			runAs: "--reviewers--",
			run: createFeatureRun({
				runBody: `
					if (!ctx.authenticationContext.principal.groups.includes("--reviewers--")) {
						throw new Error("missing runAs group");
					}

					await ctx.nodeService.update("auto-delete-target", {
						description: Array.isArray(args.uuids) ? args.uuids.join(",") : "missing-uuids",
					});

					return { done: true };
				`,
			}),
		});

		await harness.nodeService.delete(adminCtx, "auto-delete-file");

		const updated = await waitFor(async () => {
			const nodeOrErr = await harness.nodeService.get(adminCtx, "auto-delete-target");
			return nodeOrErr.isRight() && nodeOrErr.value.description === "auto-delete-file";
		}, 1200);

		expect(updated).toBe(true);
	});

	it("runs folder create, update, and delete hooks", async () => {
		const harness = createHarness();

		await harness.nodeService.create(adminCtx, {
			uuid: "folder-hook-target",
			title: "Folder Hook Target",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});

		const featureUuid = await createFeature(harness, {
			parameters: [
				...defaultActionParameters,
				{ name: "hook", type: "string", required: true },
			],
			run: createFeatureRun({
				runBody: `
					await ctx.nodeService.update("folder-hook-target", {
						description: args.hook + ":" + args.uuids[0],
					});
					return { done: true };
				`,
			}),
		});

		await harness.nodeService.create(adminCtx, {
			uuid: "hook-parent",
			title: "Hook Parent",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
			onCreate: [`${featureUuid} hook=create`],
			onUpdate: [`${featureUuid} hook=update`],
			onDelete: [`${featureUuid} hook=delete`],
		});

		await harness.nodeService.createFile(
			adminCtx,
			new File(["hook body"], "hooked.txt", { type: "text/plain" }),
			{
				uuid: "hooked-node",
				title: "hooked.txt",
				mimetype: "text/plain",
				parent: "hook-parent",
			},
		);

		const hookRan = (hook: string) =>
			waitFor(async () => {
				const targetOrErr = await harness.nodeService.get(adminCtx, "folder-hook-target");
				return targetOrErr.isRight() &&
					targetOrErr.value.description === `${hook}:hooked-node`;
			});

		expect(await hookRan("create")).toBe(true);

		await harness.nodeService.update(adminCtx, "hooked-node", { description: "updated" });
		expect(await hookRan("update")).toBe(true);

		await harness.nodeService.delete(adminCtx, "hooked-node");
		expect(await hookRan("delete")).toBe(true);
	});

	it("runs embedding created and updated triggers", async () => {
		const harness = createHarness();

		for (const uuid of ["embedding-source", "embedding-trigger-target"]) {
			await harness.nodeService.create(adminCtx, {
				uuid,
				title: uuid,
				mimetype: Nodes.FOLDER_MIMETYPE,
				parent: Nodes.ROOT_FOLDER_UUID,
			});
		}

		for (
			const [trigger, overrides] of [
				["created", { runOnEmbeddingsCreated: true }],
				["updated", { runOnEmbeddingsUpdated: true }],
			] as const
		) {
			await createFeature(harness, {
				...overrides,
				runManually: false,
				run: createFeatureRun({
					runBody: `
						await ctx.nodeService.update("embedding-trigger-target", {
							description: "${trigger}:" + args.uuids[0],
						});
						return { done: true };
					`,
				}),
			});
		}

		harness.eventBus.publish(
			new EmbeddingCreatedEvent("admin@example.com", adminCtx.tenant, "embedding-source"),
		);
		const createdRan = await waitFor(async () => {
			const targetOrErr = await harness.nodeService.get(adminCtx, "embedding-trigger-target");
			return targetOrErr.isRight() &&
				targetOrErr.value.description === "created:embedding-source";
		});
		expect(createdRan).toBe(true);

		harness.eventBus.publish(
			new EmbeddingUpdatedEvent("admin@example.com", adminCtx.tenant, "embedding-source"),
		);
		const updatedRan = await waitFor(async () => {
			const targetOrErr = await harness.nodeService.get(adminCtx, "embedding-trigger-target");
			return targetOrErr.isRight() &&
				targetOrErr.value.description === "updated:embedding-source";
		});
		expect(updatedRan).toBe(true);
	});

	it("does not count unrelated concurrent actions as recursion, including across engines", async () => {
		const harness = createHarness();
		const isolatedHarness = createHarness();
		const isolatedCtx = { ...adminCtx, tenant: "isolated" };
		const globalWithMarker = globalThis as typeof globalThis & {
			__manualActionRuns?: number;
			__automaticActionRuns?: number;
			__releaseRunnableActions?: Promise<void>;
		};
		let releaseRunnableActions: (() => void) | undefined;
		let pendingActions: Array<Promise<Either<AntboxError, unknown>>> = [];

		delete globalWithMarker.__manualActionRuns;
		delete globalWithMarker.__automaticActionRuns;
		globalWithMarker.__releaseRunnableActions = new Promise((resolve) => {
			releaseRunnableActions = resolve;
		});

		try {
			await harness.nodeService.create(adminCtx, {
				uuid: "manual-node",
				title: "Manual Node",
				mimetype: Nodes.FOLDER_MIMETYPE,
				parent: Nodes.ROOT_FOLDER_UUID,
			});

			for (
				const [targetHarness, ctx] of [
					[harness, adminCtx],
					[isolatedHarness, isolatedCtx],
				] as const
			) {
				await targetHarness.nodeService.create(ctx, {
					uuid: "recursive-node",
					title: "Recursive Node",
					mimetype: Nodes.FOLDER_MIMETYPE,
					parent: Nodes.ROOT_FOLDER_UUID,
				});
			}

			const featureUuid = "depthIsolationFeature";
			const featureInput = {
				...createFeatureInput({
					runOnUpdates: true,
					runManually: true,
					run: createFeatureRun({
						runBody: `
							const uuid = Array.isArray(args.uuids) ? args.uuids[0] : undefined;
							if (uuid === "manual-node") {
								globalThis.__manualActionRuns = (globalThis.__manualActionRuns ?? 0) + 1;
								await globalThis.__releaseRunnableActions;
								return { mode: "manual" };
							}

							if (uuid === "recursive-node") {
								globalThis.__automaticActionRuns = (globalThis.__automaticActionRuns ?? 0) + 1;
								return { mode: "automatic" };
							}

							return { mode: "other" };
						`,
					}),
				}),
				uuid: featureUuid,
			};

			for (
				const [targetHarness, ctx] of [
					[harness, adminCtx],
					[isolatedHarness, isolatedCtx],
				] as const
			) {
				const createdOrErr = await targetHarness.featuresService.createFeature(
					ctx,
					featureInput,
				);
				expect(createdOrErr.isRight()).toBe(true);
			}

			pendingActions = Array.from(
				{ length: 4 },
				() => harness.engine.runAction(adminCtx, featureUuid, ["manual-node"]),
			);
			const actionsAreRunning = await waitFor(async () => {
				return (globalWithMarker.__manualActionRuns ?? 0) === 4;
			}, 1200);
			expect(actionsAreRunning).toBe(true);

			await harness.nodeService.update(adminCtx, "recursive-node", {
				description: "same-engine-trigger",
			});
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(globalWithMarker.__automaticActionRuns ?? 0).toBe(1);

			await isolatedHarness.nodeService.update(isolatedCtx, "recursive-node", {
				description: "isolated-engine-trigger",
			});
			const isolatedActionRan = await waitFor(async () => {
				return (globalWithMarker.__automaticActionRuns ?? 0) === 2;
			});
			expect(isolatedActionRan).toBe(true);
		} finally {
			releaseRunnableActions?.();
			await Promise.allSettled(pendingActions);
			delete globalWithMarker.__manualActionRuns;
			delete globalWithMarker.__automaticActionRuns;
			delete globalWithMarker.__releaseRunnableActions;
		}
	});

	it("runs five independent folder classifiers concurrently", async () => {
		const agents = new MockAgentsEngine();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => release = resolve);
		agents.internalAnswerImpl = async () => {
			await gate;
			return right({ role: "model", parts: [{ text: "ok" }] });
		};
		const harness = createHarness(false, agents);
		try {
			await harness.nodeService.create(adminCtx, {
				uuid: "parallel-inbox",
				title: "Parallel Inbox",
				mimetype: Nodes.FOLDER_MIMETYPE,
				parent: Nodes.ROOT_FOLDER_UUID,
				onUpdate: ["call_agent agentUuid=classifier runSync=true prompt='Classify'"],
			});
			for (let i = 0; i < 5; i++) {
				await harness.nodeService.createFile(
					adminCtx,
					new File(["body"], `${i}.txt`, { type: "text/plain" }),
					{
						uuid: `parallel-${i}`,
						parent: "parallel-inbox",
					},
				);
				await harness.nodeService.update(adminCtx, `parallel-${i}`, {
					description: "requested",
				});
				if (i < 4) expect(await waitFor(async () => agents.calls.length === i + 1)).toBe(true);
			}
			expect(await waitFor(async () => agents.calls.length === 5)).toBe(true);
		} finally {
			release();
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
	});

	it("bounds causal self-updates even after ancestor actions have returned", async () => {
		const harness = createHarness();
		await createFeature(harness, {
			runOnUpdates: true,
			run: createFeatureRun({
				runBody: `
				const node = await ctx.nodeService.get(args.uuids[0]);
				const count = Number(node.value.description || 0);
				if (count < 12) await ctx.nodeService.update(args.uuids[0], { description: String(count + 1) });
			`,
			}),
		});
		await harness.nodeService.create(adminCtx, {
			uuid: "causal-loop",
			title: "Causal Loop",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});
		await harness.nodeService.update(adminCtx, "causal-loop", { description: "0" });
		expect(
			await waitFor(async () =>
				(await harness.nodeService.get(adminCtx, "causal-loop")).right.description === "3"
			),
		).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect((await harness.nodeService.get(adminCtx, "causal-loop")).right.description).toBe("3");
		// A new external request starts a new causal chain, even for the same node.
		await harness.nodeService.update(adminCtx, "causal-loop", { description: "4" });
		expect(
			await waitFor(async () =>
				(await harness.nodeService.get(adminCtx, "causal-loop")).right.description === "7"
			),
		).toBe(true);
	});

	it("runs folder embedding hooks only after embeddings, using the current parent", async () => {
		const agents = new MockAgentsEngine();
		const harness = createHarness(false, agents);
		const hook = "call_agent agentUuid=classifier runSync=true prompt='Classify'";
		await harness.nodeService.create(adminCtx, {
			uuid: "embedding-inbox",
			title: "Embedding Inbox",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
			onEmbeddingsCreated: [hook],
			onEmbeddingsUpdated: [hook],
		});
		await harness.nodeService.create(adminCtx, {
			uuid: "embedding-review",
			title: "Embedding Review",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		});
		await harness.nodeService.createFile(
			adminCtx,
			new File(["body"], "body.txt", { type: "text/plain" }),
			{
				uuid: "embedding-child",
				parent: "embedding-inbox",
			},
		);
		await harness.nodeService.update(adminCtx, "embedding-child", {
			description: "metadata only",
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(agents.calls.length).toBe(0);
		harness.eventBus.publish(
			new EmbeddingCreatedEvent(Users.ROOT_USER_EMAIL, adminCtx.tenant, "embedding-child"),
		);
		expect(await waitFor(async () => agents.calls.length === 1)).toBe(true);
		harness.eventBus.publish(
			new EmbeddingUpdatedEvent(Users.ROOT_USER_EMAIL, adminCtx.tenant, "embedding-child"),
		);
		expect(await waitFor(async () => agents.calls.length === 2)).toBe(true);
		await harness.nodeService.update(adminCtx, "embedding-child", { parent: "embedding-review" });
		harness.eventBus.publish(
			new EmbeddingUpdatedEvent(Users.ROOT_USER_EMAIL, adminCtx.tenant, "embedding-child"),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(agents.calls.length).toBe(2);
	});

	it("does not run non-action features from folder onCreate hooks", async () => {
		const harness = createHarness();

		const featureUuid = await createFeature(harness, {
			exposeAction: false,
			exposeExtension: true,
			run: createFeatureRun({
				runBody: `
					if (Array.isArray(args.uuids) && args.uuids.length > 0) {
						await ctx.nodeService.update(args.uuids[0], {
							description: "should-not-run",
						});
					}
					return { done: true };
				`,
			}),
		});

		await harness.nodeService.create(adminCtx, {
			uuid: "hook-folder",
			title: "Hook Folder",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
			onCreate: [featureUuid],
		});

		await harness.nodeService.createFile(
			adminCtx,
			new File(["hook body"], "hook.txt", { type: "text/plain" }),
			{
				uuid: "hook-file",
				title: "hook.txt",
				mimetype: "text/plain",
				parent: "hook-folder",
			},
		);

		await new Promise((resolve) => setTimeout(resolve, 150));

		const nodeOrErr = await harness.nodeService.get(adminCtx, "hook-file");
		expect(nodeOrErr.isRight()).toBe(true);
		if (nodeOrErr.isRight()) {
			expect(nodeOrErr.value.description).toBeUndefined();
		}
	});

	it("resolves ${field} self-references in action filters", async () => {
		const harness = createHarness();

		await harness.aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Invoice",
			description: "Invoice aspect",
			filters: [],
			properties: [
				{ name: "paid", title: "Paid", type: "number" },
				{ name: "total", title: "Total", type: "number" },
			],
		});

		const folder = (await harness.nodeService.create(adminCtx, {
			title: "Invoices",
			mimetype: Nodes.FOLDER_MIMETYPE,
			parent: Nodes.ROOT_FOLDER_UUID,
		})).right;

		const validInv = (await harness.nodeService.create(adminCtx, {
			title: "Valid Invoice",
			mimetype: Nodes.META_NODE_MIMETYPE,
			parent: folder.uuid,
			aspects: ["invoice"],
			properties: { "invoice:paid": 50, "invoice:total": 100 },
		})).right;

		const overpaidInv = (await harness.nodeService.create(adminCtx, {
			title: "Overpaid Invoice",
			mimetype: Nodes.META_NODE_MIMETYPE,
			parent: folder.uuid,
			aspects: ["invoice"],
			properties: { "invoice:paid": 150, "invoice:total": 100 },
		})).right;

		const actionUuid = await createFeature(harness, {
			exposeAction: true,
			filters: [["invoice:paid", "<=", "${invoice:total}"]],
			run: createFeatureRun({
				exposeAction: true,
				filters: [["invoice:paid", "<=", "${invoice:total}"]],
				runBody: `return { received: args.uuids };`,
			}),
		});

		const res = await harness.engine.runAction(adminCtx, actionUuid, [
			validInv.uuid,
			overpaidInv.uuid,
		]);
		expect(res.isRight(), res.isLeft() ? res.value.message : undefined).toBe(true);
		expect(res.right).toEqual({ received: [validInv.uuid] });
	});

	it("catches unexpected exceptions from extract_properties and returns UnknownError (F7/E4)", async () => {
		const configRepo = new InMemoryConfigurationRepository();
		const eventBus = new InMemoryEventBus();
		const repository = new InMemoryNodeRepository();
		const aspectHierarchy = new AspectHierarchy(configRepo);
		const nodeService = new NodeService({
			repository,
			storage: new InMemoryStorageProvider(),
			bus: eventBus,
			configRepo,
			aspectHierarchy,
		});
		const featuresService = new FeaturesService({ configRepo });
		const aspectsService = new AspectsService(configRepo, { hierarchy: aspectHierarchy });
		const throwingExtractionService = {
			extractBatch: () => Promise.reject(new Error("boom")),
		} as unknown as PropertyExtractionService;

		const engine = new FeaturesEngine({
			featuresService,
			nodeService,
			aspectsService,
			propertyExtractionService: throwingExtractionService,
			eventBus,
		});

		const res = await engine.runAction(
			adminCtx,
			EXTRACT_PROPERTIES_FEATURE_UUID,
			["node-1"],
			{ targets: ["doc"] },
		);
		expect(res.isLeft()).toBe(true);
		if (res.isLeft()) {
			expect(res.value).toBeInstanceOf(UnknownError);
			expect(res.value.message).toContain("Action error: boom");
		}
	});
});
