import { AspectHierarchySnapshot } from "domain/aspects/aspect_hierarchy.ts";
import { BUILTIN_ASPECTS } from "domain/configuration/builtin_aspects.ts";
import type { ConfigurationRepository } from "domain/configuration/configuration_repository.ts";
import type { AntboxError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";

export interface AspectHierarchyOptions {
	/**
	 * Whether to cache the loaded snapshot until `invalidate()` is called.
	 * Defaults to `true` for shared tenant instances; unshared fallback instances can disable
	 * caching so direct repository writes in tests remain immediately visible.
	 */
	readonly cache?: boolean;
}

/**
 * Tenant-scoped, per-process aspect hierarchy loader and cache.
 * Uses a generation counter so invalidating while a load is in flight never caches stale data,
 * and never caches failed repository reads.
 */
export class AspectHierarchy {
	readonly #cacheEnabled: boolean;
	#generation = 0;
	#snapshot?: AspectHierarchySnapshot;
	#loading?: Promise<Either<AntboxError, AspectHierarchySnapshot>>;

	constructor(
		private readonly configRepo: ConfigurationRepository,
		options: AspectHierarchyOptions = {},
	) {
		this.#cacheEnabled = options.cache ?? true;
	}

	async get(): Promise<Either<AntboxError, AspectHierarchySnapshot>> {
		if (!this.configRepo) {
			return right(new AspectHierarchySnapshot([...BUILTIN_ASPECTS]));
		}

		if (!this.#cacheEnabled) {
			return this.#load(this.#generation);
		}

		if (this.#snapshot) {
			return right(this.#snapshot);
		}

		if (!this.#loading) {
			const gen = this.#generation;
			const promise = this.#load(gen).finally(() => {
				if (this.#loading === promise) {
					this.#loading = undefined;
				}
			});
			this.#loading = promise;
		}

		return this.#loading;
	}

	invalidate(): void {
		this.#generation += 1;
		this.#snapshot = undefined;
		this.#loading = undefined;
	}

	async #load(generation: number): Promise<Either<AntboxError, AspectHierarchySnapshot>> {
		const listOrErr = await this.configRepo.list("aspects");
		if (listOrErr.isLeft()) {
			return left(listOrErr.value);
		}

		const snapshot = new AspectHierarchySnapshot([...BUILTIN_ASPECTS, ...listOrErr.value]);
		if (this.#cacheEnabled && this.#generation === generation) {
			this.#snapshot = snapshot;
		}
		return right(snapshot);
	}
}
