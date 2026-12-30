import { describe, it } from "bdd";
import { expect } from "expect";
import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { AspectHierarchy } from "application/aspects/aspect_hierarchy.ts";
import { AspectsService } from "application/aspects/aspects_service.ts";
import type { AuthenticationContext } from "application/security/authentication_context.ts";
import type { AspectData } from "domain/configuration/aspect_data.ts";
import type {
	CollectionMap,
	ConfigurationRepository,
} from "domain/configuration/configuration_repository.ts";
import { Groups } from "domain/users_groups/groups.ts";
import { AntboxError, UnknownError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";

const admin: AuthenticationContext = {
	tenant: "test",
	mode: "Direct",
	principal: { email: "admin@test.com", groups: [Groups.ADMINS_GROUP_UUID] },
};

function makeAspect(uuid: string, extra: Partial<AspectData> = {}): AspectData {
	return {
		uuid,
		title: uuid,
		description: `Desc ${uuid}`,
		filters: [],
		properties: [],
		createdTime: "2026-01-01T00:00:00.000Z",
		modifiedTime: "2026-01-01T00:00:00.000Z",
		...extra,
	};
}

describe("AspectHierarchy", () => {
	it("caches the snapshot across get() calls and invalidates on save and delete", async () => {
		const repo = new InMemoryConfigurationRepository();
		let listCalls = 0;
		const origList = repo.list.bind(repo);
		repo.list = (<K extends keyof CollectionMap>(collection: K) => {
			if (collection === "aspects") listCalls += 1;
			return origList(collection);
		}) as ConfigurationRepository["list"];

		const hierarchy = new AspectHierarchy(repo);
		const aspectsService = new AspectsService(repo, { hierarchy });

		const first = await hierarchy.get();
		const second = await hierarchy.get();
		expect(first.isRight()).toBe(true);
		expect(second.isRight()).toBe(true);
		expect(listCalls).toBe(1);
		if (first.isRight() && second.isRight()) {
			expect(first.value).toBe(second.value);
		}

		// Saving an aspect invalidates the cache
		const created = await aspectsService.createAspect(admin, {
			uuid: "document",
			title: "Document",
			description: "Base document",
			filters: [],
			properties: [{ name: "date", title: "Date", type: "date" }],
		});
		expect(created.isRight()).toBe(true);

		listCalls = 0;
		const afterSave = await hierarchy.get();
		const afterSaveCached = await hierarchy.get();
		expect(afterSave.isRight()).toBe(true);
		expect(afterSaveCached.isRight()).toBe(true);
		expect(listCalls).toBe(1);
		if (afterSave.isRight() && afterSaveCached.isRight()) {
			expect(afterSave.value).toBe(afterSaveCached.value);
			expect(afterSave.value.get("document")).toBeDefined();
		}

		// Deleting an aspect invalidates the cache
		const deleted = await aspectsService.deleteAspect(admin, "document");
		expect(deleted.isRight()).toBe(true);

		listCalls = 0;
		const afterDelete = await hierarchy.get();
		expect(afterDelete.isRight()).toBe(true);
		expect(listCalls).toBe(1);
		if (afterDelete.isRight()) {
			expect(afterDelete.value.get("document")).toBeUndefined();
		}
	});

	it("does not cache a stale snapshot when invalidate() is called during an in-flight load", async () => {
		const repo = new InMemoryConfigurationRepository();
		let resolveFirst!: (val: Either<AntboxError, AspectData[]>) => void;
		let callCount = 0;

		const origList = repo.list.bind(repo);
		repo.list = (<K extends keyof CollectionMap>(collection: K) => {
			if (collection !== "aspects") {
				return origList(collection);
			}
			callCount += 1;
			if (callCount === 1) {
				return new Promise<Either<AntboxError, AspectData[]>>((resolve) => {
					resolveFirst = resolve;
				}) as ReturnType<ConfigurationRepository["list"]>;
			}
			return Promise.resolve(right([makeAspect("fresh-aspect")])) as ReturnType<
				ConfigurationRepository["list"]
			>;
		}) as ConfigurationRepository["list"];

		const hierarchy = new AspectHierarchy(repo);

		// Start first load (in-flight)
		const firstPromise = hierarchy.get();

		// Invalidate while first load is still pending (e.g. concurrent aspect save)
		hierarchy.invalidate();

		// Resolve first load with stale data
		resolveFirst(right([makeAspect("stale-aspect")]));
		const firstResult = await firstPromise;
		expect(firstResult.isRight()).toBe(true);

		// Next get() must NOT return the stale snapshot — it must reload fresh data
		const secondResult = await hierarchy.get();
		expect(secondResult.isRight()).toBe(true);
		expect(callCount).toBe(2);
		if (secondResult.isRight()) {
			expect(secondResult.value.get("stale-aspect")).toBeUndefined();
			expect(secondResult.value.get("fresh-aspect")).toBeDefined();
		}
	});

	it("propagates list errors and does not cache an empty snapshot on failure", async () => {
		const repo = new InMemoryConfigurationRepository();
		let shouldFail = true;
		let listCalls = 0;

		const origList = repo.list.bind(repo);
		repo.list = (<K extends keyof CollectionMap>(collection: K) => {
			if (collection !== "aspects") {
				return origList(collection);
			}
			listCalls += 1;
			if (shouldFail) {
				return Promise.resolve(left(new UnknownError("db unavailable"))) as ReturnType<
					ConfigurationRepository["list"]
				>;
			}
			return Promise.resolve(right([makeAspect("recovered-aspect")])) as ReturnType<
				ConfigurationRepository["list"]
			>;
		}) as ConfigurationRepository["list"];

		const hierarchy = new AspectHierarchy(repo);

		const failed = await hierarchy.get();
		expect(failed.isLeft()).toBe(true);
		if (failed.isLeft()) {
			expect(failed.value.message).toContain("db unavailable");
		}
		expect(listCalls).toBe(1);

		// Subsequent call after repo recovers must retry and return the real aspects
		shouldFail = false;
		const recovered = await hierarchy.get();
		expect(recovered.isRight()).toBe(true);
		expect(listCalls).toBe(2);
		if (recovered.isRight()) {
			expect(recovered.value.get("recovered-aspect")).toBeDefined();
		}
	});
});
