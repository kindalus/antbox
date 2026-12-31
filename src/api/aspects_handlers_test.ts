import { describe, it } from "bdd";
import { expect } from "expect";
import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { InMemoryEventBus } from "adapters/inmem/inmem_event_bus.ts";
import { InMemoryNodeRepository } from "adapters/inmem/inmem_node_repository.ts";
import { InMemoryStorageProvider } from "adapters/inmem/inmem_storage_provider.ts";
import { AspectHierarchy } from "application/aspects/aspect_hierarchy.ts";
import { AspectsService } from "application/aspects/aspects_service.ts";
import { NodeService } from "application/nodes/node_service.ts";
import { ADMINS_GROUP_UUID } from "domain/configuration/builtin_groups.ts";
import { BadRequestError } from "shared/antbox_error.ts";
import { left, right } from "shared/either.ts";
import type { AntboxTenant } from "./antbox_tenant.ts";
import {
	createOrReplaceHandler,
	exportDraftOntologyHandler,
	exportOntologyHandler,
	getHandler,
	parseAspectUpload,
	refileHandler,
} from "./aspects_handlers.ts";

function makeTenant(aspectsService: AspectsService, nodeService?: NodeService): AntboxTenant {
	return {
		name: "default",
		rootPasswd: "root",
		symmetricKey: "secret",
		limits: { storage: 1, tokens: 0 },
		configurationRepository: {} as AntboxTenant["configurationRepository"],
		nodeService: (nodeService ?? {}) as AntboxTenant["nodeService"],
		aspectsService,
		featuresService: {} as AntboxTenant["featuresService"],
		apiKeysService: {
			getApiKeyBySecret: async (secret: string) => {
				if (secret === "admin-secret") {
					return right({ uuid: "admin-key", group: ADMINS_GROUP_UUID });
				}
				if (secret === "user-secret") {
					return right({ uuid: "user-key", group: "editors" });
				}
				return left(new BadRequestError("Invalid api key"));
			},
		} as unknown as AntboxTenant["apiKeysService"],
		groupsService: {} as AntboxTenant["groupsService"],
		usersService: {} as AntboxTenant["usersService"],
		articleService: {} as AntboxTenant["articleService"],
		auditLoggingService: {} as AntboxTenant["auditLoggingService"],
		workflowsService: {} as AntboxTenant["workflowsService"],
		workflowInstancesService: {} as AntboxTenant["workflowInstancesService"],
		agentsService: {} as AntboxTenant["agentsService"],
		notificationsService: {} as AntboxTenant["notificationsService"],
		userPreferencesService: {} as AntboxTenant["userPreferencesService"],
		externalLoginService: {} as AntboxTenant["externalLoginService"],
		metricsService: {} as AntboxTenant["metricsService"],
		featuresEngine: {} as AntboxTenant["featuresEngine"],
		agentsEngine: {} as AntboxTenant["agentsEngine"],
		workflowInstancesEngine: {} as AntboxTenant["workflowInstancesEngine"],
	};
}

function uploadRequest(payload: Record<string, unknown>, filename = "aspect.json"): Request {
	const formData = new FormData();
	formData.set(
		"file",
		new File([JSON.stringify(payload)], filename, { type: "application/json" }),
	);
	return new Request("http://localhost/v2/aspects/-/upload", {
		method: "POST",
		headers: { Authorization: "ApiKey admin-secret" },
		body: formData,
	});
}

