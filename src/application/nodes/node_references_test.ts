import { describe, it } from "bdd";
import { expect } from "expect";
import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { InMemoryEventBus } from "adapters/inmem/inmem_event_bus.ts";
import { InMemoryNodeRepository } from "adapters/inmem/inmem_node_repository.ts";
import { InMemoryStorageProvider } from "adapters/inmem/inmem_storage_provider.ts";
import { AspectsService, type CreateAspectData } from "application/aspects/aspects_service.ts";
import type { AuthenticationContext } from "application/security/authentication_context.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { NodeUpdatedEvent } from "domain/nodes/node_updated_event.ts";
import { Groups } from "domain/users_groups/groups.ts";
import { Users } from "domain/users_groups/users.ts";
import { BadRequestError, UnknownError } from "shared/antbox_error.ts";
import { left } from "shared/either.ts";
import { NodeService } from "./node_service.ts";

const adminCtx: AuthenticationContext = {
	tenant: "test",
	mode: "Direct",
	principal: { email: "admin@test.com", groups: [Groups.ADMINS_GROUP_UUID] },
};

async function setup(aspects: CreateAspectData[]) {
	const configRepo = new InMemoryConfigurationRepository();
	const repository = new InMemoryNodeRepository();
	const bus = new InMemoryEventBus();
	const aspectsService = new AspectsService(configRepo);
	const nodeService = new NodeService({
		configRepo,
		repository,
		storage: new InMemoryStorageProvider(),
		bus,
	});

	for (const aspect of aspects) {
		const res = await aspectsService.createAspect(adminCtx, aspect);
		if (res.isLeft()) throw res.value;
	}

	const rootChild = (await nodeService.create(adminCtx, {
		title: "Workspace",
		parent: Nodes.ROOT_FOLDER_UUID,
		mimetype: Nodes.FOLDER_MIMETYPE,
	})).right;

	return { configRepo, repository, bus, nodeService, folderUuid: rootChild.uuid };
}

