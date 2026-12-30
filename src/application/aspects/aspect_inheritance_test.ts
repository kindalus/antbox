import { describe, it } from "bdd";
import { expect } from "expect";
import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { InMemoryEventBus } from "adapters/inmem/inmem_event_bus.ts";
import { InMemoryNodeRepository } from "adapters/inmem/inmem_node_repository.ts";
import { InMemoryStorageProvider } from "adapters/inmem/inmem_storage_provider.ts";
import { AspectHierarchy } from "application/aspects/aspect_hierarchy.ts";
import { AspectsService } from "application/aspects/aspects_service.ts";
import { NodeService } from "application/nodes/node_service.ts";
import { createRootFolder } from "application/nodes/root_folder.ts";
import type { AuthenticationContext } from "application/security/authentication_context.ts";
import type { NodeLike } from "domain/node_like.ts";
import type { NodeFilters } from "domain/nodes/node_filter.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { SmartFolderNode } from "domain/nodes/smart_folder_node.ts";
import { Groups } from "domain/users_groups/groups.ts";
import { BadRequestError } from "shared/antbox_error.ts";
import { right } from "shared/either.ts";
import { ValidationError } from "shared/validation_error.ts";

const admin: AuthenticationContext = {
	tenant: "test",
	mode: "Direct",
	principal: { email: "admin@test.com", groups: [Groups.ADMINS_GROUP_UUID] },
};

async function makeFixture() {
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
		getNode: (uuid: string) =>
			uuid === Nodes.ROOT_FOLDER_UUID
				? Promise.resolve(right(createRootFolder()))
				: repository.getById(uuid),
	});

	const folder = (await nodeService.create(admin, {
		title: "Documents",
		parent: Nodes.ROOT_FOLDER_UUID,
		mimetype: Nodes.FOLDER_MIMETYPE,
	})).right;

	return {
		configRepo,
		repository,
		hierarchy,
		nodeService,
		aspectsService,
		folderUuid: folder.uuid,
	};
}

