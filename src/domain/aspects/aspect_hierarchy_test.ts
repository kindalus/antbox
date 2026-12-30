import { describe, it } from "bdd";
import { expect } from "expect";
import type { AspectData } from "domain/configuration/aspect_data.ts";
import {
	AspectHierarchySnapshot,
	defaultValueViolatesRefinement,
	findBrokenDescendantRefinements,
	validateAspectInHierarchy,
} from "./aspect_hierarchy.ts";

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

describe("AspectHierarchySnapshot", () => {
	const base = makeAspect({
		uuid: "document",
		title: "Documento",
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
	});

	const invoice = makeAspect({
		uuid: "invoice",
		title: "Factura",
		extends: ["document"],
		refinements: {
			"document:status": { validationList: ["final", "void"] },
		},
		properties: [{ name: "amount", title: "Valor", type: "number", required: true }],
	});

	const creditNote = makeAspect({
		uuid: "credit-note",
		title: "Nota de Crédito",
		extends: ["invoice"],
		properties: [{ name: "reason", title: "Motivo", type: "string" }],
	});

	const receipt = makeAspect({
		uuid: "receipt",
		title: "Recibo",
		extends: ["document"],
		properties: [{ name: "paid-at", title: "Pago em", type: "date" }],
	});

	const snapshot = new AspectHierarchySnapshot([base, invoice, creditNote, receipt]);

	it("computes ancestors, descendants, and direct children", () => {
		expect(snapshot.ancestorsOf("credit-note")).toEqual(["invoice", "document"]);
		expect(snapshot.selfAndDescendantsOf("document")).toEqual([
			"document",
			"invoice",
			"receipt",
			"credit-note",
		]);
		expect(snapshot.directChildrenOf("document")).toEqual(["invoice", "receipt"]);
	});

	it("handles diamond inheritance without duplicating ancestor properties", () => {
		const root = makeAspect({
			uuid: "base-item",
			properties: [{
				name: "code",
				title: "Code",
				type: "string",
				validationList: ["A", "B", "C"],
			}],
		});
		const left = makeAspect({
			uuid: "left-branch",
			extends: ["base-item"],
			refinements: { "base-item:code": { validationList: ["A", "B"] } },
		});
		const right = makeAspect({
			uuid: "right-branch",
			extends: ["base-item"],
			refinements: { "base-item:code": { validationList: ["B", "C"], required: true } },
		});
		const diamond = makeAspect({
			uuid: "diamond-leaf",
			extends: ["left-branch", "right-branch"],
		});

		const h = new AspectHierarchySnapshot([root, left, right, diamond]);
		const props = h.effectivePropertiesOf("diamond-leaf");
		expect(props.length).toBe(1);
		expect(props[0].key).toBe("base-item:code");
		expect(props[0].property.required).toBe(true);
		expect(props[0].property.validationList).toEqual(["B"]);
	});

	it("detects same-branch conflicts while allowing sibling branches", () => {
		expect(snapshot.findSameBranchConflict(["invoice", "receipt"])).toBeUndefined();
		expect(snapshot.findSameBranchConflict(["credit-note", "receipt"])).toBeUndefined();
		expect(snapshot.findSameBranchConflict(["invoice", "document"])).toEqual({
			descendant: "invoice",
			ancestor: "document",
		});
		expect(snapshot.findSameBranchConflict(["document", "credit-note"])).toEqual({
			descendant: "credit-note",
			ancestor: "document",
		});
	});

	it("resolves own, inherited, ambiguous, and unknown property keys", () => {
		expect(snapshot.resolvePropertyKey("invoice", "amount")).toEqual({
			status: "own",
			key: "invoice:amount",
			definingAspect: "invoice",
		});

		expect(snapshot.resolvePropertyKey("invoice", "date")).toEqual({
			status: "inherited",
			key: "document:date",
			definingAspect: "document",
			scopeAspects: ["invoice", "credit-note"],
		});

		expect(snapshot.resolvePropertyKey("invoice", "missing")).toEqual({
			status: "unknown-property",
		});
		expect(snapshot.resolvePropertyKey("unknown-aspect", "date")).toEqual({
			status: "unknown-aspect",
		});

		// Ambiguous across two parents defining `date`
		const archived = makeAspect({
			uuid: "archived",
			properties: [{ name: "date", title: "Archive date", type: "date" }],
		});
		const ambig = makeAspect({
			uuid: "archived-invoice",
			extends: ["document", "archived"],
		});
		const h2 = new AspectHierarchySnapshot([base, archived, ambig]);
		expect(h2.resolvePropertyKey("archived-invoice", "date")).toEqual({
			status: "ambiguous",
			candidates: ["document:date", "archived:date"],
		});
	});

	it("flags inherited defaultValue that violates a refinement (including minItems/maxItems)", () => {
		const statusEntry = snapshot.effectivePropertyOf("invoice", "document:status")!;
		expect(statusEntry.refined).toBe(true);
		expect(defaultValueViolatesRefinement(statusEntry)).toContain("not in validationList");

		const arrayWithMinViolation = defaultValueViolatesRefinement({
			key: "doc:codes",
			definedBy: "doc",
			inherited: true,
			refined: true,
			property: {
				name: "codes",
				title: "Codes",
				type: "array",
				arrayType: "string",
				minItems: 2,
				defaultValue: ["only-one"] as unknown as string,
			},
			extraValidationRegexes: [],
			extraValidationFilters: [],
		});
		expect(arrayWithMinViolation).toContain("fewer than minItems");

		const arrayWithMaxViolation = defaultValueViolatesRefinement({
			key: "doc:codes",
			definedBy: "doc",
			inherited: true,
			refined: true,
			property: {
				name: "codes",
				title: "Codes",
				type: "array",
				arrayType: "string",
				maxItems: 2,
				defaultValue: ["a", "b", "c"] as unknown as string,
			},
			extraValidationRegexes: [],
			extraValidationFilters: [],
		});
		expect(arrayWithMaxViolation).toContain("more than maxItems");
	});
});