describe("NodeService.delete referential integrity (onDelete)", () => {
	it("rejects delete by default (implicit restrict) and formats the referencing nodes", async () => {
		const { nodeService, folderUuid } = await setup([
			{ uuid: "process", title: "Processo", description: "Proc", filters: [], properties: [] },
			{
				uuid: "invoice",
				title: "Factura",
				description: "Fact",
				filters: [],
				properties: [
					{ name: "process", title: "Processo", type: "uuid", target: "process" },
				],
			},
		]);

		const proc = (await nodeService.create(adminCtx, {
			title: "Proc 2026",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["process"],
		})).right;

		for (let i = 1; i <= 5; i++) {
			const inv = await nodeService.create(adminCtx, {
				title: `FT 2026/${i}`,
				parent: folderUuid,
				mimetype: Nodes.META_NODE_MIMETYPE,
				aspects: ["invoice"],
				properties: { "invoice:process": proc.uuid },
			});
			if (inv.isLeft()) throw inv.value;
		}

		const del = await nodeService.delete(adminCtx, proc.uuid);
		expect(del.isLeft()).toBe(true);
		expect(del.value).toBeInstanceOf(BadRequestError);
		expect((del.value as BadRequestError).message).toContain(
			"Cannot delete 'Proc 2026': referenced by invoice:process in ",
		);
		expect((del.value as BadRequestError).message).toContain("(and 2 more)");

		// Node still exists
		expect((await nodeService.get(adminCtx, proc.uuid)).isRight()).toBe(true);
	});

	it("rejects delete on explicit onDelete: restrict", async () => {
		const { nodeService, folderUuid } = await setup([
			{
				uuid: "invoice",
				title: "Factura",
				description: "Fact",
				filters: [],
				properties: [
					{ name: "ref", title: "Ref", type: "uuid", onDelete: "restrict" },
				],
			},
		]);

		const target = (await nodeService.create(adminCtx, {
			title: "Target",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		const inv = (await nodeService.create(adminCtx, {
			title: "FT 1",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "invoice:ref": target.uuid },
		})).right;

		const del = await nodeService.delete(adminCtx, target.uuid);
		expect(del.isLeft()).toBe(true);
		expect((del.value as BadRequestError).message).toBe(
			"Cannot delete 'Target': referenced by invoice:ref in 'FT 1'",
		);
		expect((await nodeService.get(adminCtx, inv.uuid)).isRight()).toBe(true);
	});

	it("unsets a single uuid reference and publishes NodeUpdatedEvent as root", async () => {
		const { nodeService, bus, folderUuid } = await setup([
			{ uuid: "process", title: "Processo", description: "Proc", filters: [], properties: [] },
			{
				uuid: "invoice",
				title: "Factura",
				description: "Fact",
				filters: [],
				properties: [
					{
						name: "process",
						title: "Processo",
						type: "uuid",
						target: "process",
						onDelete: "unset",
					},
				],
			},
		]);

		const events: NodeUpdatedEvent[] = [];
		bus.subscribe(NodeUpdatedEvent.EVENT_ID, {
			handle: (evt) => {
				events.push(evt as NodeUpdatedEvent);
			},
		});

		const proc = (await nodeService.create(adminCtx, {
			title: "Proc 1",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["process"],
		})).right;

		const inv = (await nodeService.create(adminCtx, {
			title: "FT 1",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "invoice:process": proc.uuid },
		})).right;

		const del = await nodeService.delete(adminCtx, proc.uuid);
		expect(del.isRight(), del.isLeft() ? del.value.message : undefined).toBe(true);

		const updatedInv = (await nodeService.get(adminCtx, inv.uuid)).right;
		expect(updatedInv.properties).toEqual({});

		expect(events.length).toBe(1);
		expect(events[0].userEmail).toBe(Users.ROOT_USER_EMAIL);
		expect(events[0].payload.uuid).toBe(inv.uuid);
		expect(events[0].payload.oldValues.properties).toEqual({ "invoice:process": proc.uuid });
		expect(events[0].payload.newValues.properties).toEqual({});
	});

	it("removes only the deleted uuid from a uuid[] property with onDelete: unset", async () => {
		const { nodeService, folderUuid } = await setup([
			{
				uuid: "bundle",
				title: "Bundle",
				description: "Bundle",
				filters: [],
				properties: [
					{
						name: "items",
						title: "Items",
						type: "array",
						arrayType: "uuid",
						onDelete: "unset",
					},
				],
			},
		]);

		const a = (await nodeService.create(adminCtx, {
			title: "Item A",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		const b = (await nodeService.create(adminCtx, {
			title: "Item B",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		const bundle = (await nodeService.create(adminCtx, {
			title: "Bundle 1",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["bundle"],
			properties: { "bundle:items": [a.uuid, b.uuid] },
		})).right;

		expect((await nodeService.delete(adminCtx, a.uuid)).isRight()).toBe(true);
		expect((await nodeService.get(adminCtx, bundle.uuid)).right.properties).toEqual({
			"bundle:items": [b.uuid],
		});

		// Deleting the last item removes the property completely (no [] stored)
		expect((await nodeService.delete(adminCtx, b.uuid)).isRight()).toBe(true);
		expect((await nodeService.get(adminCtx, bundle.uuid)).right.properties).toEqual({});
	});

	it("rejects unset when the referencing property is required", async () => {
		const { nodeService, folderUuid } = await setup([
			{
				uuid: "invoice",
				title: "Factura",
				description: "Fact",
				filters: [],
				properties: [
					{
						name: "process",
						title: "Processo",
						type: "uuid",
						required: true,
						onDelete: "unset",
					},
				],
			},
		]);

		const proc = (await nodeService.create(adminCtx, {
			title: "Proc Req",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		await nodeService.create(adminCtx, {
			title: "FT Req",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "invoice:process": proc.uuid },
		});

		const del = await nodeService.delete(adminCtx, proc.uuid);
		expect(del.isLeft()).toBe(true);
		expect((del.value as BadRequestError).message).toContain("property is required");
		expect((await nodeService.get(adminCtx, proc.uuid)).isRight()).toBe(true);
	});

	it("rejects unset when removing the uuid leaves an array below minItems", async () => {
		const { nodeService, folderUuid } = await setup([
			{
				uuid: "bundle",
				title: "Bundle",
				description: "Bundle",
				filters: [],
				properties: [
					{
						name: "items",
						title: "Items",
						type: "array",
						arrayType: "uuid",
						minItems: 2,
						onDelete: "unset",
					},
				],
			},
		]);

		const a = (await nodeService.create(adminCtx, {
			title: "Item A",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		const b = (await nodeService.create(adminCtx, {
			title: "Item B",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		await nodeService.create(adminCtx, {
			title: "Bundle Min",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["bundle"],
			properties: { "bundle:items": [a.uuid, b.uuid] },
		});

		const del = await nodeService.delete(adminCtx, a.uuid);
		expect(del.isLeft()).toBe(true);
		expect((del.value as BadRequestError).message).toContain("fewer than 2 items");
		expect((await nodeService.get(adminCtx, a.uuid)).isRight()).toBe(true);
	});

	it("deletes a folder with internal restrict references, but rejects if an external node references a child", async () => {
		const { nodeService, folderUuid } = await setup([
			{
				uuid: "link",
				title: "Link",
				description: "Link",
				filters: [],
				properties: [{ name: "ref", title: "Ref", type: "uuid", onDelete: "restrict" }],
			},
		]);

		const sub = (await nodeService.create(adminCtx, {
			title: "Subfolder",
			parent: folderUuid,
			mimetype: Nodes.FOLDER_MIMETYPE,
		})).right;

		const childA = (await nodeService.create(adminCtx, {
			title: "Child A",
			parent: sub.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		await nodeService.create(adminCtx, {
			title: "Child B",
			parent: sub.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["link"],
			properties: { "link:ref": childA.uuid },
		});

		// External node referencing childA blocks deleting the whole folder before anything is deleted
		const external = (await nodeService.create(adminCtx, {
			title: "External",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["link"],
			properties: { "link:ref": childA.uuid },
		})).right;

		const blocked = await nodeService.delete(adminCtx, sub.uuid);
		expect(blocked.isLeft()).toBe(true);
		expect((await nodeService.get(adminCtx, sub.uuid)).isRight()).toBe(true);
		expect((await nodeService.get(adminCtx, childA.uuid)).isRight()).toBe(true);

		// Once external node is gone, folder with internal Child B -> Child A reference deletes cleanly
		expect((await nodeService.delete(adminCtx, external.uuid)).isRight()).toBe(true);
		const deleted = await nodeService.delete(adminCtx, sub.uuid);
		expect(deleted.isRight(), deleted.isLeft() ? deleted.value.message : undefined).toBe(true);
		expect((await nodeService.get(adminCtx, sub.uuid)).isLeft()).toBe(true);
	});

	it("cleans unset references on locked nodes as system without checking lock or permissions", async () => {
		const { nodeService, bus, folderUuid } = await setup([
			{
				uuid: "invoice",
				title: "Factura",
				description: "Fact",
				filters: [],
				properties: [{ name: "ref", title: "Ref", type: "uuid", onDelete: "unset" }],
			},
		]);

		const target = (await nodeService.create(adminCtx, {
			title: "Target",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		const lockedInv = (await nodeService.create(adminCtx, {
			title: "Locked FT",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "invoice:ref": target.uuid },
		})).right;

		expect((await nodeService.lock(adminCtx, lockedInv.uuid)).isRight()).toBe(true);

		const events: NodeUpdatedEvent[] = [];
		bus.subscribe(NodeUpdatedEvent.EVENT_ID, {
			handle: (evt) => {
				events.push(evt as NodeUpdatedEvent);
			},
		});

		const del = await nodeService.delete(adminCtx, target.uuid);
		expect(del.isRight(), del.isLeft() ? del.value.message : undefined).toBe(true);

		const fetched = (await nodeService.get(adminCtx, lockedInv.uuid)).right;
		expect(fetched.locked).toBe(true);
		expect(fetched.properties).toEqual({});
		expect(events.length).toBe(1);
		expect(events[0].userEmail).toBe(Users.ROOT_USER_EMAIL);
	});

	it("deletes unreferenced nodes normally", async () => {
		const { nodeService, folderUuid } = await setup([
			{
				uuid: "invoice",
				title: "Factura",
				description: "Fact",
				filters: [],
				properties: [
					{ name: "process", title: "Processo", type: "uuid", target: "process" },
				],
			},
		]);

		const node = (await nodeService.create(adminCtx, {
			title: "Standalone",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		const del = await nodeService.delete(adminCtx, node.uuid);
		expect(del.isRight()).toBe(true);
		expect((await nodeService.get(adminCtx, node.uuid)).isLeft()).toBe(true);
	});

	it("validates lock/workflow/permissions across the entire subtree before deleting any child or applying unset", async () => {
		const { nodeService, folderUuid } = await setup([
			{
				uuid: "link",
				title: "Link",
				description: "Link",
				filters: [],
				properties: [{ name: "ref", title: "Ref", type: "uuid", onDelete: "unset" }],
			},
		]);

		const sub = (await nodeService.create(adminCtx, {
			title: "Parent Subfolder",
			parent: folderUuid,
			mimetype: Nodes.FOLDER_MIMETYPE,
			permissions: {
				group: ["Read", "Write", "Export"],
				authenticated: ["Read", "Write"],
				anonymous: [],
				advanced: {},
			},
		})).right;
		const unlockedChild = (await nodeService.create(adminCtx, {
			title: "Unlocked Child",
			parent: sub.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		const lockedChild = (await nodeService.create(adminCtx, {
			title: "Locked Child",
			parent: sub.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		// Lock as admin; non-admin user has Write on folder and sub, but cannot delete lockedChild
		expect((await nodeService.lock(adminCtx, lockedChild.uuid)).isRight()).toBe(true);
		expect(
			(await nodeService.update(adminCtx, folderUuid, {
				permissions: {
					group: ["Read", "Write", "Export"],
					authenticated: ["Read", "Write"],
					anonymous: [],
					advanced: {},
				},
			})).isRight(),
		).toBe(true);

		const regularUser: AuthenticationContext = {
			tenant: "test",
			mode: "Direct",
			principal: { email: "regular@test.com", groups: ["users"] },
		};

		const externalRef = (await nodeService.create(adminCtx, {
			title: "External Ref",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["link"],
			properties: { "link:ref": unlockedChild.uuid },
		})).right;

		const del = await nodeService.delete(regularUser, sub.uuid);
		expect(del.isLeft()).toBe(true);

		// Nothing was deleted and external unset reference was untouched
		expect((await nodeService.get(adminCtx, sub.uuid)).isRight()).toBe(true);
		expect((await nodeService.get(adminCtx, unlockedChild.uuid)).isRight()).toBe(true);
		expect((await nodeService.get(adminCtx, lockedChild.uuid)).isRight()).toBe(true);
		expect((await nodeService.get(adminCtx, externalRef.uuid)).right.properties).toEqual({
			"link:ref": unlockedChild.uuid,
		});
	});

	it("still blocks delete when the referenced node later lost the target aspect", async () => {
		const { nodeService, folderUuid } = await setup([
			{ uuid: "process", title: "Processo", description: "Proc", filters: [], properties: [] },
			{
				uuid: "invoice",
				title: "Factura",
				description: "Fact",
				filters: [],
				properties: [
					{ name: "process", title: "Processo", type: "uuid", target: "process" },
				],
			},
		]);

		const proc = (await nodeService.create(adminCtx, {
			title: "Proc Lost Aspect",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["process"],
		})).right;

		await nodeService.create(adminCtx, {
			title: "FT Referencing Proc",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "invoice:process": proc.uuid },
		});

		// Remove the target aspect from proc after invoice already references it
		expect((await nodeService.update(adminCtx, proc.uuid, { aspects: [] })).isRight()).toBe(true);

		const del = await nodeService.delete(adminCtx, proc.uuid);
		expect(del.isLeft()).toBe(true);
		expect((del.value as BadRequestError).message).toContain(
			"Cannot delete 'Proc Lost Aspect': referenced by invoice:process",
		);
	});

	it("detects and cleans references stored as --fid--<fid> on restrict and unset", async () => {
		const { nodeService, folderUuid } = await setup([
			{
				uuid: "restrict-link",
				title: "Restrict Link",
				description: "Restrict",
				filters: [],
				properties: [{ name: "ref", title: "Ref", type: "uuid", onDelete: "restrict" }],
			},
			{
				uuid: "unset-link",
				title: "Unset Link",
				description: "Unset",
				filters: [],
				properties: [
					{ name: "ref", title: "Ref", type: "uuid", onDelete: "unset" },
					{ name: "refs", title: "Refs", type: "array", arrayType: "uuid", onDelete: "unset" },
				],
			},
		]);

		const target = (await nodeService.create(adminCtx, {
			title: "Target Fid Node",
			fid: "target-fid-node",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		const other = (await nodeService.create(adminCtx, {
			title: "Other Node",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		const fidRef = Nodes.fidToUuid(target.fid);

		const restricter = (await nodeService.create(adminCtx, {
			title: "FID Restricter",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["restrict-link"],
			properties: { "restrict-link:ref": fidRef },
		})).right;

		const blocked = await nodeService.delete(adminCtx, target.uuid);
		expect(blocked.isLeft()).toBe(true);
		expect((blocked.value as BadRequestError).message).toContain("FID Restricter");

		expect((await nodeService.delete(adminCtx, restricter.uuid)).isRight()).toBe(true);

		const unsetter = (await nodeService.create(adminCtx, {
			title: "FID Unsetter",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["unset-link"],
			properties: {
				"unset-link:ref": fidRef,
				"unset-link:refs": [fidRef, other.uuid],
			},
		})).right;

		const deleted = await nodeService.delete(adminCtx, target.uuid);
		expect(deleted.isRight(), deleted.isLeft() ? deleted.value.message : undefined).toBe(true);
		expect((await nodeService.get(adminCtx, unsetter.uuid)).right.properties).toEqual({
			"unset-link:refs": [other.uuid],
		});
	});

	it("allows deleting a node that references itself", async () => {
		const { nodeService, folderUuid } = await setup([
			{
				uuid: "self-link",
				title: "Self Link",
				description: "Self",
				filters: [],
				properties: [{ name: "ref", title: "Ref", type: "uuid", onDelete: "restrict" }],
			},
		]);

		const node = (await nodeService.create(adminCtx, {
			title: "Self Referencing",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		expect(
			(await nodeService.update(adminCtx, node.uuid, {
				aspects: ["self-link"],
				properties: { "self-link:ref": node.uuid },
			})).isRight(),
		).toBe(true);

		const del = await nodeService.delete(adminCtx, node.uuid);
		expect(del.isRight(), del.isLeft() ? del.value.message : undefined).toBe(true);
		expect((await nodeService.get(adminCtx, node.uuid)).isLeft()).toBe(true);
	});

	it("hides unreadable referencing node titles in blocking errors", async () => {
		const { nodeService, folderUuid } = await setup([
			{
				uuid: "invoice",
				title: "Factura",
				description: "Fact",
				filters: [],
				properties: [{ name: "ref", title: "Ref", type: "uuid", onDelete: "restrict" }],
			},
		]);

		const publicFolder = (await nodeService.create(adminCtx, {
			title: "Public Folder",
			parent: folderUuid,
			mimetype: Nodes.FOLDER_MIMETYPE,
			permissions: {
				group: ["Read", "Write", "Export"],
				authenticated: ["Read", "Write"],
				anonymous: [],
				advanced: {},
			},
		})).right;

		const secretFolder = (await nodeService.create(adminCtx, {
			title: "Secret Folder",
			parent: folderUuid,
			mimetype: Nodes.FOLDER_MIMETYPE,
			permissions: {
				group: [],
				authenticated: [],
				anonymous: [],
				advanced: {},
			},
		})).right;

		const target = (await nodeService.create(adminCtx, {
			title: "Shared Target",
			parent: publicFolder.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		await nodeService.create(adminCtx, {
			title: "Top Secret Invoice",
			parent: secretFolder.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "invoice:ref": target.uuid },
		});

		const regularCtx: AuthenticationContext = {
			tenant: "test",
			mode: "Direct",
			principal: { email: "user@test.com", groups: ["users"] },
		};

		const del = await nodeService.delete(regularCtx, target.uuid);
		expect(del.isLeft()).toBe(true);
		const msg = (del.value as BadRequestError).message;
		expect(msg).not.toContain("Top Secret Invoice");
		expect(msg).toContain("Cannot delete 'Shared Target': referenced by invoice:ref in 1 node");
	});

	it("applies unset plans for already-deleted nodes when subtree delete fails mid-way", async () => {
		const { nodeService, repository, folderUuid } = await setup([
			{
				uuid: "link",
				title: "Link",
				description: "Links to deleted nodes",
				filters: [],
				properties: [
					{ name: "first", title: "First", type: "uuid", onDelete: "unset" },
					{ name: "second", title: "Second", type: "uuid", onDelete: "unset" },
				],
			},
		]);

		const parentFolder = (await nodeService.create(adminCtx, {
			title: "Batch Folder",
			parent: folderUuid,
			mimetype: Nodes.FOLDER_MIMETYPE,
		})).right;
		const childA = (await nodeService.create(adminCtx, {
			title: "Child A",
			parent: parentFolder.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;
		const childB = (await nodeService.create(adminCtx, {
			title: "Child B",
			parent: parentFolder.uuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		const holder = (await nodeService.create(adminCtx, {
			title: "Holder",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["link"],
			properties: { "link:first": childA.uuid, "link:second": childB.uuid },
		})).right;

		// Fail repository.delete on childB after childA has already been deleted
		const origDelete = repository.delete.bind(repository);
		repository.delete = (uuid: string) => {
			if (uuid === childB.uuid) {
				return Promise.resolve(left(new UnknownError("simulated disk error")));
			}
			return origDelete(uuid);
		};

		const del = await nodeService.delete(adminCtx, parentFolder.uuid);
		expect(del.isLeft()).toBe(true);

		// Reference to deleted childA must be unset, while reference to surviving childB stays intact
		const refreshed = (await nodeService.get(adminCtx, holder.uuid)).right;
		expect(refreshed.properties?.["link:first"]).toBeUndefined();
		expect(refreshed.properties?.["link:second"]).toBe(childB.uuid);
	});

	it("fails closed when repository.filter returns fewer referencing nodes than countMatching", async () => {
		const { nodeService, repository, folderUuid } = await setup([
			{
				uuid: "invoice",
				title: "Factura",
				description: "Fact",
				filters: [],
				properties: [{ name: "ref", title: "Ref", type: "uuid", onDelete: "restrict" }],
			},
		]);

		const target = (await nodeService.create(adminCtx, {
			title: "Target Node",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
		})).right;

		await nodeService.create(adminCtx, {
			title: "Ref Node",
			parent: folderUuid,
			mimetype: Nodes.META_NODE_MIMETYPE,
			aspects: ["invoice"],
			properties: { "invoice:ref": target.uuid },
		});

		// Simulate sqlite/postgres adapter swallowing an error in filter() and returning empty page
		const origFilter = repository.filter.bind(repository);
		repository.filter = async (filters, pageSize, pageToken) => {
			const serialized = JSON.stringify(filters);
			if (serialized.includes("invoice:ref")) {
				return { nodes: [], pageSize: pageSize ?? 20, pageToken: pageToken ?? 1 };
			}
			return origFilter(filters, pageSize, pageToken);
		};

		const del = await nodeService.delete(adminCtx, target.uuid);
		expect(del.isLeft()).toBe(true);
		if (del.isLeft()) {
			expect(del.value.message).toContain("Failed to load all referencing nodes");
		}
		// Target node must still exist
		expect((await nodeService.get(adminCtx, target.uuid)).isRight()).toBe(true);
	});
});
