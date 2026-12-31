import { describe, it } from "bdd";
import { expect } from "expect";
import type { AspectData } from "domain/configuration/aspect_data.ts";
import { AspectHierarchySnapshot } from "./aspect_hierarchy.ts";
import {
	formatLocationValue,
	parseLocationTemplate,
	validateLocationTemplateAgainstHierarchy,
} from "./location_template.ts";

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

describe("parseLocationTemplate", () => {
	it("parses folder-only and folder+title templates, literal braces, and @ in title", () => {
		const folderOnly = parseLocationTemplate("/Invalidos/");
		expect(folderOnly.isRight()).toBe(true);
		expect(folderOnly.right.folderOnly).toBe(true);
		expect(folderOnly.right.folderSegments.length).toBe(1);
		expect(folderOnly.right.titleSegment).toBeUndefined();

		const full = parseLocationTemplate(
			"/Facturas/{document:date, yyyy}/{document:date, yyyy-MM}/{{FT}} {document:date, yyyy-MM-dd} - {invoice:customer.title, %.10s} - {@title}",
		);
		expect(full.isRight(), full.isLeft() ? full.value : undefined).toBe(true);
		if (full.isRight()) {
			expect(full.value.folderOnly).toBe(false);
			expect(full.value.folderSegments.length).toBe(3);
			expect(full.value.titleSegment).toBeDefined();
			expect(full.value.titleSegment![0]).toEqual({ kind: "literal", text: "{FT} " });
		}
	});

	it("rejects invalid syntax, empty segments, forbidden chars, system folders, and @ in folder segments", () => {
		for (
			const bad of [
				"",
				"/",
				"Facturas/",
				"/Facturas//2026/",
				"/Facturas/{unclosed",
				"/Facturas/unmatched}",
				"/Facturas/bad:name/",
				"/Facturas/bad*name/",
				"/Facturas/{@title}/file",
				"/Facturas/{invoice:customer.parent.title}",
				"/--root--/Facturas/",
				"/Facturas/{document:date, }",
				"/Facturas/{document:date, ZZZ}",
				"/Facturas/{invoice:amount, %q}",
				"/T/",
				"/Facturas/ab/file",
				"/Facturas/{title}",
				"/Facturas/{fid}",
				"/Facturas/{parent}",
				"/Facturas/{modifiedTime}",
			]
		) {
			const res = parseLocationTemplate(bad);
			expect(res.isLeft(), bad).toBe(true);
		}
	});
});

describe("formatLocationValue", () => {
	function formatWith(templateField: string, value: unknown): string | undefined {
		const parsed = parseLocationTemplate(`/Out/${templateField}`);
		if (parsed.isLeft()) throw new Error(parsed.value);
		const part = parsed.value.titleSegment![0];
		if (part.kind !== "field") throw new Error("expected field");
		return formatLocationValue(value, part.format);
	}

	it("formats LDML UTC date tokens including Portuguese month names and quoted literals", () => {
		expect(formatWith("{document:date, yyyy}", "2026-08-12")).toBe("2026");
		expect(formatWith("{document:date, yy}", "2026-08-12")).toBe("26");
		expect(formatWith("{document:date, yyyy-MM}", "2026-08-12")).toBe("2026-08");
		expect(formatWith("{document:date, M-d}", "2026-08-05")).toBe("8-5");
		expect(formatWith("{document:date, MMMM 'de' yyyy}", "2026-08-12")).toBe("agosto de 2026");
		expect(formatWith("{document:date, MMM}", "2026-08-12")).toBe("ago");
		expect(formatWith("{document:date, yyyy-MM-dd'T'HH-mm-ss}", "2026-08-12T09:05:03Z")).toBe(
			"2026-08-12T09-05-03",
		);
		expect(formatWith("{document:date, H-m-s}", "2026-08-12T09:05:03Z")).toBe("9-5-3");
		expect(formatWith("{document:date}", "2026-08-12")).toBe("2026-08-12");
		expect(formatWith("{document:date, yyyy-MM-dd}", "2024-02-29")).toBe("2024-02-29");
		// Invalid calendar dates must not roll over to March
		expect(formatWith("{document:date, yyyy-MM-dd}", "2026-02-30")).toBeUndefined();
		expect(formatWith("{document:date, yyyy-MM-dd}", "2026-02-29")).toBeUndefined();
		expect(formatWith("{document:date, yyyy-MM-dd}", "2026-02-30T10:00:00Z")).toBeUndefined();
	});

	it("formats printf specifiers for text, integers, floats, and literal %%", () => {
		expect(formatWith("{invoice:customer.title, %.10s}", "Clínica Veterinária Novavet")).toBe(
			"Clínica Ve",
		);
		expect(formatWith("{invoice:amount, %.2f}", 1500.5)).toBe("1500.50");
		expect(formatWith("{invoice:number, %05d}", 42)).toBe("00042");
		expect(formatWith("{invoice:number, %05d}", -42)).toBe("-0042");
		expect(formatWith("{invoice:code, %s}", "ABC")).toBe("ABC");
		expect(formatWith("{invoice:rate, %.1f%%}", 14)).toBe("14.0%");
	});

	it("sanitizes forbidden characters, trims, normalizes NFC, and treats empty/missing as undefined", () => {
		expect(formatWith("{description}", 'FT 2026/123: "A*B?" <C|D>')).toBe(
			"FT 2026-123- -A-B-- -C-D-",
		);
		// Decomposed "Clínica" (NFD) -> NFC
		const nfd = "Cl\u0069\u0301nica";
		expect(formatWith("{description}", nfd)).toBe("Clínica".normalize("NFC"));

		for (const empty of [undefined, null, "", "   ", []]) {
			expect(formatWith("{description}", empty)).toBeUndefined();
		}
	});
});

