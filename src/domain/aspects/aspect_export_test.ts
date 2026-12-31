import fs from "node:fs/promises";
import { describe, it } from "bdd";
import { expect } from "expect";
import type { AspectData } from "domain/configuration/aspect_data.ts";
import { AspectHierarchySnapshot } from "./aspect_hierarchy.ts";
import {
	escapeTurtleString,
	exportAspectsAsOwl,
	exportAspectsAsShacl,
	validateBaseIri,
} from "./aspect_export.ts";

const NOW = "2026-01-01T00:00:00.000Z";

function sampleAspects(): AspectData[] {
	return [
		{
			uuid: "invoice",
			title: "Factura",
			description: "Documento fiscal emitido a um cliente.",
			scopeNote: "Exclui proformas.",
			aliases: ["fatura", "factura comercial"],
			labels: { en: "Invoice" },
			extends: ["document", "taxable"],
			refinements: {
				"document:status": { required: true, validationList: ["issued", "paid"] },
				"document:code": { validationRegex: "^FT-[0-9]{4}$" },
			},
			filters: [["mimetype", "==", "application/pdf"]],
			locations: ["/Facturas/"],
			locationPolicy: "create-if-missing",
			properties: [
				{
					name: "amount",
					title: "Valor",
					description: "Total amount.",
					type: "number",
					required: true,
				},
				{ name: "paid", title: "Pago", type: "boolean" },
				{
					name: "customer",
					title: "Cliente",
					type: "uuid",
					target: "client",
					required: true,
				},
				{
					name: "counterparties",
					title: "Contrapartes",
					type: "array",
					arrayType: "uuid",
					target: ["client", "supplier"],
					minItems: 1,
					maxItems: 3,
				},
			],
			createdTime: NOW,
			modifiedTime: NOW,
		},
		{
			uuid: "document",
			title: "Documento",
			description: "Base document.",
			labels: { pt: "Documento", en: "Document" },
			filters: [],
			properties: [
				{ name: "date", title: "Data", type: "date", required: true },
				{
					name: "status",
					title: "Estado",
					type: "string",
					validationList: ["draft", "issued", "paid"],
				},
				{ name: "code", title: "Código", type: "string", validationRegex: "^[A-Z0-9-]+$" },
				{
					name: "tags",
					title: "Etiquetas",
					type: "array",
					arrayType: "string",
					minItems: 1,
					maxItems: 5,
				},
				{ name: "related", title: "Relacionado", type: "uuid" },
				{ name: "metadata", title: "Metadados", type: "object" },
			],
			createdTime: NOW,
			modifiedTime: NOW,
		},
		{
			uuid: "taxable",
			title: "Tributável",
			description: "Taxable record.",
			filters: [],
			properties: [{ name: "tax-rate", title: "Taxa", type: "number" }],
			createdTime: NOW,
			modifiedTime: NOW,
		},
		{
			uuid: "supplier",
			title: "Fornecedor",
			description: "Supplier entity.",
			filters: [],
			properties: [{ name: "tax-id", title: "NIF", type: "string" }],
			createdTime: NOW,
			modifiedTime: NOW,
		},
		{
			uuid: "client",
			title: "Cliente",
			description: "Customer entity.",
			labels: { en: "Client" },
			filters: [],
			properties: [{ name: "name", title: "Nome", type: "string", required: true }],
			createdTime: NOW,
			modifiedTime: NOW,
		},
	];
}

describe("aspect_export", () => {
	it("matches golden OWL Turtle output deterministically", async () => {
		const snapshot = new AspectHierarchySnapshot(sampleAspects());
		const expected = await fs.readFile(
			new URL("./testdata/expected_owl.ttl", import.meta.url),
			"utf-8",
		);
		expect(exportAspectsAsOwl(snapshot)).toBe(expected);
	});

	it("matches golden SHACL Turtle output deterministically", async () => {
		const snapshot = new AspectHierarchySnapshot(sampleAspects());
		const expected = await fs.readFile(
			new URL("./testdata/expected_shacl.ttl", import.meta.url),
			"utf-8",
		);
		expect(exportAspectsAsShacl(snapshot)).toBe(expected);
	});

	it("overrides IRI prefixes when baseIri is provided and validates bad baseIri values", () => {
		const snapshot = new AspectHierarchySnapshot(sampleAspects());

		const owl = exportAspectsAsOwl(snapshot, { baseIri: "https://example.org/onto/" });
		expect(owl).toContain("<https://example.org/onto/aspect/invoice> a owl:Class ;");
		expect(owl).toContain(
			"<https://example.org/onto/property/invoice/customer> a owl:ObjectProperty ;",
		);
		expect(owl).toContain("rdfs:range <https://example.org/onto/aspect/client>");

		const shacl = exportAspectsAsShacl(snapshot, { baseIri: "https://example.org/onto" });
		expect(shacl).toContain("<https://example.org/onto/shape/invoice> a sh:NodeShape ;");
		expect(shacl).toContain("sh:targetClass <https://example.org/onto/aspect/invoice>");
		expect(shacl).toContain("sh:path <https://example.org/onto/property/document/date>");

		expect(validateBaseIri("https://example.org/onto/")).toBeUndefined();
		expect(validateBaseIri("urn:custom:")).toBeUndefined();
		expect(validateBaseIri("not-a-uri")).toBeDefined();
		expect(validateBaseIri("https://example.org/bad space/")).toBeDefined();
		expect(validateBaseIri("https://example.org/bad<iri>")).toBeDefined();
	});

	it("escapes quotes, backslashes, newlines, tabs, and control characters in Turtle literals", () => {
		expect(escapeTurtleString('He said "hi" \\\n\r\t\x01')).toBe(
			'He said \\"hi\\" \\\\\\n\\r\\t\\u0001',
		);

		const tricky: AspectData = {
			uuid: "tricky-doc",
			title: 'Doc "Quoted" \\ Path',
			description: "Line 1\nLine 2\tTabbed",
			filters: [],
			properties: [
				{
					name: "pattern-prop",
					title: "Pattern",
					type: "string",
					validationRegex: '^\\d+\\s+"ok"$',
				},
			],
			createdTime: NOW,
			modifiedTime: NOW,
		};
		const snapshot = new AspectHierarchySnapshot([tricky]);
		const owl = exportAspectsAsOwl(snapshot);
		const shacl = exportAspectsAsShacl(snapshot);

		expect(owl).toContain('rdfs:label "Doc \\"Quoted\\" \\\\ Path" ;');
		expect(owl).toContain('rdfs:comment "Line 1\\nLine 2\\tTabbed" .');
		expect(shacl).toContain('sh:pattern "^\\\\d+\\\\s+\\"ok\\"$"');
	});
});
