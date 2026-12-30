import { describe, it } from "bdd";
import { expect } from "expect";
import { AspectDataSchema } from "./aspect_schema.ts";

const baseAspect = {
	uuid: "invoice",
	title: "Factura",
	filters: [],
	properties: [],
	createdTime: "2026-01-01T00:00:00.000Z",
	modifiedTime: "2026-01-01T00:00:00.000Z",
};

describe("AspectDataSchema vocabulary fields", () => {
	it("accepts an aspect with all vocabulary fields and trims values", () => {
		const parsed = AspectDataSchema.safeParse({
			...baseAspect,
			description: "Documento fiscal emitido pelo vendedor.",
			labels: { en: "  Invoice  ", "pt-AO": " Factura ", "zh-Hans-CN": "发票" },
			aliases: ["  FT  ", "fatura", " fatura comercial "],
			scopeNote: "  Não inclui facturas pró-forma nem notas de crédito.  ",
			properties: [
				{
					name: "date",
					title: "Data de emissão",
					description: "  Data impressa no documento.  ",
					labels: { en: "  Issue date  ", ast: "Data d'emisión" },
					aliases: ["  data da factura  ", "Issue Date"],
					type: "date",
				},
			],
		});

		expect(parsed.success).toBe(true);
		if (!parsed.success) return;

		expect(parsed.data.labels).toEqual({
			en: "Invoice",
			"pt-AO": "Factura",
			"zh-Hans-CN": "发票",
		});
		expect(parsed.data.aliases).toEqual(["FT", "fatura", "fatura comercial"]);
		expect(parsed.data.scopeNote).toBe("Não inclui facturas pró-forma nem notas de crédito.");
		expect(parsed.data.properties[0].description).toBe("Data impressa no documento.");
		expect(parsed.data.properties[0].labels).toEqual({
			en: "Issue date",
			ast: "Data d'emisión",
		});
		expect(parsed.data.properties[0].aliases).toEqual(["data da factura", "Issue Date"]);
	});

	it("accepts a legacy aspect without any vocabulary fields", () => {
		const parsed = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [{ name: "date", title: "Data", type: "date" }],
		});

		expect(parsed.success).toBe(true);
	});

	it("trims aspect description without rejecting empty descriptions", () => {
		const trimmed = AspectDataSchema.safeParse({
			...baseAspect,
			description: "  Documento fiscal.  ",
		});
		expect(trimmed.success).toBe(true);
		if (trimmed.success) expect(trimmed.data.description).toBe("Documento fiscal.");

		const empty = AspectDataSchema.safeParse({
			...baseAspect,
			description: "   ",
		});
		expect(empty.success).toBe(true);
		if (empty.success) expect(empty.data.description).toBe("");
	});

	it("rejects invalid BCP 47 keys in aspect labels", () => {
		for (const badTag of ["português", "EN", "p", "en-", "123", "pt_AO", "en-123456789"]) {
			const parsed = AspectDataSchema.safeParse({
				...baseAspect,
				labels: { [badTag]: "Factura" },
			});

			expect(parsed.success, badTag).toBe(false);
			if (!parsed.success) {
				const formatted = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
				expect(formatted).toContain(`labels: '${badTag}' is not a BCP 47 language tag`);
			}
		}
	});

	it("rejects invalid BCP 47 keys in property labels", () => {
		const parsed = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [
				{
					name: "date",
					title: "Data",
					type: "date",
					labels: { "português": "Data" },
				},
			],
		});

		expect(parsed.success).toBe(false);
		if (!parsed.success) {
			const formatted = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
			expect(formatted).toContain(
				"properties.0.labels: 'português' is not a BCP 47 language tag",
			);
		}
	});

	it("rejects empty or whitespace-only label values on aspect and property", () => {
		const onAspect = AspectDataSchema.safeParse({
			...baseAspect,
			labels: { en: "   " },
		});
		expect(onAspect.success).toBe(false);
		if (!onAspect.success) {
			expect(onAspect.error.issues[0].path).toEqual(["labels", "en"]);
		}

		const onProperty = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [
				{
					name: "date",
					title: "Data",
					type: "date",
					labels: { en: "" },
				},
			],
		});
		expect(onProperty.success).toBe(false);
		if (!onProperty.success) {
			expect(onProperty.error.issues[0].path).toEqual(["properties", 0, "labels", "en"]);
		}
	});

	it("rejects empty or whitespace-only aliases on aspect and property", () => {
		const onAspect = AspectDataSchema.safeParse({
			...baseAspect,
			aliases: ["FT", "   "],
		});
		expect(onAspect.success).toBe(false);
		if (!onAspect.success) {
			expect(onAspect.error.issues[0].path).toEqual(["aliases", 1]);
		}

		const onProperty = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [
				{
					name: "date",
					title: "Data",
					type: "date",
					aliases: [""],
				},
			],
		});
		expect(onProperty.success).toBe(false);
		if (!onProperty.success) {
			expect(onProperty.error.issues[0].path).toEqual(["properties", 0, "aliases", 0]);
		}
	});

	it("rejects duplicate aliases ignoring case and spaces on aspect and property", () => {
		const onAspect = AspectDataSchema.safeParse({
			...baseAspect,
			aliases: ["FT", " ft "],
		});
		expect(onAspect.success).toBe(false);
		if (!onAspect.success) {
			const formatted = onAspect.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
			expect(formatted).toContain("aliases: duplicate alias 'ft'");
		}

		const multiSpace = AspectDataSchema.safeParse({
			...baseAspect,
			aliases: ["fatura comercial", "Fatura  Comercial"],
		});
		expect(multiSpace.success).toBe(false);
		if (!multiSpace.success) {
			const formatted = multiSpace.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
			expect(formatted).toContain("aliases: duplicate alias 'fatura comercial'");
		}

		const onProperty = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [
				{
					name: "date",
					title: "Data",
					type: "date",
					aliases: ["Data", " data "],
				},
			],
		});
		expect(onProperty.success).toBe(false);
		if (!onProperty.success) {
			const formatted = onProperty.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
			expect(formatted).toContain("properties.0.aliases: duplicate alias 'data'");
		}
	});

	it("rejects empty or whitespace-only scopeNote on aspect", () => {
		for (const scopeNote of ["", "   "]) {
			const parsed = AspectDataSchema.safeParse({ ...baseAspect, scopeNote });
			expect(parsed.success).toBe(false);
			if (!parsed.success) {
				expect(parsed.error.issues[0].path).toEqual(["scopeNote"]);
			}
		}
	});

	it("drops scopeNote if supplied on a property", () => {
		const parsed = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [
				{
					name: "date",
					title: "Data",
					type: "date",
					scopeNote: "not allowed on properties",
				},
			],
		});

		expect(parsed.success).toBe(true);
		if (parsed.success) {
			expect(parsed.data.properties[0]).not.toHaveProperty("scopeNote");
		}
	});

	it("rejects empty or whitespace-only description on property", () => {
		for (const description of ["", "   "]) {
			const parsed = AspectDataSchema.safeParse({
				...baseAspect,
				properties: [{ name: "date", title: "Data", type: "date", description }],
			});
			expect(parsed.success).toBe(false);
			if (!parsed.success) {
				expect(parsed.error.issues[0].path).toEqual(["properties", 0, "description"]);
			}
		}
	});
});