describe("validateLocationTemplateAgainstHierarchy", () => {
	const documentAspect = makeAspect({
		uuid: "document",
		properties: [{ name: "date", title: "Date", type: "date" }],
	});
	const customerAspect = makeAspect({
		uuid: "customer",
		properties: [{ name: "code", title: "Code", type: "string" }],
	});
	const invoiceAspect = makeAspect({
		uuid: "invoice",
		extends: ["document"],
		properties: [
			{ name: "customer", title: "Customer", type: "uuid", target: "customer" },
			{ name: "docs", title: "Docs", type: "array", arrayType: "uuid" },
			{ name: "amount", title: "Amount", type: "number" },
			{ name: "tags-prop", title: "Tags", type: "array", arrayType: "string" },
		],
	});
	const hierarchy = new AspectHierarchySnapshot([documentAspect, customerAspect, invoiceAspect]);

	it("accepts valid inherited keys, single-uuid .field lookups, and keys from other aspects", () => {
		const parsed = parseLocationTemplate(
			"/Facturas/{invoice:date, yyyy}/{invoice:customer.title, %.10s} - {invoice:customer.customer:code} - {invoice:amount, %.2f}",
		).right;
		const res = validateLocationTemplateAgainstHierarchy(parsed, hierarchy);
		expect(res.errors).toEqual([]);
		expect(res.warnings).toEqual([]);
	});

	it("rejects mismatched format types, arrays, and .field on non-uuid properties", () => {
		for (
			const tpl of [
				"/Out/{invoice:amount, yyyy-MM}",
				"/Out/{document:date, %05d}",
				"/Out/{invoice:tags-prop}",
				"/Out/{tags}",
				"/Out/{invoice:docs.title}",
				"/Out/{invoice:amount.title}",
			]
		) {
			const parsed = parseLocationTemplate(tpl).right;
			const res = validateLocationTemplateAgainstHierarchy(parsed, hierarchy);
			expect(res.errors.length, tpl).toBeGreaterThan(0);
		}
	});

	it("emits warnings (not errors) for unknown keys, short dynamic segments, and non-literal first segment", () => {
		const parsed = parseLocationTemplate("/Out/{other:missing-prop}").right;
		const res = validateLocationTemplateAgainstHierarchy(parsed, hierarchy);
		expect(res.errors).toEqual([]);
		expect(res.warnings.some((w) => w.includes("unknown property"))).toBe(true);
		expect(res.warnings.some((w) => w.includes("fewer than 3 characters"))).toBe(true);

		const shortMonth = parseLocationTemplate("/Facturas/{document:date, MM}/").right;
		const shortRes = validateLocationTemplateAgainstHierarchy(shortMonth, hierarchy);
		expect(shortRes.errors).toEqual([]);
		expect(shortRes.warnings.some((w) => w.includes("fewer than 3 characters"))).toBe(true);

		const dynamicRoot = parseLocationTemplate("/{document:date, yyyy}/").right;
		const rootRes = validateLocationTemplateAgainstHierarchy(dynamicRoot, hierarchy);
		expect(rootRes.errors).toEqual([]);
		expect(rootRes.warnings.some((w) => w.includes("first path segment is not a literal"))).toBe(
			true,
		);
	});

	it("parses valid $uuid= anchored templates and rejects every invalid form", () => {
		const litOnly = parseLocationTemplate("$uuid=abc12345/");
		expect(litOnly.isRight()).toBe(true);
		expect(litOnly.right.anchor).toEqual({ kind: "literal", uuid: "abc12345" });
		expect(litOnly.right.folderOnly).toBe(true);
		expect(litOnly.right.folderSegments).toEqual([]);
		expect(litOnly.right.titleSegment).toBeUndefined();

		const litSub = parseLocationTemplate("$uuid=abc_123-45/Documentos/{{Lit}}/");
		expect(litSub.isRight()).toBe(true);
		expect(litSub.right.anchor).toEqual({ kind: "literal", uuid: "abc_123-45" });
		expect(litSub.right.folderOnly).toBe(true);
		expect(litSub.right.folderSegments).toHaveLength(2);
		expect(litSub.right.folderSegments[1]).toEqual([{ kind: "literal", text: "{Lit}" }]);

		const propOnly = parseLocationTemplate("$uuid={import-document:process}/");
		expect(propOnly.isRight()).toBe(true);
		expect(propOnly.right.anchor).toEqual({
			kind: "property",
			aspectUuid: "import-document",
			propName: "process",
			rawRef: "import-document:process",
		});
		expect(propOnly.right.folderOnly).toBe(true);
		expect(propOnly.right.folderSegments).toEqual([]);

		const propSubTitle = parseLocationTemplate(
			"$uuid={import-document:process}/Facturas/{import-document:document-number}",
		);
		expect(propSubTitle.isRight()).toBe(true);
		expect(propSubTitle.right.folderOnly).toBe(false);
		expect(propSubTitle.right.folderSegments).toHaveLength(1);
		expect(propSubTitle.right.titleSegment).toBeDefined();

		const longUuid = "a".repeat(80);
		const longLit = parseLocationTemplate(`$uuid=${longUuid}/`);
		expect(longLit.isRight()).toBe(true);
		expect(longLit.right.anchor).toEqual({ kind: "literal", uuid: longUuid });

		for (
			const bad of [
				"/Importações/$uuid=abc12345/",
				"$uuid=abc12345/$uuid=xyz78901/",
				"$uuid={import-document:process}/$uuid=abc12345/",
				"$uuid=",
				"$uuid=/",
				"$uuid=abc/",
				"$uuid=abc12345",
				"$uuid=--root--/",
				"$uuid=--system--/Docs/",
				"$uuid={import-document:process}",
				"$uuid={import-document:process, %s}/",
				"$uuid={import-document:process.title}/",
				"$uuid=pre-{import-document:process}/",
				"$uuid={import-document:process}-suf/",
				"$uuid={@parent}/",
				"$uuid={parent}/",
				"$uuid=abc12345//",
				"$uuid=bad space/",
			]
		) {
			const res = parseLocationTemplate(bad);
			expect(res.isLeft(), bad).toBe(true);
		}
	});

	it("validates anchored properties against aspect hierarchy (errors vs warnings)", () => {
		const baseProcessDoc = makeAspect({
			uuid: "base-proc-doc",
			properties: [
				{ name: "process", title: "Process", type: "uuid", required: false },
				{ name: "processes", title: "Processes", type: "array", arrayType: "uuid" },
				{ name: "code", title: "Code", type: "string", required: true },
			],
		});
		const childDoc = makeAspect({
			uuid: "child-proc-doc",
			extends: ["base-proc-doc"],
			refinements: {
				"base-proc-doc:process": { required: true },
			},
			properties: [],
		});
		const otherAspect = makeAspect({
			uuid: "unrelated-aspect",
			properties: [{ name: "folder", title: "Folder", type: "uuid", required: true }],
		});
		const h = new AspectHierarchySnapshot([baseProcessDoc, childDoc, otherAspect]);

		// Missing property -> error
		const missing = parseLocationTemplate("$uuid={base-proc-doc:missing}/").right;
		expect(
			validateLocationTemplateAgainstHierarchy(missing, h, "base-proc-doc").errors.length,
		).toBeGreaterThan(0);

		// Non-uuid scalar property -> error
		const wrongType = parseLocationTemplate("$uuid={base-proc-doc:code}/").right;
		expect(
			validateLocationTemplateAgainstHierarchy(wrongType, h, "base-proc-doc").errors.length,
		).toBeGreaterThan(0);

		// Array of uuid -> error
		const arrayUuid = parseLocationTemplate("$uuid={base-proc-doc:processes}/").right;
		expect(
			validateLocationTemplateAgainstHierarchy(arrayUuid, h, "base-proc-doc").errors.length,
		).toBeGreaterThan(0);

		// Property from unrelated aspect -> error
		const unrelated = parseLocationTemplate("$uuid={unrelated-aspect:folder}/").right;
		expect(
			validateLocationTemplateAgainstHierarchy(unrelated, h, "base-proc-doc").errors.length,
		).toBeGreaterThan(0);

		// Optional uuid property -> valid, with optional warning (and NO "first path segment" warning)
		const optionalAnchor =
			parseLocationTemplate("$uuid={base-proc-doc:process}/{base-proc-doc:code}/")
				.right;
		const optRes = validateLocationTemplateAgainstHierarchy(
			optionalAnchor,
			h,
			"base-proc-doc",
		);
		expect(optRes.errors).toEqual([]);
		expect(optRes.warnings.some((w) => w.includes("not required"))).toBe(true);
		expect(optRes.warnings.some((w) => w.includes("first path segment"))).toBe(false);

		// Inherited uuid property refined to required: true -> valid, zero warnings
		const inheritedAnchor = parseLocationTemplate("$uuid={base-proc-doc:process}/Lotes/").right;
		const inhRes = validateLocationTemplateAgainstHierarchy(
			inheritedAnchor,
			h,
			"child-proc-doc",
		);
		expect(inhRes.errors).toEqual([]);
		expect(inhRes.warnings).toEqual([]);
	});
});
