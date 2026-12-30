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
});