describe("AspectDataSchema relations and model checks", () => {
	it("accepts target, minItems, maxItems, and onDelete on valid property types", () => {
		const parsed = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [
				{
					name: "process",
					title: "Processo",
					type: "uuid",
					target: "process",
					onDelete: "unset",
				},
				{
					name: "documents",
					title: "Documentos",
					type: "array",
					arrayType: "uuid",
					target: ["invoice", "receipt"],
					minItems: 1,
					maxItems: 5,
					onDelete: "restrict",
				},
				{
					name: "tags-list",
					title: "Tags",
					type: "array",
					arrayType: "string",
					minItems: 2,
					maxItems: 4,
				},
			],
		});

		expect(parsed.success).toBe(true);
		if (!parsed.success) return;
		expect(parsed.data.properties[0].target).toBe("process");
		expect(parsed.data.properties[0].onDelete).toBe("unset");
		expect(parsed.data.properties[1].target).toEqual(["invoice", "receipt"]);
		expect(parsed.data.properties[1].minItems).toBe(1);
		expect(parsed.data.properties[1].maxItems).toBe(5);
	});

	it("rejects target on non-uuid properties", () => {
		for (
			const prop of [
				{ name: "code", title: "Code", type: "string", target: "process" },
				{ name: "tags", title: "Tags", type: "array", arrayType: "string", target: "process" },
				{ name: "items", title: "Items", type: "array", target: "process" },
			]
		) {
			const parsed = AspectDataSchema.safeParse({ ...baseAspect, properties: [prop] });
			expect(parsed.success).toBe(false);
			if (!parsed.success) {
				expect(parsed.error.issues.map((i) => i.message)).toContain(
					"target is only allowed on uuid properties",
				);
			}
		}
	});

	it("rejects empty, duplicate, or invalid aspect UUIDs in target", () => {
		const empty = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [{
				name: "docs",
				title: "Docs",
				type: "array",
				arrayType: "uuid",
				target: [],
			}],
		});
		expect(empty.success).toBe(false);

		const dup = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [{
				name: "docs",
				title: "Docs",
				type: "array",
				arrayType: "uuid",
				target: ["invoice", "invoice"],
			}],
		});
		expect(dup.success).toBe(false);
		if (!dup.success) {
			expect(dup.error.issues.some((i) => i.message.includes("duplicate"))).toBe(true);
		}

		const badUuid = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [{ name: "proc", title: "Proc", type: "uuid", target: "Bad_ID" }],
		});
		expect(badUuid.success).toBe(false);
	});

	it("rejects invalid minItems and maxItems constraints", () => {
		for (
			const prop of [
				{ name: "code", title: "Code", type: "string", minItems: 1 },
				{ name: "code", title: "Code", type: "string", maxItems: 2 },
				{ name: "items", title: "Items", type: "array", minItems: 0 },
				{ name: "items", title: "Items", type: "array", minItems: 1.5 },
				{ name: "items", title: "Items", type: "array", maxItems: 1 },
				{ name: "items", title: "Items", type: "array", maxItems: 2.5 },
				{ name: "items", title: "Items", type: "array", minItems: 3, maxItems: 2 },
			]
		) {
			const parsed = AspectDataSchema.safeParse({ ...baseAspect, properties: [prop] });
			expect(parsed.success, JSON.stringify(prop)).toBe(false);
		}
	});

	it("rejects onDelete on non-uuid properties", () => {
		const parsed = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [{ name: "code", title: "Code", type: "string", onDelete: "unset" }],
		});
		expect(parsed.success).toBe(false);
		if (!parsed.success) {
			expect(parsed.error.issues.map((i) => i.message)).toContain(
				"onDelete is only allowed on uuid properties",
			);
		}
	});

	it("rejects validationList values that fail validationRegex", () => {
		const onString = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [{
				name: "code",
				title: "Code",
				type: "string",
				validationList: ["ABC", "2026"],
				validationRegex: "^[A-Z]+$",
			}],
		});
		expect(onString.success).toBe(false);
		if (!onString.success) {
			expect(onString.error.issues[0].path).toEqual(["properties", 0, "validationList"]);
		}

		const onArray = AspectDataSchema.safeParse({
			...baseAspect,
			properties: [{
				name: "codes",
				title: "Codes",
				type: "array",
				arrayType: "string",
				validationList: ["2026"],
				validationRegex: "^[A-Z]+$",
			}],
		});
		expect(onArray.success).toBe(false);
	});

	it("rejects aspects whose filters are contradictory across all OR groups", () => {
		for (
			const filters of [
				[
					["mimetype", "==", "application/pdf"],
					["mimetype", "==", "image/png"],
				],
				[
					["aspects", "contains", "alpha"],
					["aspects", "not-contains", "alpha"],
				],
				[
					["title", "==", "1"],
					["title", "!=", "1"],
				],
				[
					["title", "in", ["a"]],
					["title", "in", ["b"]],
				],
			]
		) {
			const parsed = AspectDataSchema.safeParse({ ...baseAspect, filters });
			expect(parsed.success, JSON.stringify(filters)).toBe(false);
			if (!parsed.success) {
				expect(parsed.error.issues[0].path).toEqual(["filters"]);
			}
		}

		const mixedOr = AspectDataSchema.safeParse({
			...baseAspect,
			filters: [
				[
					["mimetype", "==", "application/pdf"],
					["mimetype", "==", "image/png"],
				],
				[["mimetype", "==", "text/plain"]],
			],
		});
		expect(mixedOr.success).toBe(true);
	});
});

