import { describe, it } from "bdd";
import { expect } from "expect";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { InMemoryEventBus } from "adapters/inmem/inmem_event_bus.ts";
import { InMemoryNodeRepository } from "adapters/inmem/inmem_node_repository.ts";
import { InMemoryStorageProvider } from "adapters/inmem/inmem_storage_provider.ts";
import { AgentsEngine } from "application/ai/agents_engine.ts";
import { AgentsService } from "application/ai/agents_service.ts";
import { ASPECT_FIELD_EXTRACTOR_AGENT_UUID } from "application/ai/builtin_agents/aspect_field_extractor_agent.ts";
import { PiAgentSessionRunner } from "application/ai/pi_agent_session.ts";
import { loadPiCodingAgent } from "application/ai/pi_coding_agent.ts";
import type { AgentModelRuntime } from "application/ai/resolve_model.ts";
import type { AgentAnswerExecutor } from "application/features/builtin_feature_executor.ts";
import { FeaturesService } from "application/features/features_service.ts";
import { buildFolderPath } from "application/nodes/node_filing.ts";
import { NodeAspectRules } from "application/nodes/node_aspect_rules.ts";
import { NodeService } from "application/nodes/node_service.ts";
import { createRootFolder } from "application/nodes/root_folder.ts";
import type { AuthenticationContext } from "application/security/authentication_context.ts";
import type { ChatMessage } from "domain/ai/chat_message.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { Groups } from "domain/users_groups/groups.ts";
import { Users } from "domain/users_groups/users.ts";
import { type AntboxError, BadRequestError, ForbiddenError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { AspectHierarchy } from "./aspect_hierarchy.ts";
import { AspectsService } from "./aspects_service.ts";
import {
	parseFirstJsonObject,
	parseModelExtractionResponse,
	PropertyExtractionService,
} from "./property_extraction_service.ts";

const adminCtx: AuthenticationContext = {
	tenant: "test",
	mode: "Direct",
	principal: { email: "admin@test.com", groups: [Groups.ADMINS_GROUP_UUID] },
};

const userCtx: AuthenticationContext = {
	tenant: "test",
	mode: "Direct",
	principal: { email: "user@test.com", groups: ["editors"] },
};

const anonCtx: AuthenticationContext = {
	tenant: "test",
	mode: "Direct",
	principal: { email: Users.ANONYMOUS_USER_EMAIL, groups: [Groups.ANONYMOUS_GROUP_UUID] },
};

class MockExtractorEngine implements AgentAnswerExecutor {
	calls: Array<{ ctx: AuthenticationContext; agentUuid: string; prompt: string }> = [];
	handler: (
		prompt: string,
		callIndex: number,
	) => Promise<Either<AntboxError, ChatMessage>> = () =>
		Promise.resolve(
			right({ role: "model", parts: [{ text: '{"aspect":null,"properties":{}}' }] }),
		);

	runInternalAnswer(ctx: AuthenticationContext, agentUuid: string, text: string) {
		const idx = this.calls.length;
		this.calls.push({ ctx, agentUuid, prompt: text });
		return this.handler(text, idx);
	}
}

async function createFixture() {
	const configRepo = new InMemoryConfigurationRepository();
	const repository = new InMemoryNodeRepository();
	const storage = new InMemoryStorageProvider();
	const bus = new InMemoryEventBus();
	const aspectHierarchy = new AspectHierarchy(configRepo);
	const aspectsService = new AspectsService(configRepo, { hierarchy: aspectHierarchy });
	const nodeService = new NodeService({
		configRepo,
		repository,
		storage,
		bus,
		aspectHierarchy,
	});
	const nodeAspectRules = new NodeAspectRules(
		configRepo,
		(uuid) =>
			uuid === Nodes.ROOT_FOLDER_UUID
				? Promise.resolve(right(createRootFolder()))
				: repository.getById(uuid),
		aspectHierarchy,
	);
	const agentsEngine = new MockExtractorEngine();
	const extractionService = new PropertyExtractionService({
		nodeService,
		agentsEngine,
		aspectHierarchy,
		nodeAspectRules,
	});

	const inbox = (await nodeService.create(adminCtx, {
		title: "Inbox",
		parent: Nodes.ROOT_FOLDER_UUID,
		mimetype: Nodes.FOLDER_MIMETYPE,
		permissions: {
			group: ["Read", "Write", "Export"],
			authenticated: ["Read", "Write", "Export"],
			anonymous: [],
			advanced: {},
		},
	})).right;

	const folderPath = (parentUuid: string) =>
		buildFolderPath(parentUuid, (u) => repository.getById(u));

	return {
		configRepo,
		repository,
		bus,
		aspectHierarchy,
		aspectsService,
		nodeService,
		nodeAspectRules,
		agentsEngine,
		extractionService,
		inboxUuid: inbox.uuid,
		folderPath,
	};
}

describe("PropertyExtractionService", () => {
	it("validates batch requests before calling the model (empty, >10, unknown aspect, anonymous)", async () => {
		const { aspectsService, extractionService, agentsEngine } = await createFixture();

		await aspectsService.createAspect(adminCtx, {
			uuid: "document",
			title: "Document",
			description: "Doc",
			filters: [],
			properties: [],
		});

		const anon = await extractionService.extractBatch(anonCtx, ["n1"], ["document"]);
		expect(anon.isLeft()).toBe(true);
		expect(anon.value).toBeInstanceOf(ForbiddenError);

		const emptyUuids = await extractionService.extractBatch(adminCtx, [], ["document"]);
		expect(emptyUuids.isLeft()).toBe(true);
		expect(emptyUuids.value).toBeInstanceOf(BadRequestError);

		const tooManyUuids = await extractionService.extractBatch(
			adminCtx,
			Array.from({ length: 11 }, (_, i) => `n${i}`),
			["document"],
		);
		expect(tooManyUuids.isLeft()).toBe(true);
		expect(tooManyUuids.value).toBeInstanceOf(BadRequestError);

		const emptyTargets = await extractionService.extractBatch(adminCtx, ["n1"], []);
		expect(emptyTargets.isLeft()).toBe(true);
		expect(emptyTargets.value).toBeInstanceOf(BadRequestError);

		const tooManyTargets = await extractionService.extractBatch(
			adminCtx,
			["n1"],
			Array.from({ length: 11 }, (_, i) => `asp-${i}`),
		);
		expect(tooManyTargets.isLeft()).toBe(true);
		expect(tooManyTargets.value).toBeInstanceOf(BadRequestError);

		const unknown = await extractionService.extractBatch(adminCtx, ["n1"], [
			"document",
			"ghost",
		]);
		expect(unknown.isLeft()).toBe(true);
		if (unknown.isLeft()) {
			expect(unknown.value).toBeInstanceOf(BadRequestError);
			expect(unknown.value.message).toBe("Unknown aspect(s): ghost");
		}

		expect(agentsEngine.calls).toHaveLength(0);
	});

	it("runs the E1.5 scenario: single LLM call, model choice, reference lookup, specificity, auto-filing, and closed codes", async () => {
		const {
			aspectsService,
			nodeService,
			repository,
			agentsEngine,
			extractionService,
			inboxUuid,
			folderPath,
		} = await createFixture();

		await aspectsService.createAspect(adminCtx, {
			uuid: "client",
			title: "Cliente",
			description: "Customer entity",
			filters: [],
			properties: [],
		});
		await aspectsService.createAspect(adminCtx, {
			uuid: "document",
			title: "Documento",
			description: "Base document",
			labels: { en: "Document", pt: "Documento" },
			filters: [],
			properties: [{ name: "date", title: "Data", type: "date", required: true }],
		});
		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Fiscal invoice issued to a customer",
			scopeNote: "Does not include proforma invoices",
			aliases: ["fatura", "factura comercial"],
			labels: { en: "Invoice" },
			extends: ["document"],
			locationPolicy: "create-if-missing",
			locations: [
				"/Facturas/{document:date, yyyy}/{document:date, yyyy-MM-dd} - {invoice:customer.title, %.10s}",
			],
			filters: [],
			properties: [
				{ name: "amount", title: "Valor", type: "number", required: true },
				{
					name: "customer",
					title: "Cliente",
					type: "uuid",
					target: "client",
					required: true,
				},
				{
					name: "nif",
					title: "NIF",
					type: "string",
					validationRegex: "^[0-9]{9}$",
				},
			],
		});
		await aspectsService.createAspect(adminCtx, {
			uuid: "receipt",
			title: "Recibo",
			description: "Payment receipt",
			extends: ["document"],
			filters: [],
			properties: [{ name: "number", title: "Número", type: "string", required: true }],
		});

		const clientNode = (await nodeService.create(adminCtx, {
			title: "Clínica Veterinária Novavet",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["client"],
		})).right;

		const scan = (await nodeService.createFile(
			adminCtx,
			new File(["pdf"], "scan.pdf", { type: "application/pdf" }),
			{ title: "scan.pdf", parent: inboxUuid },
		)).right;
		await repository.saveContent(scan.uuid, {
			markdown:
				"---\ntitle: scan.pdf\n---\n\nFactura emitida a 2026-08-15 para Clínica Veterinária Novavet. Total: 125000.",
		});

		agentsEngine.handler = () =>
			Promise.resolve(
				right({
					role: "model",
					parts: [{
						text: JSON.stringify({
							aspect: "invoice",
							properties: {
								"document:date": "2026-08-15",
								"invoice:amount": "125000",
								"invoice:customer": "Clínica Veterinária Novavet",
								"invoice:nif": "12A",
								"receipt:number": "IGNORED-OTHER-ASPECT",
							},
						}),
					}],
				}),
			);

		const reportOrErr = await extractionService.extractBatch(
			adminCtx,
			[scan.uuid],
			["receipt", "invoice", "document", "invoice"],
		);
		expect(reportOrErr.isRight(), reportOrErr.isLeft() ? reportOrErr.value.message : undefined)
			.toBe(true);
		if (reportOrErr.isLeft()) return;

		// Single LLM call with full qualified keys, vocabulary (no labels)
		expect(agentsEngine.calls).toHaveLength(1);
		expect(agentsEngine.calls[0].agentUuid).toBe(ASPECT_FIELD_EXTRACTOR_AGENT_UUID);
		const prompt = agentsEngine.calls[0].prompt;
		expect(prompt).toContain("Scope note: Does not include proforma invoices");
		expect(prompt).toContain("Aliases: fatura, factura comercial");
		expect(prompt).not.toContain("labels");
		expect(prompt).toContain("- document:date");
		expect(prompt).toContain("- invoice:amount");
		expect(prompt).toContain('- invoice:customer (reference to "client", required)');
		expect(prompt).toContain("- receipt:number");
		expect(prompt.split("- document:date").length - 1).toBe(1);

		const item = reportOrErr.value.results[0];
		expect(item.status).toBe("applied");
		expect(item.modelChoice).toBe("invoice");
		expect(item.aspect).toBe("invoice");
		expect(item.reason).toBeUndefined();
		expect(item.filled).toEqual({
			"document:date": "2026-08-15",
			"invoice:amount": 125000,
			"invoice:customer": clientNode.uuid,
		});
		expect(item.discarded).toEqual([
			{ key: "invoice:nif", value: "12A", reason: "validationRegex" },
		]);
		expect(item.rejectedTargets).toEqual([
			{ aspect: "receipt", reason: "not_chosen" },
			{ aspect: "document", reason: "superseded", detail: "invoice" },
		]);
		expect(item.truncated).toBe(false);
		expect(item.title).toBe("2026-08-15 - Clínica Ve.pdf");
		expect(await folderPath(item.parent!)).toBe("/Facturas/2026");

		const persisted = (await nodeService.get(adminCtx, scan.uuid)).right;
		expect(persisted.aspects).toEqual(["invoice"]);
		expect(persisted.properties).toEqual({
			"document:date": "2026-08-15",
			"invoice:amount": 125000,
			"invoice:customer": clientNode.uuid,
		});
	});

	it("enforces model aspect choice: null -> model_no_match, unknown -> invalid_response, invalid choice falls back to valid ancestor (never another branch), and calls model even for a single candidate with no properties", async () => {
		const {
			aspectsService,
			nodeService,
			repository,
			agentsEngine,
			extractionService,
			inboxUuid,
		} = await createFixture();

		await aspectsService.createAspect(adminCtx, {
			uuid: "document",
			title: "Documento",
			description: "Base document",
			filters: [],
			properties: [{ name: "date", title: "Date", type: "date", required: true }],
		});
		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["document"],
			filters: [],
			properties: [{ name: "amount", title: "Amount", type: "number", required: true }],
		});
		await aspectsService.createAspect(adminCtx, {
			uuid: "loose-other",
			title: "Loose Other",
			description: "Unrelated branch with no required properties",
			filters: [],
			properties: [],
		});

		const node = (await nodeService.create(adminCtx, {
			title: "Letter",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		await repository.saveContent(node.uuid, { markdown: "Just a letter dated 2026-08-15" });

		// 1. Model returns aspect: null -> no_match / model_no_match (even though loose-other has 0 required props!)
		agentsEngine.handler = () =>
			Promise.resolve(
				right({ role: "model", parts: [{ text: '{"aspect":null,"properties":{}}' }] }),
			);
		const nullRes = await extractionService.extract(adminCtx, node.uuid, [
			"invoice",
			"loose-other",
			"document",
		]);
		expect(nullRes.isRight()).toBe(true);
		expect(nullRes.right).toMatchObject({
			status: "no_match",
			modelChoice: null,
			reason: "model_no_match",
		});
		expect((await nodeService.get(adminCtx, node.uuid)).right.aspects ?? []).toEqual([]);

		// 2. Model returns an aspect outside candidates -> failed / invalid_response
		agentsEngine.handler = () =>
			Promise.resolve(
				right({
					role: "model",
					parts: [{ text: '{"aspect":"invented-aspect","properties":{}}' }],
				}),
			);
		const outsideRes = await extractionService.extract(adminCtx, node.uuid, [
			"invoice",
			"document",
		]);
		expect(outsideRes.isRight()).toBe(true);
		expect(outsideRes.right).toMatchObject({
			status: "failed",
			reason: "invalid_response",
		});

		// 3. Model chooses `invoice` (missing required amount), `loose-other` is another branch with
		// 0 required props -> falls back ONLY to ancestor `document` (never `loose-other`)!
		agentsEngine.handler = () =>
			Promise.resolve(
				right({
					role: "model",
					parts: [{
						text: JSON.stringify({
							aspect: "invoice",
							properties: { "document:date": "2026-08-15" },
						}),
					}],
				}),
			);
		const fallbackRes = await extractionService.extract(adminCtx, node.uuid, [
			"loose-other",
			"invoice",
			"document",
		]);
		expect(fallbackRes.isRight()).toBe(true);
		expect(fallbackRes.right).toMatchObject({
			status: "applied",
			modelChoice: "invoice",
			aspect: "document",
			filled: { "document:date": "2026-08-15" },
		});
		expect(fallbackRes.right.rejectedTargets).toEqual([
			{ aspect: "loose-other", reason: "not_chosen" },
			expect.objectContaining({ aspect: "invoice", reason: "invalid" }),
		]);

		// 4. Single candidate with 0 properties to ask -> STILL calls the model to confirm aspect!
		const callsBefore = agentsEngine.calls.length;
		agentsEngine.handler = () =>
			Promise.resolve(
				right({
					role: "model",
					parts: [{ text: '{"aspect":"loose-other","properties":{}}' }],
				}),
			);
		const singleNode = (await nodeService.create(adminCtx, {
			title: "Single Candidate",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		await repository.saveContent(singleNode.uuid, { markdown: "Some content" });

		const singleRes = await extractionService.extract(adminCtx, singleNode.uuid, ["loose-other"]);
		expect(agentsEngine.calls.length).toBe(callsBefore + 1);
		expect(singleRes.isRight()).toBe(true);
		expect(singleRes.right).toMatchObject({
			status: "applied",
			modelChoice: "loose-other",
			aspect: "loose-other",
		});
	});

	it("applies tenant limits (limit_exceeded) and publishes usage on runInternalAnswer", async () => {
		const {
			configRepo,
			repository,
			bus,
			aspectHierarchy,
			aspectsService,
			nodeService,
			nodeAspectRules,
			inboxUuid,
		} = await createFixture();

		await aspectsService.createAspect(adminCtx, {
			uuid: "note",
			title: "Nota",
			description: "Simple note",
			filters: [],
			properties: [],
		});
		const doc = (await nodeService.create(adminCtx, {
			title: "Note 1",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		await repository.saveContent(doc.uuid, { markdown: "Short note body" });

		const pi = await loadPiCodingAgent();
		const faux = fauxProvider({ provider: "extract-limit-test" });
		faux.setResponses([
			fauxAssistantMessage('{"aspect":"note","properties":{}}'),
		]);
		const codingRuntime = await pi.ModelRuntime.create({
			credentials: new (await import("@earendil-works/pi-ai")).InMemoryCredentialStore(),
			modelsPath: null,
			modelsStore: new (await import("@earendil-works/pi-ai")).InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		codingRuntime.registerNativeProvider(faux.provider);
		const model = faux.getModel();
		const modelRuntime: AgentModelRuntime = {
			codingRuntime,
			streamFn: (m, c, o) => codingRuntime.streamSimple(m, c, o),
			resolveModel: () => model,
			listModels: () => [model],
			getApiKey: () => Promise.resolve(undefined),
			isConfigured: () => Promise.resolve(true),
		};

		let blockLimit = true;
		const usageEvents: unknown[] = [];
		bus.subscribe("AgentInteractionCompletedEvent", {
			handle: (evt) => {
				usageEvents.push(evt);
			},
		});

		const realAgentsEngine = new AgentsEngine({
			agentsService: new AgentsService({ configRepo }),
			featuresService: new FeaturesService({ configRepo }),
			nodeService,
			aspectsService,
			defaultModel: [model.id],
			modelRuntime,
			sessionRunner: new PiAgentSessionRunner(codingRuntime, 5_000),
			skills: [],
			eventBus: bus,
			tenantLimitsGuard: {
				ensureCanCreateFile: () => Promise.resolve(right(undefined)),
				ensureCanUpdateFile: () => Promise.resolve(right(undefined)),
				ensureCanRunAgent: () =>
					Promise.resolve(
						blockLimit
							? left(new ForbiddenError("Agent token limit exceeded for the current month"))
							: right(undefined),
					),
			},
		});

		const svc = new PropertyExtractionService({
			nodeService,
			agentsEngine: realAgentsEngine,
			aspectHierarchy,
			nodeAspectRules,
		});

		// When over token limit -> status: failed, reason: limit_exceeded, model NOT called
		const blocked = await svc.extract(adminCtx, doc.uuid, ["note"]);
		expect(blocked.isRight()).toBe(true);
		expect(blocked.right).toMatchObject({
			status: "failed",
			reason: "limit_exceeded",
		});
		expect(faux.state.callCount).toBe(0);

		// When within limit -> model runs and publishes usage event
		blockLimit = false;
		const ok = await svc.extract(adminCtx, doc.uuid, ["note"]);
		expect(ok.isRight()).toBe(true);
		expect(ok.right).toMatchObject({ status: "applied", aspect: "note" });
		expect(faux.state.callCount).toBe(1);
		expect(usageEvents.length).toBe(1);
	});

	it("skips readonly and already-filled properties and never overwrites existing values", async () => {
		const {
			aspectsService,
			nodeService,
			repository,
			agentsEngine,
			extractionService,
			inboxUuid,
		} = await createFixture();

		await aspectsService.createAspect(adminCtx, {
			uuid: "contract",
			title: "Contrato",
			description: "Contract",
			filters: [],
			properties: [
				{ name: "code", title: "Código", type: "string", readonly: true },
				{ name: "title-note", title: "Nota", type: "string" },
				{ name: "summary", title: "Resumo", type: "string" },
			],
		});

		const node = (await nodeService.create(adminCtx, {
			title: "Contract A",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["contract"],
			properties: { "contract:title-note": "Original note" },
		})).right;
		await repository.saveContent(node.uuid, { markdown: "Contract summary text" });

		agentsEngine.handler = () =>
			Promise.resolve(
				right({
					role: "model",
					parts: [{
						text: JSON.stringify({
							aspect: "contract",
							properties: {
								"contract:code": "RO-NEW",
								"contract:title-note": "Attempted overwrite",
								"contract:summary": "Extracted summary",
							},
						}),
					}],
				}),
			);

		const res = await extractionService.extract(adminCtx, node.uuid, ["contract"]);
		expect(res.isRight()).toBe(true);
		expect(agentsEngine.calls).toHaveLength(1);
		expect(agentsEngine.calls[0].prompt).not.toContain("contract:code");
		expect(agentsEngine.calls[0].prompt).not.toContain("contract:title-note");
		expect(agentsEngine.calls[0].prompt).toContain("contract:summary");

		const updated = (await nodeService.get(adminCtx, node.uuid)).right;
		expect(updated.properties).toEqual({
			"contract:title-note": "Original note",
			"contract:summary": "Extracted summary",
		});
	});

	it("coerces safe values, rejects formatted numbers, and discards regex/list violations", async () => {
		const {
			aspectsService,
			nodeService,
			repository,
			agentsEngine,
			extractionService,
			inboxUuid,
		} = await createFixture();

		await aspectsService.createAspect(adminCtx, {
			uuid: "record",
			title: "Registo",
			description: "Record",
			filters: [],
			properties: [
				{ name: "amount", title: "Amount", type: "number" },
				{ name: "bad-amount", title: "Bad Amount", type: "number" },
				{ name: "paid", title: "Paid", type: "boolean" },
				{ name: "tags-prop", title: "Tags", type: "array", arrayType: "string" },
				{
					name: "status",
					title: "Status",
					type: "string",
					validationList: ["open", "closed"],
				},
				{ name: "code", title: "Code", type: "string", validationRegex: "^[A-Z]{3}$" },
			],
		});

		const node = (await nodeService.create(adminCtx, {
			title: "Record 1",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		await repository.saveContent(node.uuid, { markdown: "Body content" });

		agentsEngine.handler = () =>
			Promise.resolve(
				right({
					role: "model",
					parts: [{
						text: "```json\n" + JSON.stringify({
							aspect: "record",
							properties: {
								"record:amount": "125000.5",
								"record:bad-amount": "125 000,50",
								"record:paid": "true",
								"record:tags-prop": "single-tag",
								"record:status": "invalid-status",
								"record:code": "bad",
							},
						}) + "\n```",
					}],
				}),
			);

		const res = await extractionService.extract(adminCtx, node.uuid, ["record"]);
		expect(res.isRight()).toBe(true);
		if (res.isLeft()) return;

		expect(res.value.status).toBe("applied");
		expect(res.value.filled).toEqual({
			"record:amount": 125000.5,
			"record:paid": true,
			"record:tags-prop": ["single-tag"],
		});
		expect(res.value.discarded).toEqual([
			{ key: "record:bad-amount", value: "125 000,50", reason: "type" },
			{ key: "record:status", value: "invalid-status", reason: "validationList" },
			{ key: "record:code", value: "bad", reason: "validationRegex" },
		]);
	});

	it("resolves references (exact, normalized, not_found, ambiguous, invented uuid, unreadable)", async () => {
		const {
			aspectsService,
			nodeService,
			repository,
			agentsEngine,
			extractionService,
			inboxUuid,
		} = await createFixture();

		await aspectsService.createAspect(adminCtx, {
			uuid: "entity",
			title: "Entidade",
			description: "Entity",
			filters: [],
			properties: [],
		});
		await aspectsService.createAspect(adminCtx, {
			uuid: "refs-doc",
			title: "Refs Doc",
			description: "Doc with references",
			filters: [],
			properties: [
				{ name: "exact", title: "Exact", type: "uuid", target: "entity" },
				{ name: "norm", title: "Normalized", type: "uuid", target: "entity" },
				{ name: "missing", title: "Missing", type: "uuid", target: "entity" },
				{ name: "ambig", title: "Ambiguous", type: "uuid", target: "entity" },
				{ name: "fake-uuid", title: "Fake UUID", type: "uuid", target: "entity" },
				{ name: "secret", title: "Secret", type: "uuid", target: "entity" },
				{ name: "untargeted", title: "Untargeted", type: "uuid" },
			],
		});

		const exactEntity = (await nodeService.create(adminCtx, {
			title: "Exact Corp",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["entity"],
		})).right;
		const accentedEntity = (await nodeService.create(adminCtx, {
			title: "Associação   Médica",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["entity"],
		})).right;
		await nodeService.create(adminCtx, {
			title: "Dup Name",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["entity"],
		});
		await nodeService.create(adminCtx, {
			title: "Dup Name",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["entity"],
		});

		const secretFolder = (await nodeService.create(adminCtx, {
			title: "SecretOnly",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
			permissions: { group: [], authenticated: [], anonymous: [], advanced: {} },
		})).right;
		await nodeService.create(adminCtx, {
			title: "Hidden Entity",
			parent: secretFolder.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["entity"],
		});

		const docNode = (await nodeService.create(userCtx, {
			title: "Doc With Refs",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		await repository.saveContent(docNode.uuid, { markdown: "References content" });

		agentsEngine.handler = () =>
			Promise.resolve(
				right({
					role: "model",
					parts: [{
						text: JSON.stringify({
							aspect: "refs-doc",
							properties: {
								"refs-doc:exact": "Exact Corp",
								"refs-doc:norm": "associacao medica",
								"refs-doc:missing": "Ghost Company",
								"refs-doc:ambig": "Dup Name",
								"refs-doc:fake-uuid": "00000000-0000-0000-0000-000000000000",
								"refs-doc:secret": "Hidden Entity",
								"refs-doc:untargeted": exactEntity.uuid,
							},
						}),
					}],
				}),
			);

		const res = await extractionService.extract(userCtx, docNode.uuid, ["refs-doc"]);
		expect(res.isRight()).toBe(true);
		if (res.isLeft()) return;

		expect(res.value.status).toBe("applied");
		expect(res.value.filled).toEqual({
			"refs-doc:exact": exactEntity.uuid,
			"refs-doc:norm": accentedEntity.uuid,
			"refs-doc:untargeted": exactEntity.uuid,
		});
		expect(res.value.discarded).toEqual([
			{ key: "refs-doc:missing", value: "Ghost Company", reason: "reference_not_found" },
			{ key: "refs-doc:ambig", value: "Dup Name", reason: "reference_ambiguous" },
			{
				key: "refs-doc:fake-uuid",
				value: "00000000-0000-0000-0000-000000000000",
				reason: "reference_not_found",
			},
			{ key: "refs-doc:secret", value: "Hidden Entity", reason: "reference_not_found" },
		]);
	});

	it("replaces an existing ancestor aspect and keeps an existing descendant aspect", async () => {
		const {
			aspectsService,
			nodeService,
			repository,
			agentsEngine,
			extractionService,
			inboxUuid,
		} = await createFixture();

		await aspectsService.createAspect(adminCtx, {
			uuid: "document",
			title: "Documento",
			description: "Base",
			filters: [],
			properties: [{ name: "date", title: "Date", type: "date" }],
		});
		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["document"],
			filters: [],
			properties: [{ name: "amount", title: "Amount", type: "number", required: true }],
		});

		const baseNode = (await nodeService.create(adminCtx, {
			title: "Upgrade Me",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["document"],
			properties: { "document:date": "2026-08-10" },
		})).right;
		await repository.saveContent(baseNode.uuid, { markdown: "Invoice amount 500" });

		agentsEngine.handler = () =>
			Promise.resolve(
				right({
					role: "model",
					parts: [{
						text: JSON.stringify({
							aspect: "invoice",
							properties: { "invoice:amount": 500 },
						}),
					}],
				}),
			);

		const upgraded = await extractionService.extract(adminCtx, baseNode.uuid, ["invoice"]);
		expect(upgraded.isRight()).toBe(true);
		const afterUpgrade = (await nodeService.get(adminCtx, baseNode.uuid)).right;
		expect(afterUpgrade.aspects).toEqual(["invoice"]);
		expect(afterUpgrade.properties).toEqual({
			"document:date": "2026-08-10",
			"invoice:amount": 500,
		});

		const invNode = (await nodeService.create(adminCtx, {
			title: "Keep Descendant",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "invoice:amount": 700 },
		})).right;
		await repository.saveContent(invNode.uuid, { markdown: "Dated 2026-08-11" });

		agentsEngine.handler = () =>
			Promise.resolve(
				right({
					role: "model",
					parts: [{
						text: JSON.stringify({
							aspect: "document",
							properties: { "document:date": "2026-08-11" },
						}),
					}],
				}),
			);

		const kept = await extractionService.extract(adminCtx, invNode.uuid, ["document"]);
		expect(kept.isRight()).toBe(true);
		const afterKeep = (await nodeService.get(adminCtx, invNode.uuid)).right;
		expect(afterKeep.aspects).toEqual(["invoice"]);
		expect(afterKeep.properties).toEqual({
			"invoice:amount": 700,
			"document:date": "2026-08-11",
		});
	});

	it("handles all report statuses and closed reason codes across a batch", async () => {
		const {
			aspectsService,
			nodeService,
			repository,
			agentsEngine,
			extractionService,
			inboxUuid,
		} = await createFixture();

		await aspectsService.createAspect(adminCtx, {
			uuid: "pdf-invoice",
			title: "PDF Invoice",
			description: "PDF only",
			filters: [["mimetype", "==", "application/pdf"]],
			properties: [{ name: "number", title: "Number", type: "string", required: true }],
		});

		const noContentNode = (await nodeService.createFile(
			adminCtx,
			new File(["img"], "foto.jpg", { type: "image/jpeg" }),
			{ title: "foto.jpg", parent: inboxUuid },
		)).right;

		const wrongMimeNode = (await nodeService.create(adminCtx, {
			title: "Meta Doc",
			parent: inboxUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		await repository.saveContent(wrongMimeNode.uuid, { markdown: "Some text" });

		const noMatchNode = (await nodeService.createFile(
			adminCtx,
			new File(["pdf"], "empty-invoice.pdf", { type: "application/pdf" }),
			{ title: "empty-invoice.pdf", parent: inboxUuid },
		)).right;
		await repository.saveContent(noMatchNode.uuid, { markdown: "Unrelated PDF text" });

		const lockedNode = (await nodeService.createFile(
			adminCtx,
			new File(["pdf"], "locked.pdf", { type: "application/pdf" }),
			{ title: "locked.pdf", parent: inboxUuid },
		)).right;
		await repository.saveContent(lockedNode.uuid, { markdown: "Invoice LOCK-1" });
		await nodeService.lock(adminCtx, lockedNode.uuid);

		const badJsonNode = (await nodeService.createFile(
			adminCtx,
			new File(["pdf"], "bad-json.pdf", { type: "application/pdf" }),
			{ title: "bad-json.pdf", parent: inboxUuid },
		)).right;
		await repository.saveContent(badJsonNode.uuid, { markdown: "Trigger invalid JSON" });

		const hugeNode = (await nodeService.createFile(
			adminCtx,
			new File(["pdf"], "huge.pdf", { type: "application/pdf" }),
			{ title: "huge.pdf", parent: inboxUuid },
		)).right;
		await repository.saveContent(hugeNode.uuid, {
			markdown: "HUGE_DOC " + "é".repeat(60_100),
		});

		agentsEngine.handler = (prompt) => {
			if (prompt.includes("Unrelated PDF text")) {
				return Promise.resolve(
					right({
						role: "model",
						parts: [{ text: JSON.stringify({ aspect: "pdf-invoice", properties: {} }) }],
					}),
				);
			}
			if (prompt.includes("Invoice LOCK-1")) {
				return Promise.resolve(
					right({
						role: "model",
						parts: [{
							text: JSON.stringify({
								aspect: "pdf-invoice",
								properties: { "pdf-invoice:number": "LOCK-1" },
							}),
						}],
					}),
				);
			}
			if (prompt.includes("Trigger invalid JSON")) {
				return Promise.resolve(right({ role: "model", parts: [{ text: "not json at all" }] }));
			}
			if (prompt.includes("HUGE_DOC")) {
				return Promise.resolve(
					right({
						role: "model",
						parts: [{
							text: JSON.stringify({
								aspect: "pdf-invoice",
								properties: { "pdf-invoice:number": "HUGE-1" },
							}),
						}],
					}),
				);
			}
			return Promise.resolve(
				right({ role: "model", parts: [{ text: '{"aspect":null,"properties":{}}' }] }),
			);
		};

		const batchOrErr = await extractionService.extractBatch(
			userCtx,
			[
				noContentNode.uuid,
				wrongMimeNode.uuid,
				noMatchNode.uuid,
				lockedNode.uuid,
				badJsonNode.uuid,
				hugeNode.uuid,
			],
			["pdf-invoice"],
		);
		expect(batchOrErr.isRight(), batchOrErr.isLeft() ? batchOrErr.value.message : undefined)
			.toBe(true);
		if (batchOrErr.isLeft()) return;

		const byUuid = new Map(batchOrErr.value.results.map((r) => [r.uuid, r]));
		expect(byUuid.get(noContentNode.uuid)).toMatchObject({ status: "no_content" });
		expect(byUuid.get(noContentNode.uuid)?.reason).toBeUndefined();
		expect(byUuid.get(wrongMimeNode.uuid)).toMatchObject({
			status: "no_candidates",
			rejectedTargets: [{ aspect: "pdf-invoice", reason: "filters" }],
		});
		expect(byUuid.get(wrongMimeNode.uuid)?.reason).toBeUndefined();
		expect(byUuid.get(noMatchNode.uuid)).toMatchObject({
			status: "no_match",
			modelChoice: "pdf-invoice",
			reason: "validation_failed",
		});
		expect(byUuid.get(lockedNode.uuid)).toMatchObject({
			status: "failed",
			reason: "update_failed",
		});
		expect(byUuid.get(lockedNode.uuid)?.error).toBeDefined();
		expect(byUuid.get(badJsonNode.uuid)).toMatchObject({
			status: "failed",
			reason: "invalid_response",
		});
		expect(byUuid.get(hugeNode.uuid)).toMatchObject({
			status: "applied",
			modelChoice: "pdf-invoice",
			aspect: "pdf-invoice",
			filled: { "pdf-invoice:number": "HUGE-1" },
			truncated: true,
		});
	});
});

describe("parseFirstJsonObject and parseModelExtractionResponse", () => {
	it("extracts balanced JSON objects and validates { aspect, properties } replies", () => {
		expect(parseFirstJsonObject('```json\n{"a": 1, "b": "{braces}"}\n```')).toEqual({
			a: 1,
			b: "{braces}",
		});
		expect(parseFirstJsonObject('Here is the JSON: {"x": true} and more {ignored}')).toEqual({
			x: true,
		});
		expect(parseFirstJsonObject("no json here")).toBeUndefined();
		expect(parseFirstJsonObject("[1, 2, 3]")).toBeUndefined();

		expect(parseModelExtractionResponse('{"aspect": null, "properties": {}}')).toEqual({
			aspect: null,
			properties: {},
		});
		expect(parseModelExtractionResponse('{"aspect": "invoice", "properties": {"a:b": 1}}'))
			.toEqual({
				aspect: "invoice",
				properties: { "a:b": 1 },
			});
		expect(parseModelExtractionResponse('{"properties": {}}')).toBeUndefined();
		expect(parseModelExtractionResponse('{"aspect": 123, "properties": {}}')).toBeUndefined();
		expect(parseModelExtractionResponse('{"aspect": "invoice", "properties": []}'))
			.toBeUndefined();
	});
});