describe("aspects_handlers", () => {
	describe("parseAspectUpload", () => {
		it("parses multipart aspect uploads", async () => {
			const formData = new FormData();
			formData.set(
				"file",
				new File(
					[
						JSON.stringify({
							uuid: "contract-metadata",
							title: "Contract Metadata",
							description: "Aspect from upload",
							filters: [["mimetype", "==", "application/pdf"]],
							properties: [],
						}),
					],
					"different aspect name.json",
					{ type: "application/json" },
				),
			);

			const req = new Request("http://localhost/v2/aspects/-/upload", {
				method: "POST",
				body: formData,
			});

			const result = await parseAspectUpload(req);

			expect(result.isRight()).toBe(true);
			if (!result.isRight()) {
				return;
			}

			expect(result.value.uuid).toBe("contract-metadata");
			expect(result.value.title).toBe("Contract Metadata");
			expect(result.value.filters[0]).toEqual(["mimetype", "==", "application/pdf"]);
		});

		it("rejects non-string uuid instead of falling back to filename (M1-M1)", async () => {
			const formData = new FormData();
			formData.set(
				"file",
				new File(
					[JSON.stringify({ uuid: 123, title: "Bad UUID" })],
					"fallback-name.json",
					{ type: "application/json" },
				),
			);
			const req = new Request("http://localhost/v2/aspects/-/upload", {
				method: "POST",
				body: formData,
			});

			const result = await parseAspectUpload(req);
			expect(result.isLeft()).toBe(true);
			if (result.isLeft()) {
				expect(result.value.message).toBe("uuid must be a string");
			}
		});

		it("falls back to the uploaded file name when uuid is missing", async () => {
			const formData = new FormData();
			formData.set(
				"file",
				new File(
					[
						JSON.stringify({
							title: "Fallback Aspect",
							filters: [],
							properties: [],
						}),
					],
					"meu aspecto.json",
					{ type: "application/json" },
				),
			);

			const req = new Request("http://localhost/v2/aspects/-/upload", {
				method: "POST",
				body: formData,
			});

			const result = await parseAspectUpload(req);

			expect(result.isRight()).toBe(true);
			if (!result.isRight()) {
				return;
			}

			expect(result.value.uuid).toBe("meu-aspecto");
		});

		it("rejects requests without a file", async () => {
			const req = new Request("http://localhost/v2/aspects/-/upload", {
				method: "POST",
				body: new FormData(),
			});

			const result = await parseAspectUpload(req);

			expect(result.isLeft()).toBe(true);
			if (!result.isLeft()) {
				return;
			}

			expect(result.value.message).toContain("{ file }");
		});

		it("forwards vocabulary fields on aspect and properties", async () => {
			const req = uploadRequest({
				uuid: "invoice",
				title: "Factura",
				description: "Documento fiscal.",
				labels: { en: "Invoice" },
				aliases: ["FT", "fatura"],
				scopeNote: "Não inclui pró-formas.",
				filters: [],
				properties: [
					{
						name: "date",
						title: "Data de emissão",
						description: "Data impressa no documento.",
						labels: { en: "Issue date" },
						aliases: ["data da factura"],
						type: "date",
					},
				],
			});

			const result = await parseAspectUpload(req);

			expect(result.isRight()).toBe(true);
			if (!result.isRight()) return;

			expect(result.value.labels).toEqual({ en: "Invoice" });
			expect(result.value.aliases).toEqual(["FT", "fatura"]);
			expect(result.value.scopeNote).toBe("Não inclui pró-formas.");
			expect(result.value.properties[0].description).toBe("Data impressa no documento.");
			expect(result.value.properties[0].labels).toEqual({ en: "Issue date" });
			expect(result.value.properties[0].aliases).toEqual(["data da factura"]);
		});
	});

	describe("HTTP upload and get round-trip", () => {
		it("preserves all vocabulary fields through upload and GET without warnings when description is present", async () => {
			const tenant = makeTenant(new AspectsService(new InMemoryConfigurationRepository()));
			const upload = createOrReplaceHandler([tenant]);
			const get = getHandler([tenant]);

			const payload = {
				uuid: "invoice",
				title: "Factura",
				description:
					"Documento fiscal emitido pelo vendedor para titular uma venda e exigir o seu pagamento.",
				labels: { en: "Invoice" },
				aliases: ["FT", "fatura", "fatura comercial"],
				scopeNote: "Não inclui facturas pró-forma nem notas de crédito.",
				filters: [],
				properties: [
					{
						name: "date",
						title: "Data de emissão",
						description:
							"Data impressa no documento. Não é a data de recepção nem a de lançamento.",
						labels: { en: "Issue date" },
						aliases: ["data da factura"],
						type: "date",
					},
				],
			};

			const uploadRes = await upload(uploadRequest(payload, "invoice.json"));
			expect(uploadRes.status).toBe(200);
			const uploadedBody = await uploadRes.json() as Record<string, unknown>;
			expect(uploadedBody.warnings).toBeUndefined();
			expect(uploadedBody.labels).toEqual({ en: "Invoice" });
			expect(uploadedBody.aliases).toEqual(["FT", "fatura", "fatura comercial"]);
			expect(uploadedBody.scopeNote).toBe(
				"Não inclui facturas pró-forma nem notas de crédito.",
			);

			const getRes = await get(
				new Request("http://localhost/v2/aspects/invoice", {
					headers: {
						Authorization: "ApiKey admin-secret",
						"x-params": JSON.stringify({ uuid: "invoice" }),
					},
				}),
			);
			expect(getRes.status).toBe(200);
			const fetchedBody = await getRes.json() as Record<string, unknown>;
			expect(fetchedBody.warnings).toBeUndefined();
			expect(fetchedBody.labels).toEqual({ en: "Invoice" });
			expect(fetchedBody.aliases).toEqual(["FT", "fatura", "fatura comercial"]);
			expect(fetchedBody.scopeNote).toBe(
				"Não inclui facturas pró-forma nem notas de crédito.",
			);
			expect(fetchedBody.properties).toEqual(payload.properties);
		});

		it("returns warnings in the upload response when description is missing and omits them on GET", async () => {
			const tenant = makeTenant(new AspectsService(new InMemoryConfigurationRepository()));
			const upload = createOrReplaceHandler([tenant]);
			const get = getHandler([tenant]);

			const uploadRes = await upload(
				uploadRequest({
					uuid: "invoice",
					title: "Factura",
					filters: [],
					properties: [],
				}),
			);
			expect(uploadRes.status).toBe(200);
			const uploadedBody = await uploadRes.json() as Record<string, unknown>;
			expect(uploadedBody.warnings).toEqual([
				"Aspect 'invoice' has no description; the RAG agent works better with one",
			]);

			const getRes = await get(
				new Request("http://localhost/v2/aspects/invoice", {
					headers: {
						Authorization: "ApiKey admin-secret",
						"x-params": JSON.stringify({ uuid: "invoice" }),
					},
				}),
			);
			expect(getRes.status).toBe(200);
			const fetchedBody = await getRes.json() as Record<string, unknown>;
			expect(fetchedBody).not.toHaveProperty("warnings");
		});

		it("returns 400 when vocabulary validation fails", async () => {
			const tenant = makeTenant(new AspectsService(new InMemoryConfigurationRepository()));
			const upload = createOrReplaceHandler([tenant]);

			const res = await upload(
				uploadRequest({
					uuid: "invoice",
					title: "Factura",
					aliases: ["FT", " ft "],
					filters: [],
					properties: [],
				}),
			);
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("aliases: duplicate alias 'ft'");
		});

		it("persists relation fields and returns warning for unknown target aspect", async () => {
			const tenant = makeTenant(new AspectsService(new InMemoryConfigurationRepository()));
			const upload = createOrReplaceHandler([tenant]);
			const get = getHandler([tenant]);

			const uploadRes = await upload(
				uploadRequest({
					uuid: "invoice",
					title: "Factura",
					description: "Documento fiscal.",
					filters: [],
					properties: [
						{
							name: "process",
							title: "Processo",
							type: "uuid",
							target: "proces",
							onDelete: "unset",
						},
						{
							name: "documents",
							title: "Documentos",
							type: "array",
							arrayType: "uuid",
							target: ["invoice", "receipt"],
							minItems: 1,
							maxItems: 5,
							onDelete: "restrict",
						},
					],
				}),
			);

			expect(uploadRes.status).toBe(200);
			const uploadedBody = await uploadRes.json() as Record<string, unknown>;
			expect(uploadedBody.warnings).toEqual([
				"Property 'invoice:process' targets unknown aspect 'proces'",
				"Property 'invoice:documents' targets unknown aspect 'receipt'",
			]);

			const getRes = await get(
				new Request("http://localhost/v2/aspects/invoice", {
					headers: {
						Authorization: "ApiKey admin-secret",
						"x-params": JSON.stringify({ uuid: "invoice" }),
					},
				}),
			);
			expect(getRes.status).toBe(200);
			const fetchedBody = await getRes.json() as {
				warnings?: string[];
				properties: Array<Record<string, unknown>>;
			};
			expect(fetchedBody.warnings).toBeUndefined();
			expect(fetchedBody.properties[0].target).toBe("proces");
			expect(fetchedBody.properties[0].onDelete).toBe("unset");
			expect(fetchedBody.properties[1].target).toEqual(["invoice", "receipt"]);
			expect(fetchedBody.properties[1].minItems).toBe(1);
			expect(fetchedBody.properties[1].maxItems).toBe(5);
			expect(fetchedBody.properties[1].onDelete).toBe("restrict");
		});

		it("persists extends and refinements through HTTP upload and GET", async () => {
			const tenant = makeTenant(new AspectsService(new InMemoryConfigurationRepository()));
			const upload = createOrReplaceHandler([tenant]);
			const get = getHandler([tenant]);

			const docRes = await upload(
				uploadRequest({
					uuid: "document",
					title: "Documento",
					description: "Base document",
					filters: [],
					properties: [
						{
							name: "status",
							title: "Estado",
							type: "string",
							validationList: ["draft", "final", "void"],
						},
					],
				}),
			);
			expect(docRes.status).toBe(200);

			const invRes = await upload(
				uploadRequest({
					uuid: "invoice",
					title: "Factura",
					description: "Fiscal invoice",
					extends: ["document"],
					refinements: {
						"document:status": { validationList: ["final", "void"], required: true },
					},
					filters: [],
					properties: [{ name: "amount", title: "Valor", type: "number" }],
				}),
			);
			expect(invRes.status).toBe(200);

			const getRes = await get(
				new Request("http://localhost/v2/aspects/invoice", {
					headers: {
						Authorization: "ApiKey admin-secret",
						"x-params": JSON.stringify({ uuid: "invoice" }),
					},
				}),
			);
			expect(getRes.status).toBe(200);
			const body = await getRes.json() as Record<string, unknown>;
			expect(body.extends).toEqual(["document"]);
			expect(body.refinements).toEqual({
				"document:status": { validationList: ["final", "void"], required: true },
			});
		});

		it("persists locations and locationPolicy through HTTP upload/GET and handles refile endpoint", async () => {
			const configRepo = new InMemoryConfigurationRepository();
			const hierarchy = new AspectHierarchy(configRepo);
			const aspectsService = new AspectsService(configRepo, { hierarchy });
			const nodeService = new NodeService({
				configRepo,
				repository: new InMemoryNodeRepository(),
				storage: new InMemoryStorageProvider(),
				bus: new InMemoryEventBus(),
				aspectHierarchy: hierarchy,
			});
			const tenant = makeTenant(aspectsService, nodeService);
			const upload = createOrReplaceHandler([tenant]);
			const get = getHandler([tenant]);
			const refile = refileHandler([tenant]);

			const badPolicy = await upload(
				uploadRequest({
					uuid: "bad-policy",
					title: "Bad Policy",
					description: "Missing locations",
					locationPolicy: "create-if-missing",
					filters: [],
					properties: [],
				}),
			);
			expect(badPolicy.status).toBe(400);

			const uploadRes = await upload(
				uploadRequest({
					uuid: "invoice",
					title: "Factura",
					description: "Invoice",
					locationPolicy: "create-if-missing",
					locations: ["/Facturas/", "/Invalidos/"],
					filters: [],
					properties: [],
				}),
			);
			expect(uploadRes.status).toBe(200);

			const getRes = await get(
				new Request("http://localhost/v2/aspects/invoice", {
					headers: {
						Authorization: "ApiKey admin-secret",
						"x-params": JSON.stringify({ uuid: "invoice" }),
					},
				}),
			);
			expect(getRes.status).toBe(200);
			const fetched = await getRes.json() as Record<string, unknown>;
			expect(fetched.locationPolicy).toBe("create-if-missing");
			expect(fetched.locations).toEqual(["/Facturas/", "/Invalidos/"]);

			// Empty body defaults to dryRun: true (safe simulation)
			const emptyRefileRes = await refile(
				new Request("http://localhost/v2/aspects/invoice/-/refile", {
					method: "POST",
					headers: {
						Authorization: "ApiKey admin-secret",
						"x-params": JSON.stringify({ uuid: "invoice" }),
					},
				}),
			);
			expect(emptyRefileRes.status).toBe(200);
			expect(await emptyRefileRes.json()).toEqual({
				dryRun: true,
				total: 0,
				moved: 0,
				unchanged: 0,
				failed: 0,
				items: [],
			});

			// {} also defaults to dryRun: true
			const emptyObjRes = await refile(
				new Request("http://localhost/v2/aspects/invoice/-/refile", {
					method: "POST",
					headers: {
						Authorization: "ApiKey admin-secret",
						"Content-Type": "application/json",
						"x-params": JSON.stringify({ uuid: "invoice" }),
					},
					body: JSON.stringify({}),
				}),
			);
			expect(emptyObjRes.status).toBe(200);
			expect((await emptyObjRes.json() as { dryRun: boolean }).dryRun).toBe(true);

			// Explicit { dryRun: false } executes live refile
			const liveRes = await refile(
				new Request("http://localhost/v2/aspects/invoice/-/refile", {
					method: "POST",
					headers: {
						Authorization: "ApiKey admin-secret",
						"Content-Type": "application/json",
						"x-params": JSON.stringify({ uuid: "invoice" }),
					},
					body: JSON.stringify({ dryRun: false }),
				}),
			);
			expect(liveRes.status).toBe(200);
			expect((await liveRes.json() as { dryRun: boolean }).dryRun).toBe(false);

			// Unknown aspect returns 404
			const notFoundRes = await refile(
				new Request("http://localhost/v2/aspects/unknown-aspect/-/refile", {
					method: "POST",
					headers: {
						Authorization: "ApiKey admin-secret",
						"x-params": JSON.stringify({ uuid: "unknown-aspect" }),
					},
				}),
			);
			expect(notFoundRes.status).toBe(404);
		});
	});

	describe("exportOntologyHandler & exportDraftOntologyHandler", () => {
		it("exports stored aspects as OWL/SHACL Turtle and rejects invalid format", async () => {
			const configRepo = new InMemoryConfigurationRepository();
			const aspectHierarchy = new AspectHierarchy(configRepo);
			const service = new AspectsService(configRepo, { hierarchy: aspectHierarchy });
			const tenant = makeTenant(service);

			await createOrReplaceHandler([tenant])(uploadRequest({
				uuid: "document",
				title: "Documento",
				description: "Base document",
				properties: [{ name: "date", title: "Data", type: "date", required: true }],
			}));

			const getExport = exportOntologyHandler([tenant]);

			const owlRes = await getExport(
				new Request("http://localhost/v2/aspects/-/export?format=owl", {
					method: "GET",
					headers: { Authorization: "ApiKey admin-secret" },
				}),
			);
			expect(owlRes.status).toBe(200);
			expect(owlRes.headers.get("Content-Type")).toBe("text/turtle; charset=utf-8");
			const owlText = await owlRes.text();
			expect(owlText).toContain("<urn:antbox:aspect:document> a owl:Class ;");
			expect(owlText).toContain(
				"<urn:antbox:property:document/date> a owl:DatatypeProperty ;",
			);

			const shaclRes = await getExport(
				new Request(
					"http://localhost/v2/aspects/-/export?format=shacl&baseIri=https://example.org/onto/",
					{
						method: "GET",
						headers: { Authorization: "ApiKey admin-secret" },
					},
				),
			);
			expect(shaclRes.status).toBe(200);
			expect(shaclRes.headers.get("Content-Type")).toBe("text/turtle; charset=utf-8");
			const shaclText = await shaclRes.text();
			expect(shaclText).toContain(
				"<https://example.org/onto/shape/document> a sh:NodeShape ;",
			);

			const badFormat = await getExport(
				new Request("http://localhost/v2/aspects/-/export?format=xml", {
					method: "GET",
					headers: { Authorization: "ApiKey admin-secret" },
				}),
			);
			expect(badFormat.status).toBe(400);
		});

		it("validates and exports draft aspects via POST /-/export and returns 400 on invalid drafts", async () => {
			const configRepo = new InMemoryConfigurationRepository();
			const aspectHierarchy = new AspectHierarchy(configRepo);
			const service = new AspectsService(configRepo, { hierarchy: aspectHierarchy });
			const tenant = makeTenant(service);

			await createOrReplaceHandler([tenant])(uploadRequest({
				uuid: "document",
				title: "Documento",
				description: "Base document",
				properties: [{ name: "date", title: "Data", type: "date", required: true }],
			}));

			const postExport = exportDraftOntologyHandler([tenant]);

			const okRes = await postExport(
				new Request("http://localhost/v2/aspects/-/export", {
					method: "POST",
					headers: {
						Authorization: "ApiKey admin-secret",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						format: "shacl",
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
					}),
				}),
			);
			expect(okRes.status).toBe(200);
			expect(okRes.headers.get("Content-Type")).toBe("text/turtle; charset=utf-8");
			const shaclText = await okRes.text();
			expect(shaclText).toContain("<urn:antbox:shape:invoice> a sh:NodeShape ;");
			expect(shaclText).toContain("sh:path <urn:antbox:property:document/date>");
			expect(shaclText).toContain("sh:path <urn:antbox:property:invoice/amount>");

			// Invalid draft -> 400
			const invalidRes = await postExport(
				new Request("http://localhost/v2/aspects/-/export", {
					method: "POST",
					headers: {
						Authorization: "ApiKey admin-secret",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						format: "owl",
						aspects: [
							{
								uuid: "broken-aspect",
								title: "Broken",
								extends: ["missing-parent"],
								properties: [],
							},
						],
					}),
				}),
			);
			expect(invalidRes.status).toBe(400);
		});

		it("enforces authentication (anonymous -> 403, non-admin -> 200) and rejects invalid baseIri (-> 400)", async () => {
			const configRepo = new InMemoryConfigurationRepository();
			const aspectHierarchy = new AspectHierarchy(configRepo);
			const service = new AspectsService(configRepo, { hierarchy: aspectHierarchy });
			const tenant = makeTenant(service);

			await createOrReplaceHandler([tenant])(uploadRequest({
				uuid: "document",
				title: "Documento",
				description: "Base document",
				properties: [{ name: "date", title: "Data", type: "date", required: true }],
			}));

			const getExport = exportOntologyHandler([tenant]);
			const postExport = exportDraftOntologyHandler([tenant]);

			const draftBody = JSON.stringify({
				format: "owl",
				aspects: [
					{
						uuid: "invoice",
						title: "Factura",
						description: "Invoice",
						extends: ["document"],
						properties: [],
					},
				],
			});

			// Anonymous -> 403 on GET and POST
			const anonGet = await getExport(
				new Request("http://localhost/v2/aspects/-/export?format=owl", {
					method: "GET",
				}),
			);
			expect(anonGet.status).toBe(403);

			const anonPost = await postExport(
				new Request("http://localhost/v2/aspects/-/export", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: draftBody,
				}),
			);
			expect(anonPost.status).toBe(403);

			// Authenticated non-admin -> 200 on GET and POST
			const userGet = await getExport(
				new Request("http://localhost/v2/aspects/-/export?format=owl", {
					method: "GET",
					headers: { Authorization: "ApiKey user-secret" },
				}),
			);
			expect(userGet.status).toBe(200);
			expect(await userGet.text()).toContain("<urn:antbox:aspect:document> a owl:Class ;");

			const userPost = await postExport(
				new Request("http://localhost/v2/aspects/-/export", {
					method: "POST",
					headers: {
						Authorization: "ApiKey user-secret",
						"Content-Type": "application/json",
					},
					body: draftBody,
				}),
			);
			expect(userPost.status).toBe(200);
			expect(await userPost.text()).toContain("<urn:antbox:aspect:invoice> a owl:Class ;");

			// Invalid baseIri -> 400 on GET and POST
			const badBaseIriGet = await getExport(
				new Request("http://localhost/v2/aspects/-/export?format=owl&baseIri=not-a-uri", {
					method: "GET",
					headers: { Authorization: "ApiKey user-secret" },
				}),
			);
			expect(badBaseIriGet.status).toBe(400);

			const ctrlBaseIriPost = await postExport(
				new Request("http://localhost/v2/aspects/-/export", {
					method: "POST",
					headers: {
						Authorization: "ApiKey user-secret",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						format: "owl",
						baseIri: "https://example.org/\x01",
						aspects: [
							{
								uuid: "invoice",
								title: "Factura",
								description: "Invoice",
								properties: [],
							},
						],
					}),
				}),
			);
			expect(ctrlBaseIriPost.status).toBe(400);
		});
	});

	describe("HTTP batch array upload", () => {
		function batchUploadRequest(
			payload: unknown,
			authHeader = "ApiKey admin-secret",
		): Request {
			const formData = new FormData();
			formData.set(
				"file",
				new File([JSON.stringify(payload)], "aspects.json", {
					type: "application/json",
				}),
			);
			return new Request("http://localhost/v2/aspects/-/upload", {
				method: "POST",
				headers: { Authorization: authHeader },
				body: formData,
			});
		}

		it("validates and saves a JSON array of aspects in topological order (parents before children)", async () => {
			const service = new AspectsService(new InMemoryConfigurationRepository());
			const tenant = makeTenant(service);
			const upload = createOrReplaceHandler([tenant]);
			const get = getHandler([tenant]);

			// Child listed before parent to verify topological ordering
			const res = await upload(batchUploadRequest([
				{
					uuid: "invoice",
					title: "Factura",
					description: "Commercial invoice.",
					extends: ["document"],
					properties: [
						{ name: "total", title: "Total", type: "number", required: true },
					],
				},
				{
					uuid: "document",
					title: "Documento",
					description: "Base document.",
					properties: [
						{ name: "date", title: "Data", type: "date", required: true },
					],
				},
			]));

			expect(res.status).toBe(200);
			const body = await res.json() as {
				saved: string[];
				warnings: Record<string, string[]>;
			};
			expect(body.saved).toEqual(["document", "invoice"]);
			expect(body.warnings).toEqual({});

			const childRes = await get(
				new Request("http://localhost/v2/aspects/invoice", {
					headers: {
						Authorization: "ApiKey admin-secret",
						"x-params": JSON.stringify({ uuid: "invoice" }),
					},
				}),
			);
			expect(childRes.status).toBe(200);
			const child = await childRes.json() as { extends?: string[] };
			expect(child.extends).toEqual(["document"]);
		});

		it("rejects invalid batch arrays with 400 without saving any aspect", async () => {
			const configRepo = new InMemoryConfigurationRepository();
			const service = new AspectsService(configRepo);
			const tenant = makeTenant(service);
			const upload = createOrReplaceHandler([tenant]);

			const res = await upload(batchUploadRequest([
				{
					uuid: "valid-base",
					title: "Valid Base",
					description: "Valid aspect.",
					properties: [],
				},
				{
					uuid: "broken-child",
					title: "Broken Child",
					description: "Missing parent.",
					extends: ["does-not-exist"],
					properties: [],
				},
			]));

			expect(res.status).toBe(400);
			const body = await res.json() as { errorCode: string; results: unknown[] };
			expect(body.errorCode).toBe("ValidationError");
			expect(Array.isArray(body.results)).toBe(true);

			const stored = await configRepo.list("aspects");
			expect(stored.isRight()).toBe(true);
			expect(stored.right).toEqual([]);
		});

		it("rejects empty arrays with 400 and non-admin batch uploads with 403", async () => {
			const service = new AspectsService(new InMemoryConfigurationRepository());
			const tenant = makeTenant(service);
			const upload = createOrReplaceHandler([tenant]);

			const emptyRes = await upload(batchUploadRequest([]));
			expect(emptyRes.status).toBe(400);

			const nonAdminRes = await upload(
				batchUploadRequest(
					[{ uuid: "document", title: "Documento", description: "Base", properties: [] }],
					"ApiKey user-secret",
				),
			);
			expect(nonAdminRes.status).toBe(403);
		});
	});
});
