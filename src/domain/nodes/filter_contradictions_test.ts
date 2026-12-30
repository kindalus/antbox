import { describe, it } from "bdd";
import { expect } from "expect";
import { areAllFilterGroupsContradictory, contradictoryGroups } from "./filter_contradictions.ts";

describe("contradictoryGroups", () => {
	it("detects equality contradictions on the same field", () => {
		const res = contradictoryGroups([
			["mimetype", "==", "application/pdf"],
			["mimetype", "==", "image/png"],
		]);
		expect(res.length).toBe(1);
		expect(res[0].groupIndex).toBe(0);
	});

	it("detects == and != with the same value", () => {
		const res = contradictoryGroups([
			["x", "==", "1"],
			["x", "!=", "1"],
		]);
		expect(res.length).toBe(1);
	});

	it("detects disjoint in lists", () => {
		const res = contradictoryGroups([
			["x", "in", ["a"]],
			["x", "in", ["b"]],
		]);
		expect(res.length).toBe(1);
	});

	it("detects contains and not-contains on the same value", () => {
		const res = contradictoryGroups([
			["aspects", "contains", "a"],
			["aspects", "not-contains", "a"],
		]);
		expect(res.length).toBe(1);
	});

	it("detects contains-all vs not-contains and contains-any vs contains-none", () => {
		expect(
			contradictoryGroups([
				["aspects", "contains-all", ["a", "b"]],
				["aspects", "not-contains", "b"],
			]).length,
		).toBe(1);

		expect(
			contradictoryGroups([
				["aspects", "contains-any", ["a", "b"]],
				["aspects", "contains-none", ["a", "b"]],
			]).length,
		).toBe(1);
	});

	it("detects impossible numeric and string ranges", () => {
		expect(
			contradictoryGroups([
				["size", ">", 10],
				["size", "<", 5],
			]).length,
		).toBe(1);

		expect(
			contradictoryGroups([
				["size", ">", 5],
				["size", "<=", 5],
			]).length,
		).toBe(1);

		expect(
			contradictoryGroups([
				["size", ">=", 5],
				["size", "<=", 5],
			]).length,
		).toBe(0);

		expect(
			contradictoryGroups([
				["invoice:date", ">", "2026-12-31"],
				["invoice:date", "<", "2026-01-01"],
			]).length,
		).toBe(1);

		expect(
			contradictoryGroups([
				["size", "==", 3],
				["size", ">", 5],
			]).length,
		).toBe(1);
	});

	it("normalizes properties. prefix when matching fields", () => {
		expect(
			contradictoryGroups([
				["properties.invoice:status", "==", "open"],
				["invoice:status", "!=", "open"],
			]).length,
		).toBe(1);
	});

	it("accepts non-contradictory combinations and ignores ${field} references", () => {
		expect(contradictoryGroups([])).toEqual([]);
		expect(contradictoryGroups([[]])).toEqual([]);
		expect(
			contradictoryGroups([
				["mimetype", "==", "application/pdf"],
				["aspects", "contains", "invoice"],
				["aspects", "not-contains", "receipt"],
			]),
		).toEqual([]);
		expect(
			contradictoryGroups([
				["x", "in", ["a", "b"]],
				["x", "in", ["b", "c"]],
			]),
		).toEqual([]);
		expect(
			contradictoryGroups([
				["process:date", "<=", "${invoice:date}"],
				["process:date", ">", "2026-01-01"],
			]),
		).toEqual([]);
	});

	it("treats mixed literal types as compatible instead of false positives", () => {
		expect(
			contradictoryGroups([
				["x", "==", 5],
				["x", ">", "3"],
			]),
		).toEqual([]);
		expect(
			contradictoryGroups([
				["x", "==", 1],
				["x", "in", ["1"]],
			]),
		).toEqual([]);
		expect(
			contradictoryGroups([
				["x", "==", "5"],
				["x", "<", 10],
			]),
		).toEqual([]);
		expect(
			contradictoryGroups([
				["x", "in", [1, "1"]],
				["x", "!=", 1],
			]),
		).toEqual([]);
		expect(
			contradictoryGroups([
				["x", "in", [5, "a"]],
				["x", "<", 3],
			]),
		).toEqual([]);
		expect(
			contradictoryGroups([
				["x", "in", [1, "1"]],
				["x", "!=", 1],
				["x", "!=", "1"],
			]).length,
		).toBe(1);
	});

	it("marks 2D filters as contradictory only when all OR groups are contradictory", () => {
		const partiallyValid = areAllFilterGroupsContradictory([
			[
				["mimetype", "==", "application/pdf"],
				["mimetype", "==", "image/png"],
			],
			[["mimetype", "==", "text/plain"]],
		]);
		expect(partiallyValid.contradictory).toBe(false);

		const allInvalid = areAllFilterGroupsContradictory([
			[
				["mimetype", "==", "application/pdf"],
				["mimetype", "==", "image/png"],
			],
			[
				["aspects", "contains", "a"],
				["aspects", "not-contains", "a"],
			],
		]);
		expect(allInvalid.contradictory).toBe(true);
		expect(allInvalid.reasons.length).toBe(2);
	});
});
