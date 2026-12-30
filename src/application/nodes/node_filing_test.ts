import { describe, it } from "bdd";
import { expect } from "expect";
import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { InMemoryEventBus } from "adapters/inmem/inmem_event_bus.ts";
import { InMemoryNodeRepository } from "adapters/inmem/inmem_node_repository.ts";
import { InMemoryStorageProvider } from "adapters/inmem/inmem_storage_provider.ts";
import { AspectHierarchy } from "application/aspects/aspect_hierarchy.ts";
import { AspectsService } from "application/aspects/aspects_service.ts";
import type { AuthenticationContext } from "application/security/authentication_context.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { NodeUpdatedEvent } from "domain/nodes/node_updated_event.ts";
import { Groups } from "domain/users_groups/groups.ts";
import { Users } from "domain/users_groups/users.ts";
import { BadRequestError, ForbiddenError, UnauthorizedError } from "shared/antbox_error.ts";
import { ValidationError } from "shared/validation_error.ts";
import { buildFolderPath } from "./node_filing.ts";
import { NodeService } from "./node_service.ts";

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

async function createHarness() {
	const configRepo = new InMemoryConfigurationRepository();
	const repository = new InMemoryNodeRepository();
	const storage = new InMemoryStorageProvider();
	const bus = new InMemoryEventBus();
	const hierarchy = new AspectHierarchy(configRepo);
	const aspectsService = new AspectsService(configRepo, { hierarchy });
	const nodeService = new NodeService({
		configRepo,
		repository,
		storage,
		bus,
		aspectHierarchy: hierarchy,
	});

	await aspectsService.createAspect(adminCtx, {
		uuid: "document",
		title: "Documento",
		description: "Base document",
		filters: [],
		properties: [{ name: "date", title: "Data", type: "date" }],
	});
	await aspectsService.createAspect(adminCtx, {
		uuid: "customer",
		title: "Cliente",
		description: "Customer",
		filters: [],
		properties: [],
	});

	const clientsFolder = (await nodeService.create(adminCtx, {
		title: "Clientes",
		parent: Nodes.ROOT_FOLDER_UUID,
		mimetype: Nodes.FOLDER_MIMETYPE,
	})).right;
	const customer = (await nodeService.create(adminCtx, {
		title: "Clínica Veterinária Novavet",
		parent: clientsFolder.uuid,
		mimetype: Nodes.META_NODE_MIMETYPE,
		aspects: ["customer"],
	})).right;

	const folderPath = (parentUuid: string) =>
		buildFolderPath(parentUuid, (u) => repository.getById(u));

	return {
		configRepo,
		repository,
		storage,
		bus,
		hierarchy,
		aspectsService,
		nodeService,
		customer,
		folderPath,
	};
}

