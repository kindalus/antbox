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
	const aspectsService = new AspectsService(configRepo, {
		hierarchy,
		findNodesPage: async (filters: NodeFilters, pageSize: number, pageToken: number) => {
			const page = await repository.filter(filters, pageSize, pageToken);
			return right(page.nodes as NodeLike[]);
		},
		getNode: (uuid: string) =>
			uuid === Nodes.ROOT_FOLDER_UUID
				? Promise.resolve(right(createRootFolder()))
				: repository.getById(uuid),
	});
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
});
