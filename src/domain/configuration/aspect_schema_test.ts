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
