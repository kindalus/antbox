import { describe, it } from "bdd";
import { expect } from "expect";
import type { AspectData } from "domain/configuration/aspect_data.ts";
import { aspectWarnings } from "./aspect_warnings.ts";

function makeAspect(overrides: Partial<AspectData> = {}): AspectData {
	return {
		uuid: "invoice",
		title: "Factura",
		filters: [],
		properties: [],
		createdTime: "2026-01-01T00:00:00.000Z",
		modifiedTime: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

describe("aspectWarnings", () => {
	it("warns when an aspect has no description", () => {
		const aspect = makeAspect();
		expect(aspectWarnings(aspect, [aspect])).toEqual([
			"Aspect 'invoice' has no description; the RAG agent works better with one",
		]);
	});

	it("warns when an aspect description is blank whitespace", () => {
		const aspect = makeAspect({ description: "   " });
		expect(aspectWarnings(aspect, [aspect])).toEqual([
			"Aspect 'invoice' has no description; the RAG agent works better with one",
		]);
	});

	it("returns no warnings when an aspect has a description", () => {
		const aspect = makeAspect({ description: "Documento fiscal emitido pelo vendedor." });
		expect(aspectWarnings(aspect, [aspect])).toEqual([]);
	});

	it("warns when a property targets an unknown aspect", () => {
		const aspect = makeAspect({
			description: "Documento fiscal.",
			properties: [
				{ name: "process", title: "Processo", type: "uuid", target: "proces" },
			],
		});
		expect(aspectWarnings(aspect, [aspect])).toEqual([
			"Property 'invoice:process' targets unknown aspect 'proces'",
		]);
	});

	it("does not warn when a property targets a known aspect or itself", () => {
		const processAspect = makeAspect({
			uuid: "process",
			title: "Processo",
			description: "Proc.",
		});
		const invoice = makeAspect({
			description: "Documento fiscal.",
			properties: [
				{ name: "process", title: "Processo", type: "uuid", target: "process" },
				{ name: "related-inv", title: "Relacionada", type: "uuid", target: "invoice" },
			],
		});
		expect(aspectWarnings(invoice, [processAspect, invoice])).toEqual([]);
	});

	it("warns for each unknown aspect in a multi-target array", () => {
		const processAspect = makeAspect({
			uuid: "process",
			title: "Processo",
			description: "Proc.",
		});
		const invoice = makeAspect({
			description: "Documento fiscal.",
			properties: [
				{
					name: "docs",
					title: "Documentos",
					type: "array",
					arrayType: "uuid",
					target: ["process", "receipt", "missing-aspect"],
				},
			],
		});
		expect(aspectWarnings(invoice, [processAspect, invoice])).toEqual([
			"Property 'invoice:docs' targets unknown aspect 'receipt'",
			"Property 'invoice:docs' targets unknown aspect 'missing-aspect'",
		]);
	});
});