describe("Aspect inheritance end-to-end", () => {
	it("supports FTM document -> invoice / receipt: write, refinements, queries, smart folders, target, onDelete", async () => {
		const { aspectsService, nodeService, repository, folderUuid } = await makeFixture();

		expect(
			(await aspectsService.createAspect(admin, {
				uuid: "document",
				title: "Documento",
				description: "Base document",
				filters: [["mimetype", "==", Nodes.META_NODE_MIMETYPE]],
				properties: [
					{ name: "date", title: "Data", type: "date", required: true },
					{
						name: "status",
						title: "Estado",
						type: "string",
						validationList: ["draft", "final", "void"],
						defaultValue: "draft",
					},
				],
			})).isRight(),
		).toBe(true);

		const invoiceAspect = await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Factura",
			description: "Fiscal invoice",
			extends: ["document"],
			refinements: {
				"document:status": { validationList: ["final", "void"] },
			},
			filters: [],
			properties: [{ name: "amount", title: "Valor", type: "number", required: true }],
		});
		expect(
			invoiceAspect.isRight(),
			invoiceAspect.isLeft() ? invoiceAspect.value.message : undefined,
		)
			.toBe(true);
		// Parent defaultValue "draft" violates refinement ["final", "void"] -> upload warning
		if (invoiceAspect.isRight()) {
			expect(
				invoiceAspect.value.warnings?.some((w) => w.includes("defaultValue")),
			).toBe(true);
		}

		expect(
			(await aspectsService.createAspect(admin, {
				uuid: "receipt",
				title: "Recibo",
				description: "Payment receipt",
				extends: ["document"],
				filters: [],
				properties: [{ name: "method", title: "Método", type: "string" }],
			})).isRight(),
		).toBe(true);

		// Create invoice with defining key document:date and own key invoice:amount; undeclared invoice:date is dropped
		const inv = await nodeService.create(admin, {
			title: "FTM 2026",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: {
				"document:date": "2026-08-12",
				"document:status": "final",
				"invoice:amount": 1500,
				"invoice:date": "1999-01-01",
			},
		});
		expect(inv.isRight(), inv.isLeft() ? inv.value.message : undefined).toBe(true);
		if (inv.isLeft()) return;
		expect(inv.value.aspects).toEqual(["invoice"]);
		expect(inv.value.properties).toEqual({
			"document:date": "2026-08-12",
			"document:status": "final",
			"invoice:amount": 1500,
		});

		// Create receipt on the same date (draft status is allowed on receipt)
		const rec = await nodeService.create(admin, {
			title: "REC 2026",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["receipt"],
			properties: {
				"document:date": "2026-08-12",
				"document:status": "draft",
				"receipt:method": "cash",
			},
		});
		expect(rec.isRight(), rec.isLeft() ? rec.value.message : undefined).toBe(true);
		if (rec.isLeft()) return;

		// Reject [invoice, document] (same branch)
		const sameBranch = await nodeService.create(admin, {
			title: "Bad Branch",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice", "document"],
			properties: {
				"document:date": "2026-08-12",
				"document:status": "final",
				"invoice:amount": 1,
			},
		});
		expect(sameBranch.isLeft()).toBe(true);
		expect((sameBranch.value as ValidationError).message).toContain(
			"Aspects 'invoice' and 'document' are in the same branch: keep only 'invoice'",
		);

		// Refinement rejects "draft" on invoice
		const badStatus = await nodeService.create(admin, {
			title: "Draft Invoice",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: {
				"document:date": "2026-08-12",
				"document:status": "draft",
				"invoice:amount": 1,
			},
		});
		expect(badStatus.isLeft()).toBe(true);

		// Ancestor filter (mimetype == metanode) rejects folder with invoice aspect
		const badMimetype = await nodeService.create(admin, {
			title: "Folder Invoice",
			parent: folderUuid,
			mimetype: Nodes.FOLDER_MIMETYPE,
			aspects: ["invoice"],
			properties: {
				"document:date": "2026-08-12",
				"document:status": "final",
				"invoice:amount": 1,
			},
		});
		expect(badMimetype.isLeft()).toBe(true);

		// Find by aspects contains document -> returns both invoice and receipt
		const byDocument = await nodeService.find(admin, [["aspects", "contains", "document"]]);
		expect(byDocument.isRight()).toBe(true);
		expect(byDocument.right.nodes.map((n) => n.uuid).sort()).toEqual(
			[inv.value.uuid, rec.value.uuid].sort(),
		);

		// Find by document:date -> returns both invoice and receipt
		const byDocDate = await nodeService.find(admin, [["document:date", "==", "2026-08-12"]]);
		expect(byDocDate.isRight()).toBe(true);
		expect(byDocDate.right.nodes.map((n) => n.uuid).sort()).toEqual(
			[inv.value.uuid, rec.value.uuid].sort(),
		);

		// Find by inherited key invoice:date -> returns ONLY invoice (array & string notation)
		const byInvDate = await nodeService.find(admin, [["invoice:date", "==", "2026-08-12"]]);
		expect(byInvDate.isRight(), byInvDate.isLeft() ? byInvDate.value.message : undefined).toBe(
			true,
		);
		expect(byInvDate.right.nodes.map((n) => n.uuid)).toEqual([inv.value.uuid]);

		const byInvDateStr = await nodeService.find(admin, "invoice:date == 2026-08-12");
		expect(byInvDateStr.isRight()).toBe(true);
		expect(byInvDateStr.right.nodes.map((n) => n.uuid)).toEqual([inv.value.uuid]);

		// findDocuments supports expansion and rejects unknown fields
		const docsResult = await nodeService.findDocuments(admin, {
			filters: [["aspects", "contains", "document"]],
		});
		expect(docsResult.isRight()).toBe(true);
		expect(docsResult.right.total).toBe(2);

		const unknownField = await nodeService.find(admin, [["invoice:dat", "==", "2026-08-12"]]);
		expect(unknownField.isLeft()).toBe(true);
		if (unknownField.isLeft()) {
			expect(unknownField.value).toBeInstanceOf(BadRequestError);
			expect(unknownField.value.message).toBe("Unknown filter field 'invoice:dat'");
		}

		// Smart folder evaluation expands subtypes and rejects unknown field with 400
		const sf = (await nodeService.create(admin, {
			title: "All Documents",
			parent: folderUuid,
			mimetype: Nodes.SMART_FOLDER_MIMETYPE,
			filters: [["aspects", "contains", "document"]],
		})).right;
		const evalRes = await nodeService.evaluate(admin, sf.uuid);
		expect(evalRes.isRight()).toBe(true);
		expect(evalRes.right.map((n) => n.uuid).sort()).toEqual(
			[inv.value.uuid, rec.value.uuid].sort(),
		);

		// Creating or updating a smart folder with an unknown field is rejected strictly with 400
		const badSfCreate = await nodeService.create(admin, {
			title: "Bad Smart Folder",
			parent: folderUuid,
			mimetype: Nodes.SMART_FOLDER_MIMETYPE,
			filters: [["invoice:dat", "==", "2026-08-12"]],
		});
		expect(badSfCreate.isLeft()).toBe(true);
		if (badSfCreate.isLeft()) {
			expect(badSfCreate.value).toBeInstanceOf(BadRequestError);
			expect(badSfCreate.value.message).toBe("Unknown filter field 'invoice:dat'");
		}

		const badSfUpdate = await nodeService.update(admin, sf.uuid, {
			filters: [["invoice:dat", "==", "2026-08-12"]],
		});
		expect(badSfUpdate.isLeft()).toBe(true);
		if (badSfUpdate.isLeft()) {
			expect(badSfUpdate.value).toBeInstanceOf(BadRequestError);
		}

		// Evaluating a pre-stored legacy smart folder with an unknown field degrades leniently (200, [])
		const legacySf = SmartFolderNode.create({
			uuid: "legacy-sf-uuid",
			title: "Legacy Smart Folder",
			parent: folderUuid,
			owner: admin.principal.email,
			filters: [["invoice:dat", "==", "2026-08-12"]],
		}).right;
		await repository.add(legacySf);
		const legacyEval = await nodeService.evaluate(admin, legacySf.uuid);
		expect(legacyEval.isRight()).toBe(true);
		if (legacyEval.isRight()) {
			expect(legacyEval.value).toEqual([]);
		}

		// target: "document" accepts invoice, ${invoice:date} in validationFilters reads document:date,
		// and onDelete: "restrict" protects the invoice
		expect(
			(await aspectsService.createAspect(admin, {
				uuid: "approval",
				title: "Aprovação",
				description: "Document approval",
				filters: [],
				properties: [
					{
						name: "doc",
						title: "Documento",
						type: "uuid",
						target: "document",
						validationFilters: [["document:date", "<=", "${approval:limit-date}"]],
					},
					{ name: "limit-date", title: "Data limite", type: "date" },
				],
			})).isRight(),
		).toBe(true);

		const approved = await nodeService.create(admin, {
			title: "Approval 1",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["approval"],
			properties: {
				"approval:doc": inv.value.uuid,
				"approval:limit-date": "2026-08-31",
			},
		});
		expect(approved.isRight(), approved.isLeft() ? approved.value.message : undefined).toBe(true);

		// Deleting invoice is blocked because approval:doc targets "document" (ancestor of invoice)
		const blockedDel = await nodeService.delete(admin, inv.value.uuid);
		expect(blockedDel.isLeft()).toBe(true);
		if (blockedDel.isLeft()) {
			expect(blockedDel.value.message).toContain("Cannot delete 'FTM 2026'");
		}

		// Deleting document aspect is blocked because invoice and receipt extend it
		const delAspect = await aspectsService.deleteAspect(admin, "document");
		expect(delAspect.isLeft()).toBe(true);
		if (delAspect.isLeft()) {
			expect(delAspect.value.message).toContain("Aspect 'document' is extended by:");
			expect(delAspect.value.message).toContain("invoice");
			expect(delAspect.value.message).toContain("receipt");
		}
	});

	it("resolves ${invoice:date} in validationFilters to document:date", async () => {
		const { aspectsService, nodeService, folderUuid } = await makeFixture();

		await aspectsService.createAspect(admin, {
			uuid: "document",
			title: "Documento",
			description: "Doc",
			filters: [],
			properties: [{ name: "date", title: "Date", type: "date", required: true }],
		});
		await aspectsService.createAspect(admin, {
			uuid: "process",
			title: "Processo",
			description: "Process",
			filters: [],
			properties: [{ name: "date", title: "Date", type: "date", required: true }],
		});
		await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["document"],
			filters: [],
			properties: [
				{
					name: "process",
					title: "Processo",
					type: "uuid",
					target: "process",
					validationFilters: [["process:date", "<=", "${invoice:date}"]],
				},
			],
		});

		const proc = (await nodeService.create(admin, {
			title: "Proc Aug 10",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["process"],
			properties: { "process:date": "2026-08-10" },
		})).right;

		const okInv = await nodeService.create(admin, {
			title: "Inv Aug 12",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "document:date": "2026-08-12", "invoice:process": proc.uuid },
		});
		expect(okInv.isRight(), okInv.isLeft() ? okInv.value.message : undefined).toBe(true);

		const badInv = await nodeService.create(admin, {
			title: "Inv Aug 01",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "document:date": "2026-08-01", "invoice:process": proc.uuid },
		});
		expect(badInv.isLeft()).toBe(true);
	});

	it("validates existing nodes when changing extends of an aspect in use", async () => {
		const { aspectsService, nodeService, folderUuid } = await makeFixture();

		await aspectsService.createAspect(admin, {
			uuid: "archived",
			title: "Arquivado",
			description: "Archived",
			filters: [],
			properties: [{ name: "box", title: "Caixa", type: "string", required: true }],
		});
		await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			filters: [],
			properties: [{ name: "amount", title: "Valor", type: "number" }],
		});

		// Node 1 has both invoice and archived -> would violate same-branch if invoice extends archived
		const bothNode = (await nodeService.create(admin, {
			title: "Both Aspects",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice", "archived"],
			properties: { "invoice:amount": 10, "archived:box": "B1" },
		})).right;

		const branchFail = await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["archived"],
			filters: [],
			properties: [{ name: "amount", title: "Valor", type: "number" }],
		});
		expect(branchFail.isLeft()).toBe(true);
		if (branchFail.isLeft()) {
			expect(branchFail.value.message).toContain(bothNode.uuid);
		}

		// Remove archived from node 1 -> now node 1 lacks archived:box (required by new ancestor)
		await nodeService.update(admin, bothNode.uuid, {
			aspects: ["invoice"],
			properties: { "invoice:amount": 10 },
		});

		const validationFail = await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["archived"],
			filters: [],
			properties: [{ name: "amount", title: "Valor", type: "number" }],
		});
		expect(validationFail.isLeft()).toBe(true);
		if (validationFail.isLeft()) {
			expect(validationFail.value.message).toContain(bothNode.uuid);
			expect(validationFail.value.message).toContain("Caixa is required");
		}

		// When archived has no required properties, changing extends succeeds
		await aspectsService.createAspect(admin, {
			uuid: "archived",
			title: "Arquivado",
			description: "Archived",
			filters: [],
			properties: [{ name: "box", title: "Caixa", type: "string" }],
		});

		const ok = await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["archived"],
			filters: [],
			properties: [{ name: "amount", title: "Valor", type: "number" }],
		});
		expect(ok.isRight(), ok.isLeft() ? ok.value.message : undefined).toBe(true);
	});

	it("warns on shadowed inherited property names and unknown filter keys in aspect upload", async () => {
		const { aspectsService } = await makeFixture();

		await aspectsService.createAspect(admin, {
			uuid: "document",
			title: "Documento",
			description: "Doc",
			filters: [],
			properties: [{ name: "date", title: "Data", type: "date" }],
		});

		const uploaded = await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["document"],
			filters: [["document:nonexistent", "==", "x"]],
			properties: [{ name: "date", title: "Data própria", type: "date" }],
		});

		expect(uploaded.isRight(), uploaded.isLeft() ? uploaded.value.message : undefined).toBe(true);
		if (uploaded.isRight()) {
			expect(
				uploaded.value.warnings?.some((w) =>
					w.includes("invoice:date") && w.includes("document:date")
				),
			).toBe(true);
			expect(
				uploaded.value.warnings?.some((w) =>
					w.includes("unknown field 'document:nonexistent'")
				),
			).toBe(true);
		}
	});

	it("warns when updating a parent aspect breaks a descendant refinement", async () => {
		const { aspectsService } = await makeFixture();

		await aspectsService.createAspect(admin, {
			uuid: "document",
			title: "Documento",
			description: "Doc",
			filters: [],
			properties: [
				{
					name: "status",
					title: "Estado",
					type: "string",
					validationList: ["draft", "final"],
				},
			],
		});
		await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["document"],
			refinements: { "document:status": { validationList: ["final"] } },
			filters: [],
			properties: [],
		});

		const updated = await aspectsService.createAspect(admin, {
			uuid: "document",
			title: "Documento",
			description: "Doc",
			filters: [],
			properties: [],
		});
		expect(updated.isRight(), updated.isLeft() ? updated.value.message : undefined).toBe(true);
		if (updated.isRight()) {
			expect(
				updated.value.warnings?.some((w) =>
					w.includes("invoice") && w.includes("document:status")
				),
			).toBe(true);
		}
	});

	it("does not block extends change for nodes that already fail under the current hierarchy", async () => {
		const { aspectsService, nodeService, repository, folderUuid } = await makeFixture();

		await aspectsService.createAspect(admin, {
			uuid: "base-doc",
			title: "Base",
			description: "Base",
			filters: [],
			properties: [{ name: "note", title: "Note", type: "string" }],
		});
		await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			filters: [],
			properties: [{ name: "amount", title: "Amount", type: "number", required: true }],
		});

		// Create a valid invoice, then corrupt it directly in repository so it already fails current hierarchy
		const inv = (await nodeService.create(admin, {
			title: "Legacy Invalid",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "invoice:amount": 100 },
		})).right;
		const stored = (await repository.getById(inv.uuid)).right;
		stored.update({ properties: {} });
		await repository.update(stored);

		// Adding extends: ["base-doc"] with no new required properties should succeed
		const ok = await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Factura",
			description: "Invoice",
			extends: ["base-doc"],
			filters: [],
			properties: [{ name: "amount", title: "Amount", type: "number", required: true }],
		});
		expect(ok.isRight(), ok.isLeft() ? ok.value.message : undefined).toBe(true);
	});

	it("caps extends dry-run conflict reporting at 10 nodes and stops paging early", async () => {
		const { configRepo, repository, hierarchy, nodeService, folderUuid } = await makeFixture();

		let pageCalls = 0;
		const aspectsService = new AspectsService(configRepo, {
			hierarchy,
			findNodesPage: async (filters: NodeFilters, pageSize: number, pageToken: number) => {
				pageCalls += 1;
				// Simulate small pages of 5 to verify early exit once > 10 conflicts are found
				const page = await repository.filter(filters, Math.min(pageSize, 5), pageToken);
				return right(page.nodes as NodeLike[]);
			},
			getNode: (uuid: string) =>
				uuid === Nodes.ROOT_FOLDER_UUID
					? Promise.resolve(right(createRootFolder()))
					: repository.getById(uuid),
		});

		await aspectsService.createAspect(admin, {
			uuid: "archived",
			title: "Archived",
			description: "Archived",
			filters: [],
			properties: [{ name: "box", title: "Box", type: "string", required: true }],
		});
		await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Invoice",
			description: "Invoice",
			filters: [],
			properties: [{ name: "amount", title: "Amount", type: "number" }],
		});

		const uuids: string[] = [];
		for (let i = 1; i <= 11; i++) {
			const created = (await nodeService.create(admin, {
				title: `Inv ${i}`,
				parent: folderUuid,
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["invoice", "archived"],
				properties: { "invoice:amount": i, "archived:box": `B${i}` },
			})).right;
			uuids.push(created.uuid);
		}

		// 11 same-branch conflicts -> reports at most 10 UUIDs + "(and more)"
		pageCalls = 0;
		const branchFail = await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Invoice",
			description: "Invoice",
			extends: ["archived"],
			filters: [],
			properties: [{ name: "amount", title: "Amount", type: "number" }],
		});
		expect(branchFail.isLeft()).toBe(true);
		if (branchFail.isLeft()) {
			expect(branchFail.value.message).toContain("(and more)");
			const mentioned = uuids.filter((u) => branchFail.value.message.includes(u));
			expect(mentioned.length).toBe(10);
		}
		expect(pageCalls).toBe(3);

		// Remove archived from all 11 nodes so they trigger 11 dry-run regression failures instead
		for (const u of uuids) {
			await nodeService.update(admin, u, {
				aspects: ["invoice"],
				properties: { "invoice:amount": 1 },
			});
		}

		pageCalls = 0;
		const dryRunFail = await aspectsService.createAspect(admin, {
			uuid: "invoice",
			title: "Invoice",
			description: "Invoice",
			extends: ["archived"],
			filters: [],
			properties: [{ name: "amount", title: "Amount", type: "number" }],
		});
		expect(dryRunFail.isLeft()).toBe(true);
		if (dryRunFail.isLeft()) {
			expect(dryRunFail.value.message).toContain("(and more)");
			const mentioned = uuids.filter((u) => dryRunFail.value.message.includes(u));
			expect(mentioned.length).toBe(10);
		}
		expect(pageCalls).toBe(3);
	});
});
