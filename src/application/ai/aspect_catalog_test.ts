import { describe, it } from "bdd";
import { expect } from "expect";
import type { AspectData, AspectProperty } from "domain/configuration/aspect_data.ts";
import { formatAspectCatalog } from "./aspect_catalog.ts";

function aspect(
	uuid: string,
	title: string,
	properties: AspectProperty[],
	overrides: Partial<AspectData> = {},
): AspectData {
	return {
		uuid,
		title,
		filters: [["mimetype", "==", "application/pdf"]],
		properties,
		createdTime: "2026-01-01T00:00:00.000Z",
		modifiedTime: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

const invoice = aspect(
	"invoice",
	"Factura",
	[
		{
			name: "status",
			title: "Estado",
			type: "string",
			validationList: ["Open", "Closed"],
			required: true,
		},
		{ name: "amount", title: "Amount", type: "number", validationRegex: "^\\d+$" },
		{ name: "supplier-nif", title: "Supplier NIF", type: "string", searchable: true },
		{ name: "lines", title: "Lines", type: "array", arrayType: "string", readonly: true },
		{
			name: "contract",
			title: "Contract",
			type: "uuid",
			validationFilters: [["title", "==", "x"]],
		},
	],
	{
		description: "Documento fiscal emitido pelo vendedor.",
		labels: { en: "Invoice" },
		aliases: ["FT", "fatura", "fatura comercial"],
		scopeNote: "Não inclui facturas pró-forma nem notas de crédito.",
	},
);

describe("formatAspectCatalog", () => {
	it("lists each aspect with its vocabulary, properties, types, allowed values and required flags", () => {
		const catalog = formatAspectCatalog([invoice]);
		expect(catalog).toBe([
			"## Aspect catalog",
			'Aspects classify nodes. Select an aspect with ["aspects","contains","<uuid>"] (which includes subtypes) and filter its properties as "<uuid>:<property>" (inherited properties use the defining aspect\'s key, e.g. "document:date"). Listed values are the only valid ones; use them exactly.',
			"- invoice (Factura) — Documento fiscal emitido pelo vendedor. [aliases: FT, fatura, fatura comercial] [scope: Não inclui facturas pró-forma nem notas de crédito.]",
			'  - status "Estado": string ["Open", "Closed"] (required)',
			"  - amount: number",
			"  - supplier-nif: string",
			"  - lines: array<string>",
			"  - contract: uuid",
		].join("\n"));
	});

	it("includes property descriptions and aliases while leaving out labels, filters, regexes and readonly", () => {
		const detailed = aspect(
			"invoice",
			"Factura",
			[
				{
					name: "date",
					title: "Data de emissão",
					description: "Data impressa no documento.",
					labels: { en: "Issue date" },
					aliases: ["data da factura"],
					type: "date",
				},
			],
			{
				description: "Documento fiscal.",
				labels: { en: "Invoice" },
				aliases: ["FT"],
				scopeNote: "Não inclui pró-formas.",
			},
		);
		const catalog = formatAspectCatalog([detailed]);
		expect(catalog).toContain(
			"- invoice (Factura) — Documento fiscal. [aliases: FT] [scope: Não inclui pró-formas.]",
		);
		expect(catalog).toContain(
			'  - date "Data de emissão": date — Data impressa no documento. [aliases: data da factura]',
		);
		expect(catalog).not.toContain("Invoice");
		expect(catalog).not.toContain("Issue date");
		expect(catalog).not.toContain("application/pdf");

		const baseCatalog = formatAspectCatalog([invoice]);
		expect(baseCatalog).not.toContain("^\\d+$");
		expect(baseCatalog).not.toContain("readonly");
	});

	it("truncates long aspect, property descriptions and scopeNote on code point boundaries", () => {
		const longText = "A".repeat(220);
		const longScope = `Line one\n${"B".repeat(200)}`;
		const emojiText = `${"😀".repeat(165)}`;
		const catalog = formatAspectCatalog([
			aspect(
				"invoice",
				"Factura",
				[{ name: "date", title: "Date", type: "date", description: emojiText }],
				{ description: longText, scopeNote: longScope },
			),
		]);
		const lines = catalog.split("\n");
		const aspectLine = lines.find((line) => line.startsWith("- invoice"));
		const propLine = lines.find((line) => line.startsWith("  - date"));
		expect(aspectLine).toBe(
			`- invoice (Factura) — ${"A".repeat(159)}… [scope: Line one ${"B".repeat(150)}…]`,
		);
		expect(propLine).toBe(`  - date: date — ${"😀".repeat(159)}…`);
	});

	it("normalizes aliases onto one line and caps them at 10 with a summary", () => {
		const manyAliases = Array.from({ length: 13 }, (_, i) => `  alias\n  ${i}  `);
		const catalog = formatAspectCatalog([
			aspect(
				"invoice",
				"Factura",
				[{ name: "date", title: "Date", type: "date", aliases: manyAliases }],
				{ aliases: manyAliases },
			),
		]);
		const expected =
			"[aliases: alias 0, alias 1, alias 2, alias 3, alias 4, alias 5, alias 6, alias 7, alias 8, alias 9, …3 more]";
		const lines = catalog.split("\n");
		expect(lines.find((l) => l.startsWith("- invoice"))).toBe(`- invoice (Factura) ${expected}`);
		expect(lines.find((l) => l.startsWith("  - date"))).toBe(`  - date: date ${expected}`);
	});

	it("says when there are no aspects", () => {
		expect(formatAspectCatalog([])).toContain("No aspects are defined.");
	});

	it("summarises long value lists and stays bounded for many aspects", () => {
		const values = Array.from({ length: 45 }, (_, i) => `V${i}`);
		const long = formatAspectCatalog([
			aspect("long", "Long", [{
				name: "code",
				title: "Code",
				type: "string",
				validationList: values,
			}]),
		]);
		expect(long).toContain('"V29", …15 more]');
		expect(long).not.toContain('"V30"');

		const many = Array.from({ length: 400 }, (_, i) =>
			aspect(`aspect-${i}`, `Aspect ${i}`, [
				{ name: "status", title: "Status", type: "string", validationList: ["A", "B", "C"] },
				{ name: "amount", title: "Amount", type: "number" },
			]));
		const catalog = formatAspectCatalog(many);
		expect(catalog.length).toBeLessThanOrEqual(12_100);
		expect(catalog).toMatch(/\(\d+ more aspects not listed\)$/);
	});

	it("keeps a typical tenant within about a thousand tokens", () => {
		const tenant = Array.from({ length: 12 }, (_, i) =>
			aspect(`aspect-${i}`, `Aspect ${i}`, [
				{ name: "status", title: "Estado", type: "string", validationList: ["Open", "Closed"] },
				{ name: "date", title: "Date", type: "date" },
				{ name: "amount", title: "Amount", type: "number" },
				{ name: "owner", title: "Owner", type: "string" },
			]));
		// Roughly four characters per token.
		expect(formatAspectCatalog(tenant).length / 4).toBeLessThan(1000);
	});

	it("shows extends and inherited properties with full defining key, origin, and refined marker", () => {
		const doc = aspect("document", "Documento", [
			{ name: "date", title: "Data", type: "date", required: true },
			{
				name: "status",
				title: "Estado",
				type: "string",
				validationList: ["draft", "final", "void"],
			},
		]);
		const inv = aspect(
			"invoice",
			"Factura",
			[{ name: "amount", title: "Valor", type: "number", required: true }],
			{
				extends: ["document"],
				refinements: { "document:status": { validationList: ["final", "void"] } },
			},
		);

		const catalog = formatAspectCatalog([doc, inv]);
		expect(catalog).toContain("- invoice (Factura) extends document");
		expect(catalog).toContain('  - amount "Valor": number (required)');
		expect(catalog).toContain(
			'  - document:date "Data": date (required, inherited from document)',
		);
		expect(catalog).toContain(
			'  - document:status "Estado": string ["final", "void"] (inherited from document, refined)',
		);
	});
});
