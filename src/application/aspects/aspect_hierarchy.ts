import { AspectHierarchySnapshot } from "domain/aspects/aspect_hierarchy.ts";
import { BUILTIN_ASPECTS } from "domain/configuration/builtin_aspects.ts";
import type { ConfigurationRepository } from "domain/configuration/configuration_repository.ts";

export interface AspectHierarchyOptions {
	/**
	 * Whether to cache the loaded snapshot until `invalidate()` is called.
	 * Defaults to `true` for shared tenant instances; unshared fallback instances can disable
	 * caching so direct repository writes in tests remain immediately visible.
	 */
	readonly cache?: boolean;
}

/**
 * Tenant-scoped aspect hierarchy loader and cache.
 * Invalidated whenever an aspect is created, replaced, updated, or deleted.
 */
export class AspectHierarchy {
	readonly #cacheEnabled: boolean;
	#snapshot?: AspectHierarchySnapshot;
	#loading?: Promise<AspectHierarchySnapshot>;

	constructor(
		private readonly configRepo: ConfigurationRepository,
		options: AspectHierarchyOptions = {},
	) {
		this.#cacheEnabled = options.cache ?? true;
	}

	async get(): Promise<AspectHierarchySnapshot> {
		if (!this.#cacheEnabled) {
			return this.#load();
		}

		if (this.#snapshot) {
			return this.#snapshot;
		}

		if (!this.#loading) {
			this.#loading = this.#load().finally(() => {
				this.#loading = undefined;
			});
		}

		return this.#loading;
	}

	invalidate(): void {
		this.#snapshot = undefined;
	}

	async #load(): Promise<AspectHierarchySnapshot> {
		const listOrErr = this.configRepo ? await this.configRepo.list("aspects") : undefined;
		const aspects = listOrErr?.isRight()
			? [...BUILTIN_ASPECTS, ...listOrErr.value]
			: [...BUILTIN_ASPECTS];

		const snapshot = new AspectHierarchySnapshot(aspects);
		if (this.#cacheEnabled) {
			this.#snapshot = snapshot;
		}
		return snapshot;
	}
}
