import { describe, it } from "bdd";
import { expect } from "expect";
import type { AspectData } from "domain/configuration/aspect_data.ts";
import { AspectHierarchySnapshot } from "./aspect_hierarchy.ts";
import {
	expandAspectHierarchy,
	findUnknownFilterFields,
	rewriteSearchFilters,
} from "./aspect_filters.ts";

function makeAspect(overrides: Partial<AspectData> & { uuid: string }): AspectData {
	return {
		title: overrides.uuid,
		description: `Desc ${overrides.uuid}`,
		filters: [],
		properties: [],
		createdTime: "2026-01-01T00:00:00.000Z",
		modifiedTime: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

describe("aspect_filters", () => {
	const documentAspect = makeAspect({
		uuid: "document",
		properties: [{ name: "date", title: "Date", type: "date" }],
	});
	const archivedAspect = makeAspect({
		uuid: "archived",
		properties: [{ name: "date", title: "Archive date", type: "date" }],
	});
	const invoiceAspect = makeAspect({
		uuid: "invoice",
		extends: ["document"],
		properties: [{ name: "amount", title: "Amount", type: "number" }],
	});
	const receiptAspect = makeAspect({
		uuid: "receipt",
		extends: ["document"],
	});
	const archivedInvoiceAspect = makeAspect({
		uuid: "archived-invoice",
		extends: ["invoice", "archived"],
	});

	const hierarchy = new AspectHierarchySnapshot([
		documentAspect,
		archivedAspect,
		invoiceAspect,
		receiptAspect,
		archivedInvoiceAspect,
	]);

	it("expands aspects and @aspects operators to include descendants", () => {
		const contains = rewriteSearchFilters([[["aspects", "contains", "document"]]], hierarchy);
		expect(contains.isRight()).toBe(true);
		expect(contains.right).toEqual([
			[["aspects", "contains-any", ["document", "invoice", "receipt", "archived-invoice"]]],
		]);

		const notContains = rewriteSearchFilters(
			[[["@aspects", "not-contains", "invoice"]]],
			hierarchy,
		);
		expect(notContains.isRight()).toBe(true);
		expect(notContains.right).toEqual([
			[["@aspects", "contains-none", ["invoice", "archived-invoice"]]],
		]);

		const containsAll = rewriteSearchFilters(
			[[["aspects", "contains-all", ["invoice", "archived"]]]],
			hierarchy,
		);
		expect(containsAll.isRight()).toBe(true);
		expect(containsAll.right).toEqual([
			[
				["aspects", "contains-any", ["invoice", "archived-invoice"]],
				["aspects", "contains-any", ["archived", "archived-invoice"]],
			],
		]);
	});

	it("rewrites inherited property keys and adds the subtype scope filter", () => {
		const res = rewriteSearchFilters(
			[[["invoice:date", "==", "2026-08-12"]]],
			hierarchy,
		);
		expect(res.isRight()).toBe(true);
		expect(res.right).toEqual([
			[
				["document:date", "==", "2026-08-12"],
				["aspects", "contains-any", ["invoice", "archived-invoice"]],
			],
		]);

		const atRes = rewriteSearchFilters(
			[[["@invoice:date", "==", "2026-08-12"]]],
			hierarchy,
		);
		expect(atRes.isRight()).toBe(true);
		expect(atRes.right).toEqual([
			[
				["@document:date", "==", "2026-08-12"],
				["@aspects", "contains-any", ["invoice", "archived-invoice"]],
			],
		]);
	});

	it("rejects ambiguous inherited keys and unknown fields in strict search mode", () => {
		const ambig = rewriteSearchFilters(
			[[["archived-invoice:date", "==", "2026-08-12"]]],
			hierarchy,
		);
		expect(ambig.isLeft()).toBe(true);
		expect(ambig.value).toBe(
			"Ambiguous field 'archived-invoice:date': use archived:date or document:date",
		);

		const unknownProp = rewriteSearchFilters(
			[[["invoice:dat", "==", "2026-08-12"]]],
			hierarchy,
		);
		expect(unknownProp.isLeft()).toBe(true);
		expect(unknownProp.value).toBe("Unknown filter field 'invoice:dat'");

		const unknownNodeField = rewriteSearchFilters(
			[[["nonexistentField", "==", "x"]]],
			hierarchy,
		);
		expect(unknownNodeField.isLeft()).toBe(true);
		expect(unknownNodeField.value).toBe("Unknown filter field 'nonexistentField'");
	});

	it("accepts known node fields and dotted subpaths", () => {
		const res = rewriteSearchFilters(
			[[
				["title", "==", "FT"],
				["permissions.group", "contains", "Read"],
				["articleProperties.pt.articleFid", "==", "hello"],
				["@title", "==", "Invoices"],
			]],
			hierarchy,
		);
		expect(res.isRight(), res.isLeft() ? res.value : undefined).toBe(true);
	});

	it("does not fail on unknown fields in lenient mode and lists them via findUnknownFilterFields", () => {
		const lenient = expandAspectHierarchy([["invoice:dat", "==", "2026-08-12"]], hierarchy);
		expect(lenient).toEqual([["invoice:dat", "==", "2026-08-12"]]);

		expect(
			findUnknownFilterFields(
				[
					["invoice:dat", "==", "2026-08-12"],
					["document:date", "<=", "${invoice:missing}"],
					["title", "==", "ok"],
				],
				hierarchy,
			),
		).toEqual(["invoice:dat", "invoice:missing"]);
	});
});