describe("AspectDataSchema inheritance fields", () => {
	it("rejects duplicate parents, self-extends, and invalid parent UUIDs in extends", () => {
		const dup = AspectDataSchema.safeParse({
			...baseAspect,
			extends: ["document", "document"],
		});
		expect(dup.success).toBe(false);

		const self = AspectDataSchema.safeParse({
			...baseAspect,
			extends: ["invoice"],
		});
		expect(self.success).toBe(false);
		if (!self.success) {
			expect(self.error.issues.some((i) => i.message.includes("Aspect inheritance cycle"))).toBe(
				true,
			);
		}

		const bad = AspectDataSchema.safeParse({
			...baseAspect,
			extends: ["Bad"],
		});
		expect(bad.success).toBe(false);
	});

	it("rejects non-refinable fields, false required/readonly, and unqualified keys in refinements", () => {
		for (
			const badRef of [
				{ type: "string" },
				{ arrayType: "string" },
				{ defaultValue: "x" },
				{ target: "document" },
				{ onDelete: "unset" },
				{ required: false },
				{ readonly: false },
			]
		) {
			const parsed = AspectDataSchema.safeParse({
				...baseAspect,
				extends: ["document"],
				refinements: { "document:status": badRef },
			});
			expect(parsed.success, JSON.stringify(badRef)).toBe(false);
		}

		const unqualified = AspectDataSchema.safeParse({
			...baseAspect,
			extends: ["document"],
			refinements: { status: { required: true } },
		});
		expect(unqualified.success).toBe(false);
	});
});
