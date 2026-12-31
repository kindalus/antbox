import { describe, it } from "bdd";
import { expect } from "expect";
import { CodeBlockConverter } from "./code_block_converter.ts";

describe("CodeBlockConverter", () => {
	const converter = new CodeBlockConverter();

	it("supports json, yaml, and xml mimetypes", () => {
		for (
			const mime of [
				"application/json",
				"text/json",
				"application/yaml",
				"text/yaml",
				"application/x-yaml",
				"application/xml",
				"text/xml",
			]
		) {
			expect(converter.supports(mime)).toBe(true);
		}
		expect(converter.supports("text/plain")).toBe(false);
	});

	it("wraps json, yaml, and xml verbatim in fenced code blocks", async () => {
		const jsonFile = new File(['{\n  "id": 42\n}\n'], "data.json", {
			type: "application/json",
		});
		const jsonRes = await converter.convert(jsonFile);
		expect(jsonRes.isRight()).toBe(true);
		if (jsonRes.isRight()) {
			expect(jsonRes.value.text).toBe('```json\n{\n  "id": 42\n}\n```');
		}

		const yamlFile = new File(["name: antbox\nversion: 2\n"], "config.yaml", {
			type: "application/yaml",
		});
		const yamlRes = await converter.convert(yamlFile);
		expect(yamlRes.isRight()).toBe(true);
		if (yamlRes.isRight()) {
			expect(yamlRes.value.text).toBe("```yaml\nname: antbox\nversion: 2\n```");
		}

		const xmlFile = new File(["<doc><title>Hello</title></doc>"], "doc.xml", {
			type: "application/xml",
		});
		const xmlRes = await converter.convert(xmlFile);
		expect(xmlRes.isRight()).toBe(true);
		if (xmlRes.isRight()) {
			expect(xmlRes.value.text).toBe("```xml\n<doc><title>Hello</title></doc>\n```");
		}
	});

	it("escapes code fences dynamically when content contains backtick runs", async () => {
		const payload = JSON.stringify({ snippet: "```ts\nconst x = 1;\n````" }, null, 2);
		const file = new File([payload], "tricky.json", { type: "application/json" });

		const res = await converter.convert(file);
		expect(res.isRight()).toBe(true);
		if (res.isRight()) {
			expect(res.value.text.startsWith("`````json\n")).toBe(true);
			expect(res.value.text.endsWith("\n`````")).toBe(true);
			expect(res.value.text).toContain(payload);
		}
	});

	it("returns empty text for blank files", async () => {
		const file = new File(["   \n\t "], "empty.yaml", { type: "text/yaml" });
		const res = await converter.convert(file);
		expect(res.isRight()).toBe(true);
		if (res.isRight()) {
			expect(res.value.text).toBe("");
		}
	});
});
