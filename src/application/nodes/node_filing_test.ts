import { describe, it } from "bdd";
import { expect } from "expect";
import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { InMemoryEventBus } from "adapters/inmem/inmem_event_bus.ts";
import { InMemoryNodeRepository } from "adapters/inmem/inmem_node_repository.ts";
import { InMemoryStorageProvider } from "adapters/inmem/inmem_storage_provider.ts";
import { AspectHierarchy } from "application/aspects/aspect_hierarchy.ts";
import { AspectsService } from "application/aspects/aspects_service.ts";
import type { AuthenticationContext } from "application/security/authentication_context.ts";
import type { NodeLike } from "domain/node_like.ts";
import type { NodeFilters } from "domain/nodes/node_filter.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { NodeUpdatedEvent } from "domain/nodes/node_updated_event.ts";
import { Groups } from "domain/users_groups/groups.ts";
import { Users } from "domain/users_groups/users.ts";
import {
	BadRequestError,
	ForbiddenError,
	NotFoundError,
	UnauthorizedError,
} from "shared/antbox_error.ts";
import { right } from "shared/either.ts";
import { ValidationError } from "shared/validation_error.ts";
import { buildFolderPath } from "./node_filing.ts";
import { NodeService } from "./node_service.ts";
import { createRootFolder } from "./root_folder.ts";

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
	const nodeService = new NodeService({
		configRepo,
		repository,
		storage,
		bus,
		aspectHierarchy: hierarchy,
	});
	const aspectsService = new AspectsService(configRepo, {
		hierarchy,
		findNodesPage: async (filters: NodeFilters, pageSize: number, pageToken: number) => {
			const page = await repository.filter(filters, pageSize, pageToken);
			return right(page.nodes as NodeLike[]);
		},
		countNodes: (ctx, filters, h) => nodeService.count(ctx, filters, h),
		getNode: (uuid: string) =>
			uuid === Nodes.ROOT_FOLDER_UUID
				? Promise.resolve(right(createRootFolder()))
				: repository.getById(uuid),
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

		// Refile on unknown aspect fails with NotFoundError (404)
		const missing = await nodeService.refileAspect(adminCtx, "does-not-exist", true);
		expect(missing.isLeft()).toBe(true);
		expect(missing.value).toBeInstanceOf(NotFoundError);
	});

	it("handles copy and duplicate with aspect locations preserving source extension cleanly", async () => {
		const { aspectsService, nodeService, customer, folderPath } = await createHarness();

		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Fiscal invoice",
			extends: ["document"],
			locationPolicy: "create-if-missing",
			locations: [
				"/Facturas/{document:date, yyyy}/{document:date, yyyy-MM-dd} - {invoice:customer.title, %.10s}",
			],
			filters: [],
			properties: [{ name: "customer", title: "Cliente", type: "uuid", target: "customer" }],
		});

		const orig = (await nodeService.createFile(
			adminCtx,
			new File(["pdf"], "X.pdf", { type: "application/pdf" }),
			{
				title: "X.pdf",
				aspects: ["invoice"],
				properties: { "document:date": "2026-08-12", "invoice:customer": customer.uuid },
			},
		)).right;
		expect(orig.title).toBe("2026-08-12 - Clínica Ve.pdf");

		// Duplicating preserves ".pdf" (never ".pdf 2") and applies collision suffix "(2).pdf"
		const dup = await nodeService.duplicate(adminCtx, orig.uuid);
		expect(dup.isRight(), dup.isLeft() ? dup.value.message : undefined).toBe(true);
		expect(dup.right.title).toBe("2026-08-12 - Clínica Ve (2).pdf");
		expect(dup.right.parent).toBe(orig.parent);

		// Copying into another folder still auto-files to the aspect's location
		const other = (await nodeService.create(adminCtx, {
			title: "Other Folder",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
		})).right;
		const copied = await nodeService.copy(adminCtx, orig.uuid, other.uuid);
		expect(copied.isRight(), copied.isLeft() ? copied.value.message : undefined).toBe(true);
		expect(copied.right.title).toBe("2026-08-12 - Clínica Ve (3).pdf");
		expect(await folderPath(copied.right.parent)).toBe("/Facturas/2026");
	});

	it("handles files without valid extension and computed titles with dots cleanly", async () => {
		const { aspectsService, nodeService } = await createHarness();

		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Fiscal invoice",
			locationPolicy: "create-if-missing",
			locations: ["/Facturas/FT {invoice:amount, %.2f}"],
			filters: [],
			properties: [{ name: "amount", title: "Valor", type: "number" }],
		});

		// File titled "FT 1500.50" (application/pdf) has no valid PDF extension -> ".50" is NOT appended
		const first = await nodeService.createFile(
			adminCtx,
			new File(["pdf1"], "FT 1500.50", { type: "application/pdf" }),
			{
				title: "FT 1500.50",
				aspects: ["invoice"],
				properties: { "invoice:amount": 1600 },
			},
		);
		expect(first.isRight(), first.isLeft() ? first.value.message : undefined).toBe(true);
		expect(first.right.title).toBe("FT 1600.00");

		// Second file with same amount collides as "FT 1600.00 (2)", NOT "FT 1600 (2).00"
		const second = await nodeService.createFile(
			adminCtx,
			new File(["pdf2"], "FT 1500.50", { type: "application/pdf" }),
			{
				title: "FT 1500.50",
				aspects: ["invoice"],
				properties: { "invoice:amount": 1600 },
			},
		);
		expect(second.isRight(), second.isLeft() ? second.value.message : undefined).toBe(true);
		expect(second.right.title).toBe("FT 1600.00 (2)");

		// File with valid ".pdf" extension gets ".pdf" and collides as "FT 1600.00 (2).pdf"
		const withPdf1 = (await nodeService.createFile(
			adminCtx,
			new File(["pdf3"], "scan.pdf", { type: "application/pdf" }),
			{
				title: "scan.pdf",
				aspects: ["invoice"],
				properties: { "invoice:amount": 1600 },
			},
		)).right;
		const withPdf2 = (await nodeService.createFile(
			adminCtx,
			new File(["pdf4"], "scan2.pdf", { type: "application/pdf" }),
			{
				title: "scan2.pdf",
				aspects: ["invoice"],
				properties: { "invoice:amount": 1600 },
			},
		)).right;
		expect(withPdf1.title).toBe("FT 1600.00.pdf");
		expect(withPdf2.title).toBe("FT 1600.00 (2).pdf");
	});

	it("checks Write permission on explicit parent, allows locked explicit parent, and falls back when destination is locked or rejects filters", async () => {
		const { aspectsService, nodeService, folderPath } = await createHarness();

		await aspectsService.createAspect(adminCtx, {
			uuid: "report",
			title: "Relatório",
			description: "Report",
			locationPolicy: "existing",
			locations: ["/StrictDest/", "/LockedDest/", "/FallbackDest/"],
			filters: [],
			properties: [],
		});

		const readOnlyParent = (await nodeService.create(adminCtx, {
			title: "ReadOnlyParent",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
			permissions: {
				group: ["Read", "Write"],
				authenticated: ["Read"],
				anonymous: [],
				advanced: {},
			},
		})).right;

		const lockedParent = (await nodeService.create(adminCtx, {
			title: "LockedParent",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
			permissions: {
				group: ["Read", "Write"],
				authenticated: ["Read", "Write"],
				anonymous: [],
				advanced: {},
			},
		})).right;
		await nodeService.lock(adminCtx, lockedParent.uuid);

		// StrictDest only accepts PDFs -> rejects metanode
		await nodeService.create(adminCtx, {
			title: "StrictDest",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
			filters: [["mimetype", "==", "application/pdf"]],
		});

		const lockedDest = (await nodeService.create(adminCtx, {
			title: "LockedDest",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
		})).right;
		await nodeService.lock(adminCtx, lockedDest.uuid);

		await nodeService.create(adminCtx, {
			title: "FallbackDest",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
		});

		// Explicit parent without Write -> ForbiddenError
		const forbidden = await nodeService.create(userCtx, {
			title: "Forbidden Doc",
			parent: readOnlyParent.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["report"],
		});
		expect(forbidden.isLeft()).toBe(true);
		expect(forbidden.value).toBeInstanceOf(ForbiddenError);

		// Explicit locked parent with Write succeeds (node is not placed there);
		// StrictDest rejects filters, LockedDest is locked -> lands in FallbackDest
		const filed = await nodeService.create(userCtx, {
			title: "Filed Doc",
			parent: lockedParent.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["report"],
		});
		expect(filed.isRight(), filed.isLeft() ? filed.value.message : undefined).toBe(true);
		expect(await folderPath(filed.right.parent)).toBe("/FallbackDest");
	});

	it("evaluates @title against destination folder and does not create empty folders when title fields are missing", async () => {
		const { aspectsService, nodeService, repository, folderPath } = await createHarness();

		await aspectsService.createAspect(adminCtx, {
			uuid: "memo",
			title: "Memorando",
			description: "Memo",
			extends: ["document"],
			locationPolicy: "create-if-missing",
			locations: [
				"/Memos/{document:date, yyyy}/{@title} - {memo:code}",
				"/Invalidos/",
			],
			filters: [],
			properties: [{ name: "code", title: "Código", type: "string" }],
		});

		// Missing memo:code must NOT leave /Memos/2026 created when falling back to /Invalidos/
		const missingCode = await nodeService.create(adminCtx, {
			title: "Draft Memo",
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["memo"],
			properties: { "document:date": "2026-08-12" },
		});
		expect(missingCode.isRight(), missingCode.isLeft() ? missingCode.value.message : undefined)
			.toBe(true);
		expect(await folderPath(missingCode.right.parent)).toBe("/Invalidos");
		const memosCheck = await repository.filter([["title", "==", "Memos"]]);
		expect(memosCheck.nodes.length).toBe(0);

		// With memo:code, @title resolves to the destination folder ("2026")
		const complete = await nodeService.create(adminCtx, {
			title: "Draft Memo",
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["memo"],
			properties: { "document:date": "2026-08-12", "memo:code": "M01" },
		});
		expect(complete.isRight(), complete.isLeft() ? complete.value.message : undefined).toBe(true);
		expect(await folderPath(complete.right.parent)).toBe("/Memos/2026");
		expect(complete.right.title).toBe("2026 - M01");
	});

	it("enforces Read permission on {aspect:prop.field} for user writes while refile reads as system, and enforces Write for anonymous", async () => {
		const { aspectsService, nodeService, folderPath } = await createHarness();

		const secretFolder = (await nodeService.create(adminCtx, {
			title: "SecretClients",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
			permissions: {
				group: [],
				authenticated: [],
				anonymous: [],
				advanced: {},
			},
		})).right;
		const secretCustomer = (await nodeService.create(adminCtx, {
			title: "Top Secret Corp",
			parent: secretFolder.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["customer"],
		})).right;

		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["document"],
			locationPolicy: "create-if-missing",
			locations: [
				"/Facturas/{document:date, yyyy}/{document:date, yyyy-MM-dd} - {invoice:customer.title, %.10s}",
				"/Invalidos/",
			],
			filters: [],
			properties: [{ name: "customer", title: "Cliente", type: "uuid", target: "customer" }],
		});

		// userCtx cannot read secretCustomer -> {invoice:customer.title} counts as missing -> falls back to /Invalidos/
		const created = await nodeService.create(userCtx, {
			title: "Invoice One",
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "document:date": "2026-08-12", "invoice:customer": secretCustomer.uuid },
		});
		expect(created.isRight(), created.isLeft() ? created.value.message : undefined).toBe(true);
		expect(await folderPath(created.right.parent)).toBe("/Invalidos");
		expect(created.right.title).toBe("Invoice One");

		// Admin refile reads as system -> resolves secretCustomer.title and moves into /Facturas/2026
		const refiled = await nodeService.refileAspect(adminCtx, "invoice", false);
		expect(refiled.isRight()).toBe(true);
		expect(refiled.right.moved).toBe(1);
		const afterRefile = (await nodeService.get(adminCtx, created.right.uuid)).right;
		expect(afterRefile.title).toBe("2026-08-12 - Top Secret");
		expect(await folderPath(afterRefile.parent)).toBe("/Facturas/2026");

		// Anonymous principal with parent only uses locations where anonymous has Write
		await aspectsService.createAspect(adminCtx, {
			uuid: "public-form",
			title: "Public Form",
			description: "Form",
			locationPolicy: "existing",
			locations: ["/PrivateInbox/", "/PublicInbox/"],
			filters: [],
			properties: [],
		});
		const anonUploadParent = (await nodeService.create(adminCtx, {
			title: "AnonUpload",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
			permissions: {
				group: ["Read", "Write"],
				authenticated: ["Read", "Write"],
				anonymous: ["Read", "Write"],
				advanced: {},
			},
		})).right;
		await nodeService.create(adminCtx, {
			title: "PrivateInbox",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
			permissions: {
				group: ["Read", "Write"],
				authenticated: ["Read", "Write"],
				anonymous: [],
				advanced: {},
			},
		});
		await nodeService.create(adminCtx, {
			title: "PublicInbox",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
			permissions: {
				group: ["Read", "Write"],
				authenticated: ["Read", "Write"],
				anonymous: ["Read", "Write"],
				advanced: {},
			},
		});

		const anonCreated = await nodeService.create(anonCtx, {
			title: "Submission 1",
			parent: anonUploadParent.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["public-form"],
		});
		expect(anonCreated.isRight(), anonCreated.isLeft() ? anonCreated.value.message : undefined)
			.toBe(true);
		expect(await folderPath(anonCreated.right.parent)).toBe("/PublicInbox");
	});

	it("is idempotent across repeated no-op updates and reports refile errors for failed locations and folder cycles", async () => {
		const { aspectsService, nodeService, bus, customer } = await createHarness();

		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["document"],
			locationPolicy: "create-if-missing",
			locations: [
				"/Facturas/{document:date, yyyy}/{document:date, yyyy-MM-dd} - {invoice:customer.title, %.10s}",
			],
			filters: [],
			properties: [{ name: "customer", title: "Cliente", type: "uuid", target: "customer" }],
		});

		const created = (await nodeService.createFile(
			adminCtx,
			new File(["pdf"], "scan.pdf", { type: "application/pdf" }),
			{
				title: "scan.pdf",
				aspects: ["invoice"],
				properties: { "document:date": "2026-08-12", "invoice:customer": customer.uuid },
			},
		)).right;

		const events: NodeUpdatedEvent[] = [];
		bus.subscribe(NodeUpdatedEvent.EVENT_ID, {
			handle: (evt) => {
				events.push(evt as NodeUpdatedEvent);
			},
		});

		// Two no-op updates do not rename or append (2) and emit no events
		expect((await nodeService.update(adminCtx, created.uuid, {})).isRight()).toBe(true);
		expect(
			(await nodeService.update(adminCtx, created.uuid, {
				properties: { "document:date": "2026-08-12" },
			})).isRight(),
		).toBe(true);
		expect((await nodeService.get(adminCtx, created.uuid)).right.title).toBe(
			"2026-08-12 - Clínica Ve.pdf",
		);
		expect(events.length).toBe(0);

		// Refile status: "error" when no location applies (aspect updated to require missing field with existing policy)
		await aspectsService.createAspect(adminCtx, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["document"],
			locationPolicy: "existing",
			locations: ["/DoesNotExist/"],
			filters: [],
			properties: [{ name: "customer", title: "Cliente", type: "uuid", target: "customer" }],
		});
		const errRefile = await nodeService.refileAspect(adminCtx, "invoice", false);
		expect(errRefile.isRight()).toBe(true);
		expect(errRefile.right.failed).toBe(1);
		expect(errRefile.right.items[0].status).toBe("error");
		expect(errRefile.right.items[0].reason).toContain("No location applies");

		// Refile of a folder that would move it into its own descendant fails with cycle error
		await aspectsService.createAspect(adminCtx, {
			uuid: "project-folder",
			title: "Project Folder",
			description: "Project",
			filters: [],
			properties: [],
		});
		const projFolder = (await nodeService.create(adminCtx, {
			title: "Alpha",
			parent: Nodes.ROOT_FOLDER_UUID,
			mimetype: Nodes.FOLDER_MIMETYPE,
			aspects: ["project-folder"],
		})).right;
		await nodeService.create(adminCtx, {
			title: "SubAlpha",
			parent: projFolder.uuid,
			mimetype: Nodes.FOLDER_MIMETYPE,
		});

		await aspectsService.createAspect(adminCtx, {
			uuid: "project-folder",
			title: "Project Folder",
			description: "Project",
			locationPolicy: "existing",
			locations: ["/Alpha/SubAlpha/"],
			filters: [],
			properties: [],
		});

		const cycleDry = await nodeService.refileAspect(adminCtx, "project-folder", true);
		expect(cycleDry.isRight()).toBe(true);
		expect(cycleDry.right.failed).toBe(1);
		expect(cycleDry.right.items[0].status).toBe("error");
		expect(cycleDry.right.items[0].reason).toContain("Cannot move a folder into itself");

		const cycleLive = await nodeService.refileAspect(adminCtx, "project-folder", false);
		expect(cycleLive.isRight()).toBe(true);
		expect(cycleLive.right.failed).toBe(1);
		expect((await nodeService.get(adminCtx, projFolder.uuid)).right.parent).toBe(
			Nodes.ROOT_FOLDER_UUID,
		);
	});

	it("rejects adding locations to an existing aspect when existing nodes already carry another location-bearing aspect", async () => {
		const { aspectsService, nodeService } = await createHarness();

		await aspectsService.createAspect(adminCtx, {
			uuid: "aspect-one",
			title: "Aspect One",
			description: "One",
			locationPolicy: "create-if-missing",
			locations: ["/AreaOne/"],
			filters: [],
			properties: [],
		});
		await aspectsService.createAspect(adminCtx, {
			uuid: "aspect-two",
			title: "Aspect Two",
			description: "Two",
			filters: [],
			properties: [],
		});

		const dual = (await nodeService.create(adminCtx, {
			title: "Dual Node",
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["aspect-one", "aspect-two"],
		})).right;

		const conflict = await aspectsService.createAspect(adminCtx, {
			uuid: "aspect-two",
			title: "Aspect Two",
			description: "Two",
			locationPolicy: "create-if-missing",
			locations: ["/AreaTwo/"],
			filters: [],
			properties: [],
		});
		expect(conflict.isLeft()).toBe(true);
		if (conflict.isLeft()) {
			expect(conflict.value.message).toContain(dual.uuid);
			expect(conflict.value.message).toContain("both define locations");
		}
	});

	describe("folder UUID anchors ($uuid=)", () => {
		it("warns on upload when a literal anchor does not exist or is not a folder", async () => {
			const { aspectsService, nodeService } = await createHarness();

			const existingFolder = (await nodeService.create(adminCtx, {
				title: "Existing Anchor",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
			})).right;
			const aFile = (await nodeService.createFile(
				adminCtx,
				new File(["hello"], "note.txt", { type: "text/plain" }),
				{ parent: existingFolder.uuid, title: "note.txt" },
			)).right;

			const missingRes = await aspectsService.createAspect(adminCtx, {
				uuid: "lit-missing",
				title: "Lit Missing",
				description: "Missing literal anchor",
				locations: ["$uuid=nonexistent-folder-123/"],
				filters: [],
				properties: [],
			});
			expect(missingRes.isRight()).toBe(true);
			expect(
				missingRes.right.warnings?.some((w) => w.includes("does not exist")),
			).toBe(true);

			const fileRes = await aspectsService.createAspect(adminCtx, {
				uuid: "lit-file",
				title: "Lit File",
				description: "File as literal anchor",
				locations: [`$uuid=${aFile.uuid}/`],
				filters: [],
				properties: [],
			});
			expect(fileRes.isRight()).toBe(true);
			expect(
				fileRes.right.warnings?.some((w) => w.includes("is not a folder")),
			).toBe(true);

			const okRes = await aspectsService.createAspect(adminCtx, {
				uuid: "lit-ok",
				title: "Lit Ok",
				description: "Valid literal anchor",
				locations: [`$uuid=${existingFolder.uuid}/`],
				filters: [],
				properties: [],
			});
			expect(okRes.isRight()).toBe(true);
			expect(okRes.right.warnings).toBeUndefined();
		});

		it("files into literal and dynamic anchors with existing and create-if-missing without ever creating the anchor", async () => {
			const { aspectsService, nodeService } = await createHarness();

			const processesRoot = (await nodeService.create(adminCtx, {
				title: "Processos",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
			})).right;
			const yearFolder = (await nodeService.create(adminCtx, {
				title: "2026",
				parent: processesRoot.uuid,
				mimetype: Nodes.FOLDER_MIMETYPE,
			})).right;
			const procA = (await nodeService.create(adminCtx, {
				title: "IMP-001",
				parent: yearFolder.uuid,
				mimetype: Nodes.FOLDER_MIMETYPE,
			})).right;
			const procB = (await nodeService.create(adminCtx, {
				title: "IMP-002",
				parent: yearFolder.uuid,
				mimetype: Nodes.FOLDER_MIMETYPE,
			})).right;
			const fallbackFolder = (await nodeService.create(adminCtx, {
				title: "Por classificar",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
			})).right;

			// 1. Literal anchor directly
			await aspectsService.createAspect(adminCtx, {
				uuid: "lit-anchored",
				title: "Literal Anchored",
				description: "Literal anchor aspect",
				locationPolicy: "existing",
				locations: [`$uuid=${procA.uuid}/`],
				filters: [],
				properties: [],
			});
			const litNode = (await nodeService.create(adminCtx, {
				title: "Literal Doc",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["lit-anchored"],
			})).right;
			expect(litNode.parent).toBe(procA.uuid);
			expect(litNode.title).toBe("Literal Doc");

			// 2. Dynamic anchor with subfolder creation + {@title} title segment + fallback
			await aspectsService.createAspect(adminCtx, {
				uuid: "import-batch",
				title: "Import Batch",
				description: "Batch inside process",
				locationPolicy: "create-if-missing",
				locations: [
					"$uuid={import-batch:process}/Lotes/{@title} - {import-batch:code}",
					`$uuid=${fallbackFolder.uuid}/`,
				],
				filters: [],
				properties: [
					{ name: "process", title: "Process", type: "uuid", required: false },
					{ name: "code", title: "Code", type: "string", required: true },
				],
			});

			// With valid process -> creates Lotes subfolder inside procA and reads @title === "Lotes"
			const batch1 = (await nodeService.create(adminCtx, {
				title: "Initial",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["import-batch"],
				properties: {
					"import-batch:process": procA.uuid,
					"import-batch:code": "B01",
				},
			})).right;
			const lotesA = (await nodeService.get(adminCtx, batch1.parent)).right;
			expect(lotesA.title).toBe("Lotes");
			expect(lotesA.parent).toBe(procA.uuid);
			expect(batch1.title).toBe("Lotes - B01");

			// Empty anchor property -> falls back to fallbackFolder
			const batchFallback = (await nodeService.create(adminCtx, {
				title: "Orphan Batch",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["import-batch"],
				properties: { "import-batch:code": "B02" },
			})).right;
			expect(batchFallback.parent).toBe(fallbackFolder.uuid);
			expect(batchFallback.title).toBe("Orphan Batch");

			// Updating anchor property moves the node to procB/Lotes
			const movedOrErr = await nodeService.update(adminCtx, batch1.uuid, {
				properties: { "import-batch:process": procB.uuid },
			});
			expect(movedOrErr.isRight()).toBe(true);
			const afterMove = (await nodeService.get(adminCtx, batch1.uuid)).right;
			const lotesB = (await nodeService.get(adminCtx, afterMove.parent)).right;
			expect(lotesB.title).toBe("Lotes");
			expect(lotesB.parent).toBe(procB.uuid);

			// Renaming and moving the anchor folder does NOT move batch1 on a subsequent update
			await nodeService.update(adminCtx, procB.uuid, {
				title: "IMP-002-RENAMED",
				parent: processesRoot.uuid,
			});
			const afterAnchorRename = await nodeService.update(adminCtx, batch1.uuid, {
				description: "touched after anchor rename",
			});
			expect(afterAnchorRename.isRight()).toBe(true);
			expect((await nodeService.get(adminCtx, batch1.uuid)).right.parent).toBe(lotesB.uuid);

			// Nonexistent literal anchor is NEVER created even with create-if-missing
			await aspectsService.createAspect(adminCtx, {
				uuid: "never-create-anchor",
				title: "Never Create Anchor",
				description: "Missing anchor falls through",
				locationPolicy: "create-if-missing",
				locations: ["$uuid=missing-anchor-uuid/Sub/", `$uuid=${fallbackFolder.uuid}/`],
				filters: [],
				properties: [],
			});
			const fellThrough = (await nodeService.create(adminCtx, {
				title: "Fell Through",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["never-create-anchor"],
			})).right;
			expect(fellThrough.parent).toBe(fallbackFolder.uuid);
			expect((await nodeService.get(adminCtx, "missing-anchor-uuid")).isLeft()).toBe(true);

			// No applicable location -> 400 with reasons
			await aspectsService.createAspect(adminCtx, {
				uuid: "no-fallback-anchor",
				title: "No Fallback Anchor",
				description: "Fails when anchor empty",
				locationPolicy: "existing",
				locations: ["$uuid={no-fallback-anchor:process}/"],
				filters: [],
				properties: [{ name: "process", title: "Process", type: "uuid", required: false }],
			});
			const failedNoLoc = await nodeService.create(adminCtx, {
				title: "No Location Node",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["no-fallback-anchor"],
			});
			expect(failedNoLoc.isLeft()).toBe(true);
			if (failedNoLoc.isLeft()) {
				expect(failedNoLoc.value).toBeInstanceOf(BadRequestError);
				expect(failedNoLoc.value.message).toContain("No location applies");
				expect(failedNoLoc.value.message).toContain("is empty");
			}
		});

		it("enforces anchor readability, folder-only type, dynamic Write permission, literal admin bypass, anonymous Write, and refile", async () => {
			const { aspectsService, nodeService } = await createHarness();

			const secretFolder = (await nodeService.create(adminCtx, {
				title: "Secret Folder",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: [],
					anonymous: [],
					advanced: {},
				},
			})).right;
			const readOnlyFolder = (await nodeService.create(adminCtx, {
				title: "ReadOnly Folder",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read"],
					anonymous: [],
					advanced: {},
				},
			})).right;
			const writableFolder = (await nodeService.create(adminCtx, {
				title: "Writable Folder",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read", "Write"],
					anonymous: [],
					advanced: {},
				},
			})).right;
			const publicFolder = (await nodeService.create(adminCtx, {
				title: "Public Anchor",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read", "Write"],
					anonymous: ["Read", "Write"],
					advanced: {},
				},
			})).right;
			const smartFolder = (await nodeService.create(adminCtx, {
				title: "Smart Anchor",
				parent: writableFolder.uuid,
				mimetype: Nodes.SMART_FOLDER_MIMETYPE,
				filters: [["mimetype", "==", Nodes.META_NODE_MIMETYPE]],
			})).right;
			const plainFile = (await nodeService.createFile(
				adminCtx,
				new File(["data"], "plain.txt", { type: "text/plain" }),
				{ parent: writableFolder.uuid, title: "plain.txt" },
			)).right;

			await aspectsService.createAspect(adminCtx, {
				uuid: "dyn-anchor-doc",
				title: "Dynamic Anchor Doc",
				description: "Dynamic anchor test",
				locationPolicy: "create-if-missing",
				locations: ["$uuid={dyn-anchor-doc:folder}/Docs/"],
				filters: [],
				properties: [{ name: "folder", title: "Folder", type: "uuid", required: true }],
			});

			// Unreadable anchor and nonexistent anchor -> identical "not found" error on create (U1-6)
			const unreadableErr = await nodeService.create(userCtx, {
				title: "Try Secret",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["dyn-anchor-doc"],
				properties: { "dyn-anchor-doc:folder": secretFolder.uuid },
			});
			const missingUuid = "missing-anchor-9999";
			const missingErr = await nodeService.create(userCtx, {
				title: "Try Missing",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["dyn-anchor-doc"],
				properties: { "dyn-anchor-doc:folder": missingUuid },
			});
			expect(unreadableErr.isLeft()).toBe(true);
			expect(missingErr.isLeft()).toBe(true);
			if (unreadableErr.isLeft() && missingErr.isLeft()) {
				expect(unreadableErr.value).toBeInstanceOf(BadRequestError);
				expect(missingErr.value).toBeInstanceOf(BadRequestError);
				expect(unreadableErr.value.message).toBe(`anchor '${secretFolder.uuid}' not found`);
				expect(missingErr.value.message).toBe(`anchor '${missingUuid}' not found`);
				expect(unreadableErr.value.message.replace(secretFolder.uuid, "<uuid>")).toBe(
					missingErr.value.message.replace(missingUuid, "<uuid>"),
				);
			}

			// File or SmartFolder as anchor -> "is not a folder"
			for (const nonFolder of [plainFile, smartFolder]) {
				const err = await nodeService.create(userCtx, {
					title: "Try NonFolder",
					mimetype: Nodes.META_NODE_MIMETYPE,
					aspects: ["dyn-anchor-doc"],
					properties: { "dyn-anchor-doc:folder": nonFolder.uuid },
				});
				expect(err.isLeft()).toBe(true);
				if (err.isLeft()) {
					expect(err.value.message).toContain("is not a folder");
				}
			}

			// Readable but non-writable dynamic anchor -> rejected with 403 ForbiddenError
			const noWriteErr = await nodeService.create(userCtx, {
				title: "Try ReadOnly",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["dyn-anchor-doc"],
				properties: { "dyn-anchor-doc:folder": readOnlyFolder.uuid },
			});
			expect(noWriteErr.isLeft()).toBe(true);
			if (noWriteErr.isLeft()) {
				expect(noWriteErr.value).toBeInstanceOf(ForbiddenError);
				expect(noWriteErr.value.message).toContain("anchor folder is not writable");
			}

			// Writable dynamic anchor -> succeeds for user
			const okUser = await nodeService.create(userCtx, {
				title: "User Doc",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["dyn-anchor-doc"],
				properties: { "dyn-anchor-doc:folder": writableFolder.uuid },
			});
			expect(okUser.isRight()).toBe(true);

			// Literal anchor in ReadOnly folder (no Write for user) -> ACCEPTED for authenticated user (admin-defined)
			await aspectsService.createAspect(adminCtx, {
				uuid: "lit-readonly",
				title: "Literal ReadOnly",
				description: "Admin literal anchor",
				locationPolicy: "existing",
				locations: [`$uuid=${readOnlyFolder.uuid}/`],
				filters: [],
				properties: [],
			});
			const litUserOk = await nodeService.create(userCtx, {
				title: "Literal Allowed",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["lit-readonly"],
			});
			expect(litUserOk.isRight()).toBe(true);
			expect(litUserOk.right.parent).toBe(readOnlyFolder.uuid);

			// Anonymous principal: skips non-writable literal anchor and uses public writable anchor
			await aspectsService.createAspect(adminCtx, {
				uuid: "anon-anchor",
				title: "Anon Anchor",
				description: "Anonymous anchor test",
				locationPolicy: "existing",
				locations: [`$uuid=${readOnlyFolder.uuid}/`, `$uuid=${publicFolder.uuid}/`],
				filters: [],
				properties: [],
			});
			const anonOk = await nodeService.create(anonCtx, {
				title: "Anon Node",
				parent: publicFolder.uuid,
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["anon-anchor"],
			});
			expect(anonOk.isRight()).toBe(true);
			expect(anonOk.right.parent).toBe(publicFolder.uuid);

			// Admin refile works on dynamic anchor even in secretFolder and reports real folderPath in from/to
			await aspectsService.createAspect(adminCtx, {
				uuid: "refile-anchor-doc",
				title: "Refile Anchor Doc",
				description: "Refile test",
				filters: [],
				properties: [{ name: "folder", title: "Folder", type: "uuid", required: true }],
			});
			const stray = (await nodeService.create(adminCtx, {
				title: "Stray Doc",
				parent: writableFolder.uuid,
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["refile-anchor-doc"],
				properties: { "refile-anchor-doc:folder": secretFolder.uuid },
			})).right;
			await aspectsService.createAspect(adminCtx, {
				uuid: "refile-anchor-doc",
				title: "Refile Anchor Doc",
				description: "Refile test",
				locationPolicy: "create-if-missing",
				locations: ["$uuid={refile-anchor-doc:folder}/Lotes/"],
				filters: [],
				properties: [{ name: "folder", title: "Folder", type: "uuid", required: true }],
			});

			const dry = await nodeService.refileAspect(adminCtx, "refile-anchor-doc", true);
			expect(dry.isRight()).toBe(true);
			expect(dry.right.moved).toBe(1);
			expect(dry.right.items[0].from).toBe("/Writable Folder");
			expect(dry.right.items[0].to).toBe("/Secret Folder/Lotes/Stray Doc");

			const live = await nodeService.refileAspect(adminCtx, "refile-anchor-doc", false);
			expect(live.isRight()).toBe(true);
			expect(live.right.moved).toBe(1);
			expect(live.right.items[0].to).toBe("/Secret Folder/Lotes/Stray Doc");
			const movedNode = (await nodeService.get(adminCtx, stray.uuid)).right;
			const movedParent = (await nodeService.get(adminCtx, movedNode.parent)).right;
			expect(movedParent.title).toBe("Lotes");
			expect(movedParent.parent).toBe(secretFolder.uuid);
		});

		it("blocks folder cycles when anchoring a folder inside itself or a descendant without creating subfolders", async () => {
			const { aspectsService, nodeService } = await createHarness();

			await aspectsService.createAspect(adminCtx, {
				uuid: "anchored-folder",
				title: "Anchored Folder",
				description: "Folder anchored by relation",
				locationPolicy: "create-if-missing",
				locations: ["$uuid={anchored-folder:target}/Sub/", "/Fallback/"],
				filters: [["mimetype", "==", Nodes.FOLDER_MIMETYPE]],
				properties: [{ name: "target", title: "Target", type: "uuid", required: false }],
			});

			const folderA = (await nodeService.create(adminCtx, {
				title: "Folder A",
				mimetype: Nodes.FOLDER_MIMETYPE,
				aspects: ["anchored-folder"],
			})).right;
			const childB = (await nodeService.create(adminCtx, {
				title: "Child B",
				parent: folderA.uuid,
				mimetype: Nodes.FOLDER_MIMETYPE,
			})).right;

			// Self anchor -> rejected as cycle, and no "Sub" folder created inside folderA
			const selfCycle = await nodeService.update(adminCtx, folderA.uuid, {
				properties: { "anchored-folder:target": folderA.uuid },
			});
			expect(selfCycle.isLeft()).toBe(true);
			if (selfCycle.isLeft()) {
				expect(selfCycle.value.message).toContain("Cannot move a folder into itself");
			}
			const childrenOfA = (await nodeService.list(adminCtx, folderA.uuid)).right;
			expect(childrenOfA.map((c) => c.title)).toEqual(["Child B"]);

			// Descendant anchor -> rejected as cycle, and no "Sub" folder created inside childB
			const descCycle = await nodeService.update(adminCtx, folderA.uuid, {
				properties: { "anchored-folder:target": childB.uuid },
			});
			expect(descCycle.isLeft()).toBe(true);
			if (descCycle.isLeft()) {
				expect(descCycle.value.message).toContain("Cannot move a folder into itself");
			}
			expect((await nodeService.list(adminCtx, childB.uuid)).right).toEqual([]);

			// Absolute create-if-missing template targeting a subfolder inside the folder itself ->
			// rejected before creating "Sub" (U1-3)
			await aspectsService.createAspect(adminCtx, {
				uuid: "abs-cycle-folder",
				title: "Absolute Cycle Folder",
				description: "Absolute template cycle check",
				locationPolicy: "create-if-missing",
				locations: ["/SelfRoot/Sub/"],
				filters: [["mimetype", "==", Nodes.FOLDER_MIMETYPE]],
				properties: [],
			});
			const selfRoot = (await nodeService.create(adminCtx, {
				title: "SelfRoot",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
			})).right;
			const absCycle = await nodeService.update(adminCtx, selfRoot.uuid, {
				aspects: ["abs-cycle-folder"],
			});
			expect(absCycle.isLeft()).toBe(true);
			if (absCycle.isLeft()) {
				expect(absCycle.value.message).toContain("Cannot move a folder into itself");
			}
			expect((await nodeService.list(adminCtx, selfRoot.uuid)).right).toEqual([]);
		});

		it("enforces A3 (already-authorized updates vs real changes failing fast without fallback)", async () => {
			const { aspectsService, nodeService } = await createHarness();

			// Anchor folder where userCtx has NEITHER Read NOR Write
			const lockedOutAnchor = (await nodeService.create(adminCtx, {
				title: "LockedOut Anchor",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: [],
					anonymous: [],
					advanced: {},
				},
			})).right;
			// Subfolder inside lockedOutAnchor where userCtx HAS Read and Write
			const editableSub = (await nodeService.create(adminCtx, {
				title: "SubFolder",
				parent: lockedOutAnchor.uuid,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read", "Write"],
					anonymous: [],
					advanced: {},
				},
			})).right;
			const readOnlyTarget = (await nodeService.create(adminCtx, {
				title: "ReadOnly Target",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read"],
					anonymous: [],
					advanced: {},
				},
			})).right;
			const secretTarget = (await nodeService.create(adminCtx, {
				title: "Secret Target",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: [],
					anonymous: [],
					advanced: {},
				},
			})).right;
			const writableOutside = (await nodeService.create(adminCtx, {
				title: "Writable Outside",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read", "Write"],
					anonymous: [],
					advanced: {},
				},
			})).right;
			const fallbackFolder = (await nodeService.create(adminCtx, {
				title: "Fallback Folder",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read", "Write"],
					anonymous: [],
					advanced: {},
				},
			})).right;

			await aspectsService.createAspect(adminCtx, {
				uuid: "a3-doc",
				title: "A3 Doc",
				description: "Dynamic anchor with fallback",
				locationPolicy: "create-if-missing",
				locations: [
					"$uuid={a3-doc:anchor}/SubFolder/{a3-doc:code}",
					`$uuid=${fallbackFolder.uuid}/`,
				],
				filters: [],
				properties: [
					{ name: "anchor", title: "Anchor", type: "uuid", required: false },
					{ name: "code", title: "Code", type: "string", required: true },
				],
			});

			// Admin creates the doc inside lockedOutAnchor/SubFolder
			const doc = (await nodeService.create(adminCtx, {
				title: "Initial",
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["a3-doc"],
				properties: {
					"a3-doc:anchor": lockedOutAnchor.uuid,
					"a3-doc:code": "DOC-001",
				},
			})).right;
			expect(doc.parent).toBe(editableSub.uuid);
			expect(doc.title).toBe("DOC-001");

			// 1. Update only description by userCtx (no Read and no Write on anchor): succeeds, does not move
			const descUpd = await nodeService.update(userCtx, doc.uuid, {
				description: "Updated description",
			});
			expect(descUpd.isRight()).toBe(true);
			const afterDesc = (await nodeService.get(adminCtx, doc.uuid)).right;
			expect(afterDesc.parent).toBe(editableSub.uuid);
			expect(afterDesc.description).toBe("Updated description");

			// 2. Rename within the same anchor (change relative title field) by userCtx without Write on anchor: succeeds
			const renameUpd = await nodeService.update(userCtx, doc.uuid, {
				properties: { "a3-doc:code": "DOC-002" },
			});
			expect(renameUpd.isRight()).toBe(true);
			const afterRename = (await nodeService.get(adminCtx, doc.uuid)).right;
			expect(afterRename.parent).toBe(editableSub.uuid);
			expect(afterRename.title).toBe("DOC-002");

			// 3. Change anchor property to a folder without Write -> 403 ForbiddenError, does NOT fall back
			const toReadOnly = await nodeService.update(userCtx, doc.uuid, {
				properties: { "a3-doc:anchor": readOnlyTarget.uuid },
			});
			expect(toReadOnly.isLeft()).toBe(true);
			if (toReadOnly.isLeft()) {
				expect(toReadOnly.value).toBeInstanceOf(ForbiddenError);
				expect(toReadOnly.value.message).toContain("anchor folder is not writable");
			}
			expect((await nodeService.get(adminCtx, doc.uuid)).right.parent).toBe(editableSub.uuid);

			// 4. Change anchor property to nonexistent vs unreadable -> identical error message, does NOT fall back
			const toMissing = await nodeService.update(userCtx, doc.uuid, {
				properties: { "a3-doc:anchor": "missing-uuid-9999" },
			});
			const toSecret = await nodeService.update(userCtx, doc.uuid, {
				properties: { "a3-doc:anchor": secretTarget.uuid },
			});
			expect(toMissing.isLeft()).toBe(true);
			expect(toSecret.isLeft()).toBe(true);
			if (toMissing.isLeft() && toSecret.isLeft()) {
				expect(toMissing.value.message).toBe("anchor 'missing-uuid-9999' not found");
				expect(toSecret.value.message).toBe(`anchor '${secretTarget.uuid}' not found`);
			}
			expect((await nodeService.get(adminCtx, doc.uuid)).right.parent).toBe(editableSub.uuid);

			// 5. Add anchored aspect to an existing node outside the anchor without Write on anchor -> 403 ForbiddenError
			const plain = (await nodeService.create(userCtx, {
				title: "Existing Plain",
				parent: writableOutside.uuid,
				mimetype: Nodes.META_NODE_MIMETYPE,
			})).right;
			const attachRes = await nodeService.update(userCtx, plain.uuid, {
				aspects: ["a3-doc"],
				properties: {
					"a3-doc:anchor": readOnlyTarget.uuid,
					"a3-doc:code": "DOC-003",
				},
			});
			expect(attachRes.isLeft()).toBe(true);
			if (attachRes.isLeft()) {
				expect(attachRes.value).toBeInstanceOf(ForbiddenError);
			}
			expect((await nodeService.get(adminCtx, plain.uuid)).right.parent).toBe(
				writableOutside.uuid,
			);
		});

		it("enforces A4: warns on upload/validateDraft with existing node count, blocks pre-refile edit with 403, and allows edit after refile", async () => {
			const { aspectsService, nodeService } = await createHarness();

			// Anchor folder: userCtx has Read (not Write)
			const anchorFolder = (await nodeService.create(adminCtx, {
				title: "Process Anchor",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read"],
					anonymous: [],
					advanced: {},
				},
			})).right;
			// Subfolder inside anchorFolder: userCtx HAS Read and Write (where refile will place the doc)
			const anchorSub = (await nodeService.create(adminCtx, {
				title: "Docs",
				parent: anchorFolder.uuid,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read", "Write"],
					anonymous: [],
					advanced: {},
				},
			})).right;
			// Inbox outside the anchor: userCtx has Read and Write
			const inboxFolder = (await nodeService.create(adminCtx, {
				title: "Inbox Outside",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read", "Write"],
					anonymous: [],
					advanced: {},
				},
			})).right;

			// 1. Create aspect initially without locations and create an existing node outside the anchor
			await aspectsService.createAspect(adminCtx, {
				uuid: "a4-doc",
				title: "A4 Doc",
				description: "Existing aspect",
				filters: [],
				properties: [{ name: "process", title: "Process", type: "uuid", required: true }],
			});
			const existing = (await nodeService.create(adminCtx, {
				title: "Pre-existing Doc",
				parent: inboxFolder.uuid,
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["a4-doc"],
				properties: { "a4-doc:process": anchorFolder.uuid },
			})).right;

			// 2. validateDraft warns with existing node count and refile instruction
			const draftRes = await aspectsService.validateDraft(adminCtx, [
				{
					uuid: "a4-doc",
					title: "A4 Doc",
					description: "Existing aspect",
					locations: ["$uuid={a4-doc:process}/Docs/"],
					locationPolicy: "existing",
					filters: [],
					properties: [
						{ name: "process", title: "Process", type: "uuid", required: true },
					],
				},
			]);
			expect(draftRes.isRight()).toBe(true);
			expect(draftRes.right.valid).toBe(true);
			expect(
				draftRes.right.results[0].warnings.some(
					(w) => w.includes("1 existing node(s)") && w.includes("/-/refile"),
				),
			).toBe(true);

			// 3. Upload emits the same refile warning with count
			const uploadRes = await aspectsService.createAspect(adminCtx, {
				uuid: "a4-doc",
				title: "A4 Doc",
				description: "Existing aspect",
				locations: ["$uuid={a4-doc:process}/Docs/"],
				locationPolicy: "existing",
				filters: [],
				properties: [{ name: "process", title: "Process", type: "uuid", required: true }],
			});
			expect(uploadRes.isRight()).toBe(true);
			expect(
				uploadRes.right.warnings?.some(
					(w) => w.includes("1 existing node(s)") && w.includes("/-/refile"),
				),
			).toBe(true);

			// 4. Before refile: userCtx (no Write on anchorFolder) edits description -> 403 ForbiddenError
			const beforeRefile = await nodeService.update(userCtx, existing.uuid, {
				description: "Edit before refile",
			});
			expect(beforeRefile.isLeft()).toBe(true);
			if (beforeRefile.isLeft()) {
				expect(beforeRefile.value).toBeInstanceOf(ForbiddenError);
				expect(beforeRefile.value.message).toContain("anchor folder is not writable");
			}
			expect((await nodeService.get(adminCtx, existing.uuid)).right.parent).toBe(
				inboxFolder.uuid,
			);

			// 5. Admin runs refile -> moves existing node into anchorFolder/Docs
			const refileRes = await nodeService.refileAspect(adminCtx, "a4-doc", false);
			expect(refileRes.isRight()).toBe(true);
			expect(refileRes.right.moved).toBe(1);
			expect((await nodeService.get(adminCtx, existing.uuid)).right.parent).toBe(
				anchorSub.uuid,
			);

			// 6. After refile: same edit by userCtx now succeeds without moving the node
			const afterRefile = await nodeService.update(userCtx, existing.uuid, {
				description: "Edit after refile",
			});
			expect(afterRefile.isRight()).toBe(true);
			const updated = (await nodeService.get(adminCtx, existing.uuid)).right;
			expect(updated.description).toBe("Edit after refile");
			expect(updated.parent).toBe(anchorSub.uuid);
		});

		it("blocks U1-1 privilege escalation via aspect switch or newly published location while node already sits in a subfolder of the anchor", async () => {
			const { aspectsService, nodeService } = await createHarness();

			// Victim: Read only for userCtx; Victim/Mine: Read+Write for userCtx
			const victim = (await nodeService.create(adminCtx, {
				title: "Victim",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read"],
					anonymous: [],
					advanced: {},
				},
			})).right;
			const mine = (await nodeService.create(adminCtx, {
				title: "Mine",
				parent: victim.uuid,
				mimetype: Nodes.FOLDER_MIMETYPE,
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read", "Write"],
					anonymous: [],
					advanced: {},
				},
			})).right;

			// Scenario 1: base-ref (no locations) -> child-ref extends base-ref with anchored create-if-missing
			await aspectsService.createAspect(adminCtx, {
				uuid: "base-ref",
				title: "Base Ref",
				description: "Base aspect without locations",
				filters: [],
				properties: [{ name: "anchor", title: "Anchor", type: "uuid", required: true }],
			});
			await aspectsService.createAspect(adminCtx, {
				uuid: "child-ref",
				title: "Child Ref",
				description: "Child aspect with anchored location",
				extends: ["base-ref"],
				locationPolicy: "create-if-missing",
				locations: ["$uuid={child-ref:anchor}/Stolen/"],
				filters: [],
				properties: [],
			});

			const node1 = (await nodeService.create(userCtx, {
				title: "In Mine",
				parent: mine.uuid,
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["base-ref"],
				properties: { "base-ref:anchor": victim.uuid },
			})).right;

			const escalateRes = await nodeService.update(userCtx, node1.uuid, {
				aspects: ["child-ref"],
			});
			expect(escalateRes.isLeft()).toBe(true);
			if (escalateRes.isLeft()) {
				expect(escalateRes.value).toBeInstanceOf(ForbiddenError);
				expect(escalateRes.value.message).toContain("anchor folder is not writable");
			}
			expect((await nodeService.get(adminCtx, node1.uuid)).right.parent).toBe(mine.uuid);
			const victimChildrenAfter1 = (await nodeService.list(adminCtx, victim.uuid)).right;
			expect(victimChildrenAfter1.map((c) => c.title)).toEqual(["Mine"]);

			// Scenario 2: admin publishes an anchored location on an aspect whose node already sits
			// in a subfolder of the anchor with the anchor property already stored -> real change
			// until refile
			await aspectsService.createAspect(adminCtx, {
				uuid: "later-anchored",
				title: "Later Anchored",
				description: "Aspect that gains an anchored location later",
				filters: [],
				properties: [{ name: "anchor", title: "Anchor", type: "uuid", required: true }],
			});
			const node2 = (await nodeService.create(userCtx, {
				title: "Already Inside Subfolder",
				parent: mine.uuid,
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["later-anchored"],
				properties: { "later-anchored:anchor": victim.uuid },
			})).right;

			// Admin publishes anchored location with create-if-missing
			const pubRes = await aspectsService.createAspect(adminCtx, {
				uuid: "later-anchored",
				title: "Later Anchored",
				description: "Aspect that gains an anchored location later",
				locationPolicy: "create-if-missing",
				locations: ["$uuid={later-anchored:anchor}/Stolen/"],
				filters: [],
				properties: [{ name: "anchor", title: "Anchor", type: "uuid", required: true }],
			});
			expect(pubRes.isRight()).toBe(true);

			// Before refile: editing description must be rejected with 403 and must NOT create Victim/Stolen
			const preRefileEdit = await nodeService.update(userCtx, node2.uuid, {
				description: "Try before refile",
			});
			expect(preRefileEdit.isLeft()).toBe(true);
			if (preRefileEdit.isLeft()) {
				expect(preRefileEdit.value).toBeInstanceOf(ForbiddenError);
				expect(preRefileEdit.value.message).toContain("anchor folder is not writable");
			}
			expect((await nodeService.get(adminCtx, node2.uuid)).right.parent).toBe(mine.uuid);
			expect((await nodeService.list(adminCtx, victim.uuid)).right.map((c) => c.title))
				.toEqual(["Mine"]);

			// Admin runs refile -> creates Victim/Stolen and moves node2 into it
			const refileRes = await nodeService.refileAspect(adminCtx, "later-anchored", false);
			expect(refileRes.isRight()).toBe(true);
			expect(refileRes.right.moved).toBe(1);
			const movedNode2 = (await nodeService.get(adminCtx, node2.uuid)).right;
			const stolenFolder = (await nodeService.get(adminCtx, movedNode2.parent)).right;
			expect(stolenFolder.title).toBe("Stolen");
			expect(stolenFolder.parent).toBe(victim.uuid);

			// Grant userCtx Write on Victim/Stolen (still Read-only on Victim) -> edit now succeeds
			const grantWrite = await nodeService.update(adminCtx, stolenFolder.uuid, {
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read", "Write"],
					anonymous: [],
					advanced: {},
				},
			});
			expect(grantWrite.isRight()).toBe(true);

			const postRefileEdit = await nodeService.update(userCtx, node2.uuid, {
				description: "Edit after refile",
			});
			expect(postRefileEdit.isRight()).toBe(true);
			expect((await nodeService.get(adminCtx, node2.uuid)).right.description).toBe(
				"Edit after refile",
			);
		});

		it("excludes descendants with own locations from A4 refile warning count (U1-5)", async () => {
			const { aspectsService, nodeService } = await createHarness();

			const anchorFolder = (await nodeService.create(adminCtx, {
				title: "U15 Anchor",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
			})).right;
			const customFolder = (await nodeService.create(adminCtx, {
				title: "CustomDest",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
			})).right;
			const inboxFolder = (await nodeService.create(adminCtx, {
				title: "U15 Inbox",
				parent: Nodes.ROOT_FOLDER_UUID,
				mimetype: Nodes.FOLDER_MIMETYPE,
			})).right;

			await aspectsService.createAspect(adminCtx, {
				uuid: "u15-parent",
				title: "U15 Parent",
				description: "Parent without locations initially",
				filters: [],
				properties: [{ name: "anchor", title: "Anchor", type: "uuid", required: true }],
			});
			await aspectsService.createAspect(adminCtx, {
				uuid: "u15-child-inherit",
				title: "U15 Child Inherit",
				description: "Inherits parent locations",
				extends: ["u15-parent"],
				filters: [],
				properties: [],
			});
			await aspectsService.createAspect(adminCtx, {
				uuid: "u15-child-override",
				title: "U15 Child Override",
				description: "Overrides with its own locations",
				extends: ["u15-parent"],
				locationPolicy: "existing",
				locations: ["/CustomDest/"],
				filters: [],
				properties: [],
			});

			await nodeService.create(adminCtx, {
				title: "Inherited Node",
				parent: inboxFolder.uuid,
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["u15-child-inherit"],
				properties: { "u15-parent:anchor": anchorFolder.uuid },
			});
			const overrideNode = (await nodeService.create(adminCtx, {
				title: "Override Node",
				parent: inboxFolder.uuid,
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["u15-child-override"],
				properties: { "u15-parent:anchor": anchorFolder.uuid },
			})).right;
			expect(overrideNode.parent).toBe(customFolder.uuid);

			const draftRes = await aspectsService.validateDraft(adminCtx, [
				{
					uuid: "u15-parent",
					title: "U15 Parent",
					description: "Parent gains anchored location",
					locationPolicy: "existing",
					locations: ["$uuid={u15-parent:anchor}/"],
					filters: [],
					properties: [{ name: "anchor", title: "Anchor", type: "uuid", required: true }],
				},
			]);
			expect(draftRes.isRight()).toBe(true);
			expect(
				draftRes.right.results[0].warnings.some(
					(w) => w.includes("1 existing node(s)") && w.includes("/-/refile"),
				),
			).toBe(true);
		});
	});
});
