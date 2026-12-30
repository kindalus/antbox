import { describe, it } from "bdd";
import { expect } from "expect";
import { KeyedMutex } from "./keyed_mutex.ts";

describe("KeyedMutex", () => {
	it("serializes concurrent operations on the same key and releases after errors", async () => {
		const mutex = new KeyedMutex();
		const order: string[] = [];

		const t1 = mutex.run("same", async () => {
			order.push("t1:start");
			await new Promise((r) => setTimeout(r, 15));
			order.push("t1:end");
			return 1;
		});

		const t2 = mutex.run("same", async () => {
			order.push("t2:start");
			throw new Error("boom");
		});

		const t3 = mutex.run("same", async () => {
			order.push("t3:start");
			return 3;
		});

		expect(await t1).toBe(1);
		await expect(t2).rejects.toThrow("boom");
		expect(await t3).toBe(3);

		expect(order).toEqual(["t1:start", "t1:end", "t2:start", "t3:start"]);
	});

	it("allows different keys to execute concurrently", async () => {
		const mutex = new KeyedMutex();
		const active = new Set<string>();
		let maxConcurrent = 0;

		const run = (key: string) =>
			mutex.run(key, async () => {
				active.add(key);
				maxConcurrent = Math.max(maxConcurrent, active.size);
				await new Promise((r) => setTimeout(r, 15));
				active.delete(key);
			});

		await Promise.all([run("a"), run("b")]);
		expect(maxConcurrent).toBe(2);
	});
});
