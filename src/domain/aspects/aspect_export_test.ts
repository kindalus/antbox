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
		expect(owl).toContain("<https://example.org/onto/> a owl:Ontology .");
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
		expect(validateBaseIri("https://example.org/\x00")).toBeDefined();
		expect(validateBaseIri("https://example.org/\x01bad")).toBeDefined();
		expect(validateBaseIri("https://example.org/\x1f")).toBeDefined();
		expect(validateBaseIri("https://example.org/\n")).toBeDefined();
	});

	it("emits minimal owl:Class stubs for referenced unexported aspects in draft OWL exports", () => {
		const snapshot = new AspectHierarchySnapshot(sampleAspects());
		const owl = exportAspectsAsOwl(snapshot, { onlyUuids: ["invoice"] });

		expect(owl).toContain("<urn:antbox:aspect:invoice> a owl:Class ;");
		expect(owl).toContain(
			'<urn:antbox:aspect:client> a owl:Class ;\n\trdfs:label "Cliente" , "Client"@en .',
		);
		expect(owl).toContain(
			'<urn:antbox:aspect:document> a owl:Class ;\n\trdfs:label "Documento" , "Document"@en , "Documento"@pt .',
		);
		expect(owl).toContain(
			'<urn:antbox:aspect:supplier> a owl:Class ;\n\trdfs:label "Fornecedor" .',
		);
		expect(owl).toContain(
			'<urn:antbox:aspect:taxable> a owl:Class ;\n\trdfs:label "Tributável" .',
		);
		// Properties of unexported aspects are not exported
		expect(owl).not.toContain("<urn:antbox:property:document/date>");
	});

	it("emits Turtle warning comments for JS-only regex syntax in SHACL shapes", () => {
		const aspect: AspectData = {
			uuid: "regex-doc",
			title: "Regex Doc",
			filters: [],
			properties: [
				{ name: "named", title: "Named", type: "string", validationRegex: "^(?<y>\\d{4})$" },
				{ name: "lookahead", title: "Lookahead", type: "string", validationRegex: "^(?=A).+$" },
				{ name: "boundary", title: "Boundary", type: "string", validationRegex: "\\bFT\\b" },
				{ name: "unicode", title: "Unicode", type: "string", validationRegex: "^\\p{L}+$" },
				{ name: "portable", title: "Portable", type: "string", validationRegex: "^[A-Z]+$" },
			],
			createdTime: NOW,
			modifiedTime: NOW,
		};
		const snapshot = new AspectHierarchySnapshot([aspect]);
		const shacl = exportAspectsAsShacl(snapshot);

		expect(shacl).toContain(
			[
				"# warning: JS-only regex syntax in regex-doc:named",
				"# warning: JS-only regex syntax in regex-doc:lookahead",
				"# warning: JS-only regex syntax in regex-doc:boundary",
				"# warning: JS-only regex syntax in regex-doc:unicode",
				"<urn:antbox:shape:regex-doc> a sh:NodeShape ;",
			].join("\n"),
		);
		expect(shacl).not.toContain("regex-doc:portable");
	});

	it("emits sh:nodeKind sh:IRI and omits sh:in on uuid object properties", () => {
		const aspect: AspectData = {
			uuid: "ref-doc",
			title: "Ref Doc",
			filters: [],
			properties: [
				{
					name: "owner-node",
					title: "Owner Node",
					type: "uuid",
					target: "client",
					validationList: ["client-1", "client-2"],
				},
			],
			createdTime: NOW,
			modifiedTime: NOW,
		};
		const snapshot = new AspectHierarchySnapshot([aspect]);
		const shacl = exportAspectsAsShacl(snapshot);

		expect(shacl).toContain("sh:nodeKind sh:IRI ;");
		expect(shacl).toContain("sh:class <urn:antbox:aspect:client> ;");
		expect(shacl).not.toContain("sh:in");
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

	it("exports aspects with $uuid= anchored locations cleanly as OWL and SHACL", () => {
		const anchored: AspectData = {
			uuid: "import-doc",
			title: "Import Document",
			description: "Document filed inside its process folder.",
			locations: ["$uuid={import-doc:process}/Lotes/", "/Importações/Por classificar/"],
			locationPolicy: "create-if-missing",
			filters: [],
			properties: [
				{
					name: "process",
					title: "Process",
					type: "uuid",
					target: "import-process",
					required: true,
				},
			],
			createdTime: NOW,
			modifiedTime: NOW,
		};
		const snapshot = new AspectHierarchySnapshot([anchored]);
		const owl = exportAspectsAsOwl(snapshot);
		const shacl = exportAspectsAsShacl(snapshot);

		expect(owl).toContain("<urn:antbox:aspect:import-doc> a owl:Class ;");
		expect(shacl).toContain("a sh:NodeShape ;");
		expect(shacl).toContain("sh:targetClass <urn:antbox:aspect:import-doc> ;");
		expect(owl).not.toContain("$uuid=");
		expect(shacl).not.toContain("$uuid=");
	});
});