describe("Aspect locations (auto-filing and refile)", () => {
	it("files an invoice created without parent using create-if-missing, computes title keeping extension, moves on date update, and rejects manual moves", async () => {
		const { aspectsService, nodeService, bus, customer, folderPath } = await createHarness();

		const invAspect = await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Fiscal invoice",
			extends: ["document"],
			locationPolicy: "create-if-missing",
			locations: [
				"/Facturas/{document:date, yyyy}/{document:date, yyyy-MM}/{document:date, yyyy-MM-dd} - {invoice:customer.title, %.10s}",
				"/Invalidos/",
			],
			filters: [],
			properties: [{ name: "customer", title: "Cliente", type: "uuid", target: "customer" }],
		});
		expect(invAspect.isRight(), invAspect.isLeft() ? invAspect.value.message : undefined).toBe(
			true,
		);

		// Anonymous cannot create without parent
		const anonRes = await nodeService.createFile(
			anonCtx,
			new File(["pdf"], "scan.pdf", { type: "application/pdf" }),
			{
				title: "scan.pdf",
				aspects: ["invoice"],
				properties: { "document:date": "2026-08-12", "invoice:customer": customer.uuid },
			},
		);
		expect(anonRes.isLeft()).toBe(true);
		expect(anonRes.value).toBeInstanceOf(UnauthorizedError);

		// Regular authenticated user creates file WITHOUT parent -> auto-filed as system
		const created = await nodeService.createFile(
			userCtx,
			new File(["pdf"], "scan.pdf", { type: "application/pdf" }),
			{
				title: "scan.pdf",
				aspects: ["invoice"],
				properties: { "document:date": "2026-08-12", "invoice:customer": customer.uuid },
			},
		);
		expect(created.isRight(), created.isLeft() ? created.value.message : undefined).toBe(true);
		if (created.isLeft()) return;

		expect(created.value.title).toBe("2026-08-12 - Clínica Ve.pdf");
		expect(await folderPath(created.value.parent)).toBe("/Facturas/2026/2026-08");

		// Creating a second invoice on the same day resolves collision with " (2)" before ".pdf"
		const second = await nodeService.createFile(
			adminCtx,
			new File(["pdf2"], "scan2.pdf", { type: "application/pdf" }),
			{
				title: "scan2.pdf",
				aspects: ["invoice"],
				properties: { "document:date": "2026-08-12", "invoice:customer": customer.uuid },
			},
		);
		expect(second.isRight(), second.isLeft() ? second.value.message : undefined).toBe(true);
		expect(second.right.title).toBe("2026-08-12 - Clínica Ve (2).pdf");
		expect(second.right.parent).toBe(created.value.parent);

		// Manual move is rejected
		const otherFolder = (await nodeService.create(adminCtx, {
			title: "ManualFolder",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
		})).right;
		const manualMove = await nodeService.update(adminCtx, created.value.uuid, {
			parent: otherFolder.uuid,
		});
		expect(manualMove.isLeft()).toBe(true);
		if (manualMove.isLeft()) {
			expect(manualMove.value.message).toBe(
				"Location of '2026-08-12 - Clínica Ve.pdf' is set by aspect 'invoice'",
			);
		}

		// Updating document:date moves the node to 2026-09, renames it, and emits NodeUpdatedEvent
		const events: NodeUpdatedEvent[] = [];
		bus.subscribe(NodeUpdatedEvent.EVENT_ID, {
			handle: (evt) => {
				events.push(evt as NodeUpdatedEvent);
			},
		});

		const updated = await nodeService.update(adminCtx, created.value.uuid, {
			properties: { "document:date": "2026-09-05" },
		});
		expect(updated.isRight(), updated.isLeft() ? updated.value.message : undefined).toBe(true);

		const fetched = (await nodeService.get(adminCtx, created.value.uuid)).right;
		expect(fetched.title).toBe("2026-09-05 - Clínica Ve.pdf");
		expect(await folderPath(fetched.parent)).toBe("/Facturas/2026/2026-09");
		expect(events.length).toBe(1);
		expect(events[0].payload.newValues.title).toBe("2026-09-05 - Clínica Ve.pdf");
		expect(events[0].payload.newValues.parent).toBe(fetched.parent);
	});

	it("falls back to /Invalidos/ under existing policy when target folders do not exist", async () => {
		const { aspectsService, nodeService, customer, folderPath } = await createHarness();

		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Fiscal invoice",
			extends: ["document"],
			locationPolicy: "existing",
			locations: [
				"/Facturas/{document:date, yyyy}/{document:date, yyyy-MM}/{document:date, yyyy-MM-dd} - {invoice:customer.title, %.10s}",
				"/Invalidos/",
			],
			filters: [],
			properties: [{ name: "customer", title: "Cliente", type: "uuid", target: "customer" }],
		});

		await nodeService.create(adminCtx, {
			title: "Invalidos",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
		});

		const created = await nodeService.create(adminCtx, {
			title: "FT 124.pdf",
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "document:date": "2026-08-12", "invoice:customer": customer.uuid },
		});
		expect(created.isRight(), created.isLeft() ? created.value.message : undefined).toBe(true);
		expect(await folderPath(created.right.parent)).toBe("/Invalidos");
		expect(created.right.title).toBe("FT 124.pdf");
	});

	it("creates only one folder tree and unique titles under concurrent creation", async () => {
		const { aspectsService, nodeService, repository, customer } = await createHarness();

		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Fiscal invoice",
			extends: ["document"],
			locationPolicy: "create-if-missing",
			locations: [
				"/Facturas/{document:date, yyyy}/{document:date, yyyy-MM}/{document:date, yyyy-MM-dd} - {invoice:customer.title, %.10s}",
			],
			filters: [],
			properties: [{ name: "customer", title: "Cliente", type: "uuid", target: "customer" }],
		});

		const [a, b] = await Promise.all([
			nodeService.createFile(
				adminCtx,
				new File(["a"], "a.pdf", { type: "application/pdf" }),
				{
					title: "a.pdf",
					aspects: ["invoice"],
					properties: { "document:date": "2026-08-12", "invoice:customer": customer.uuid },
				},
			),
			nodeService.createFile(
				adminCtx,
				new File(["b"], "b.pdf", { type: "application/pdf" }),
				{
					title: "b.pdf",
					aspects: ["invoice"],
					properties: { "document:date": "2026-08-12", "invoice:customer": customer.uuid },
				},
			),
		]);

		expect(a.isRight()).toBe(true);
		expect(b.isRight()).toBe(true);
		expect(a.right.parent).toBe(b.right.parent);
		expect([a.right.title, b.right.title].sort()).toEqual([
			"2026-08-12 - Clínica Ve (2).pdf",
			"2026-08-12 - Clínica Ve.pdf",
		]);

		const facturasFolders = await repository.filter([
			["parent", "==", Nodes.ROOT_FOLDER_UUID],
			["title", "==", "Facturas"],
			["mimetype", "==", Nodes.FOLDER_MIMETYPE],
		]);
		expect(facturasFolders.nodes.length).toBe(1);
	});

	it("enforces location inheritance, rejects conflicting parent locations, and rejects nodes with two location-bearing aspects", async () => {
		const { aspectsService, nodeService, folderPath } = await createHarness();

		await aspectsService.createAspect(adminCtx, {
			uuid: "loc-parent-a",
			title: "Parent A",
			description: "PA",
			locationPolicy: "create-if-missing",
			locations: ["/AreaA/"],
			filters: [],
			properties: [],
		});
		await aspectsService.createAspect(adminCtx, {
			uuid: "loc-parent-b",
			title: "Parent B",
			description: "PB",
			locationPolicy: "create-if-missing",
			locations: ["/AreaB/"],
			filters: [],
			properties: [],
		});

		// Child with conflicting parents and no own locations fails upload
		const conflictChild = await aspectsService.createAspect(adminCtx, {
			uuid: "loc-conflict",
			title: "Conflict",
			description: "C",
			extends: ["loc-parent-a", "loc-parent-b"],
			filters: [],
			properties: [],
		});
		expect(conflictChild.isLeft()).toBe(true);
		if (conflictChild.isLeft()) {
			expect(conflictChild.value.message).toContain("inherits conflicting locations");
		}

		// Child inheriting from single parent uses parent's locations
		const okChild = await aspectsService.createAspect(adminCtx, {
			uuid: "loc-child",
			title: "Child",
			description: "Child",
			extends: ["loc-parent-a"],
			filters: [],
			properties: [],
		});
		expect(okChild.isRight()).toBe(true);

		const filed = await nodeService.create(adminCtx, {
			title: "Doc Child",
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["loc-child"],
		});
		expect(filed.isRight()).toBe(true);
		expect(await folderPath(filed.right.parent)).toBe("/AreaA");

		// Node carrying two aspects that both define locations fails validation
		const dual = await nodeService.create(adminCtx, {
			title: "Dual Aspect",
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["loc-parent-a", "loc-parent-b"],
		});
		expect(dual.isLeft()).toBe(true);
		if (dual.isLeft()) {
			expect(dual.value).toBeInstanceOf(ValidationError);
			expect(dual.value.message).toContain(
				"Aspects 'loc-parent-a' and 'loc-parent-b' both define locations",
			);
		}
	});

	it("supports refileAspect in dryRun and live modes (and restricts to admins)", async () => {
		const { aspectsService, nodeService, repository, customer, folderPath } =
			await createHarness();

		// Create invoice aspect initially WITHOUT locations
		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Fiscal invoice",
			extends: ["document"],
			filters: [],
			properties: [{ name: "customer", title: "Cliente", type: "uuid", target: "customer" }],
		});

		const contab = (await nodeService.create(adminCtx, {
			title: "Contabilidade",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
		})).right;
		await nodeService.create(adminCtx, {
			title: "Invalidos",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
		});

		const ft1 = (await nodeService.createFile(
			adminCtx,
			new File(["1"], "FT 123.pdf", { type: "application/pdf" }),
			{
				title: "FT 123.pdf",
				parent: contab.uuid,
				aspects: ["invoice"],
				properties: { "document:date": "2026-08-12", "invoice:customer": customer.uuid },
			},
		)).right;

		const ft2 = (await nodeService.createFile(
			adminCtx,
			new File(["2"], "FT 124.pdf", { type: "application/pdf" }),
			{
				title: "FT 124.pdf",
				parent: contab.uuid,
				aspects: ["invoice"],
				properties: {},
			},
		)).right;

		// Now add locations to invoice aspect
		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Fiscal invoice",
			extends: ["document"],
			locationPolicy: "create-if-missing",
			locations: [
				"/Facturas/{document:date, yyyy}/{document:date, yyyy-MM}/{document:date, yyyy-MM-dd} - {invoice:customer.title, %.10s}",
				"/Invalidos/",
			],
			filters: [],
			properties: [{ name: "customer", title: "Cliente", type: "uuid", target: "customer" }],
		});

		// Non-admin is forbidden
		const forbidden = await nodeService.refileAspect(userCtx, "invoice", true);
		expect(forbidden.isLeft()).toBe(true);
		expect(forbidden.value).toBeInstanceOf(ForbiddenError);

		// dryRun: true simulates without creating /Facturas or moving nodes
		const dry = await nodeService.refileAspect(adminCtx, "invoice", true);
		expect(dry.isRight(), dry.isLeft() ? dry.value.message : undefined).toBe(true);
		if (dry.isLeft()) return;
		expect(dry.value.dryRun).toBe(true);
		expect(dry.value.total).toBe(2);
		expect(dry.value.moved).toBe(2);
		expect(dry.value.unchanged).toBe(0);
		expect(dry.value.failed).toBe(0);
		expect(dry.value.items.find((i) => i.uuid === ft1.uuid)).toEqual({
			uuid: ft1.uuid,
			title: "FT 123.pdf",
			from: "/Contabilidade",
			to: "/Facturas/2026/2026-08/2026-08-12 - Clínica Ve.pdf",
			status: "move",
		});
		expect(dry.value.items.find((i) => i.uuid === ft2.uuid)).toEqual({
			uuid: ft2.uuid,
			title: "FT 124.pdf",
			from: "/Contabilidade",
			to: "/Invalidos/FT 124.pdf",
			status: "move",
		});

		// No /Facturas folder was created during dryRun
		const checkFolders = await repository.filter([["title", "==", "Facturas"]]);
		expect(checkFolders.nodes.length).toBe(0);
		expect((await nodeService.get(adminCtx, ft1.uuid)).right.parent).toBe(contab.uuid);

		// dryRun: false actually moves both nodes
		const live = await nodeService.refileAspect(adminCtx, "invoice", false);
		expect(live.isRight(), live.isLeft() ? live.value.message : undefined).toBe(true);
		if (live.isLeft()) return;
		expect(live.value.moved).toBe(2);

		const movedFt1 = (await nodeService.get(adminCtx, ft1.uuid)).right;
		expect(movedFt1.title).toBe("2026-08-12 - Clínica Ve.pdf");
		expect(await folderPath(movedFt1.parent)).toBe("/Facturas/2026/2026-08");

		const movedFt2 = (await nodeService.get(adminCtx, ft2.uuid)).right;
		expect(movedFt2.title).toBe("FT 124.pdf");
		expect(await folderPath(movedFt2.parent)).toBe("/Invalidos");

		// Second refile reports both unchanged
		const secondRun = await nodeService.refileAspect(adminCtx, "invoice", false);
		expect(secondRun.isRight()).toBe(true);
		expect(secondRun.right.moved).toBe(0);
		expect(secondRun.right.unchanged).toBe(2);

		// Refile on aspect without locations fails with BadRequestError
		const noLoc = await nodeService.refileAspect(adminCtx, "customer", true);
		expect(noLoc.isLeft()).toBe(true);
		expect(noLoc.value).toBeInstanceOf(BadRequestError);
	});
});
