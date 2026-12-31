import { describe, it } from "bdd";
import { expect } from "expect";
import { PlainTextConverter } from "./plain_text_converter.ts";

describe("PlainTextConverter", () => {
	const converter = new PlainTextConverter();

	it("supports text/plain and text/markdown (with charset parameters)", () => {
		expect(converter.supports("text/plain")).toBe(true);
		expect(converter.supports("text/plain; charset=utf-8")).toBe(true);
		expect(converter.supports("text/markdown")).toBe(true);
		expect(converter.supports("application/json")).toBe(false);
	});

	it("decodes UTF-8, strips BOM, and normalizes CRLF/CR line endings", async () => {
		const file = new File(["\uFEFFLinha 1\r\nLinha 2 — olá\rLinha 3"], "notes.txt", {
			type: "text/plain",
		});

		const result = await converter.convert(file);
		expect(result.isRight()).toBe(true);
		if (result.isRight()) {
			expect(result.value).toEqual({ text: "Linha 1\nLinha 2 — olá\nLinha 3" });
		}
	});
});