describe("validateAspectInHierarchy", () => {
	const doc = makeAspect({
		uuid: "document",
		filters: [["mimetype", "==", "application/pdf"]],
		properties: [
			{ name: "date", title: "Data", type: "date" },
			{ name: "status", title: "Estado", type: "string", validationList: ["draft", "final"] },
			{
				name: "tags",
				title: "Tags",
				type: "array",
				arrayType: "string",
				minItems: 2,
				maxItems: 5,
			},
		],
	});

	it("rejects missing parent aspects and direct/indirect cycles", () => {
		const missing = validateAspectInHierarchy(
			makeAspect({ uuid: "invoice", extends: ["nonexistent"] }),
			[doc],
		);
		expect(missing.some((e) => e.includes("does not exist"))).toBe(true);

		const a = makeAspect({ uuid: "alpha", extends: ["beta"] });
		const b = makeAspect({ uuid: "beta", extends: ["alpha"] });
		const cycle = validateAspectInHierarchy(b, [a]);
		expect(cycle.some((e) => e.includes("Aspect inheritance cycle:"))).toBe(true);
	});

	it("rejects invalid or loosening refinements", () => {
		const ownRef = validateAspectInHierarchy(
			makeAspect({
				uuid: "invoice",
				extends: ["document"],
				properties: [{ name: "amount", title: "Amount", type: "number" }],
				refinements: { "invoice:amount": { required: true } },
			}),
			[doc],
		);
		expect(ownRef.some((e) => e.includes("not an inherited property"))).toBe(true);

		const widenedList = validateAspectInHierarchy(
			makeAspect({
				uuid: "invoice",
				extends: ["document"],
				refinements: { "document:status": { validationList: ["draft", "cancelled"] } },
			}),
			[doc],
		);
		expect(widenedList.some((e) => e.includes("not allowed by parent validationList"))).toBe(
			true,
		);

		const widenedBounds = validateAspectInHierarchy(
			makeAspect({
				uuid: "invoice",
				extends: ["document"],
				refinements: { "document:tags": { minItems: 1, maxItems: 6 } },
			}),
			[doc],
		);
		expect(widenedBounds.some((e) => e.includes("cannot loosen parent minItems"))).toBe(true);
		expect(widenedBounds.some((e) => e.includes("cannot loosen parent maxItems"))).toBe(true);
	});

	it("rejects disjoint validationList refinements across multiple parents and incompatible ancestor filters", () => {
		const p1 = makeAspect({
			uuid: "parent-one",
			extends: ["document"],
			refinements: { "document:status": { validationList: ["draft"] } },
		});
		const p2 = makeAspect({
			uuid: "parent-two",
			extends: ["document"],
			refinements: { "document:status": { validationList: ["final"] } },
		});
		const disjoint = validateAspectInHierarchy(
			makeAspect({ uuid: "child-both", extends: ["parent-one", "parent-two"] }),
			[doc, p1, p2],
		);
		expect(disjoint.some((e) => e.includes("validationList intersection is empty"))).toBe(true);

		const badFilterChild = validateAspectInHierarchy(
			makeAspect({
				uuid: "png-invoice",
				extends: ["document"],
				filters: [["mimetype", "==", "image/png"]],
			}),
			[doc],
		);
		expect(badFilterChild.some((e) => e.includes("incompatible with its ancestors"))).toBe(true);
	});

	it("accepts validationList refinement on array<number> properties", () => {
		const numParent = makeAspect({
			uuid: "rated-doc",
			properties: [
				{
					name: "scores",
					title: "Scores",
					type: "array",
					arrayType: "number",
					validationList: [1, 2, 3, 4, 5],
				},
			],
		});
		const numChild = makeAspect({
			uuid: "high-rated-doc",
			extends: ["rated-doc"],
			refinements: {
				"rated-doc:scores": { validationList: [4, 5] },
			},
		});
		const errors = validateAspectInHierarchy(numChild, [numParent]);
		expect(errors).toEqual([]);

		const invalidChild = makeAspect({
			uuid: "bad-rated-doc",
			extends: ["rated-doc"],
			refinements: {
				"rated-doc:scores": { validationList: [6] },
			},
		});
		const badErrors = validateAspectInHierarchy(invalidChild, [numParent]);
		expect(badErrors.some((e) => e.includes("not allowed by parent validationList"))).toBe(true);
	});

	it("detects descendant refinements broken by a parent update", () => {
		const updatedParent = makeAspect({
			uuid: "document",
			properties: [
				{ name: "date", title: "Data", type: "date" },
				// status removed, tags changed from array<string> to string
				{ name: "tags", title: "Tags", type: "string" },
			],
		});
		const child = makeAspect({
			uuid: "invoice",
			extends: ["document"],
			refinements: {
				"document:status": { required: true },
				"document:tags": { minItems: 2 },
			},
		});
		const warnings = findBrokenDescendantRefinements(
			"document",
			new AspectHierarchySnapshot([updatedParent, child]),
		);
		expect(
			warnings.some((w) => w.includes("invoice") && w.includes("document:status")),
		).toBe(true);
		expect(
			warnings.some((w) => w.includes("invoice") && w.includes("document:tags")),
		).toBe(true);
	});
});
