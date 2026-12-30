/**
 * In-memory per-key mutex built purely on standard Promises (portable, no Bun.*).
 * Serializes concurrent critical sections that share the same key while letting
 * unrelated keys execute concurrently.
 */
export class KeyedMutex {
	readonly #chains = new Map<string, Promise<void>>();

	async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.#chains.get(key) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => current);
		this.#chains.set(key, tail);

		await previous;
		try {
			return await fn();
		} finally {
			release();
			if (this.#chains.get(key) === tail) {
				this.#chains.delete(key);
			}
		}
	}
}
