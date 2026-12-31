import { describe, it } from "bdd";
import { expect } from "expect";
import { parse as parseYaml } from "yaml";
import type { NodeMetadata } from "domain/nodes/node_metadata.ts";
import {
	chunkPageText,
	embeddingMarkdownBody,
	joinMarkdownPages,
	splitMarkdownPages,
	stripPageMarkers,
	toEmbeddingMarkdown,
	toPageEmbeddingTexts,
	toYamlMetadata,
} from "./node_markdown.ts";

const metadata: NodeMetadata = {
	uuid: "node-1",
	fid: "node-one",
	title: "Node One",
	description: undefined,
	mimetype: "text/plain",
	parent: "root",
	createdTime: "2026-01-01T00:00:00.000Z",
	modifiedTime: "2026-01-02T00:00:00.000Z",
	owner: "owner@example.com",
	locked: false,
	size: 0,
	tags: [],
};

describe("node markdown", () => {
	it("omits nullish metadata and preserves false, zero, and empty arrays", () => {
		const withNull = {
			...metadata,
			cdnUrl: null,
		} as unknown as NodeMetadata;

		const parsed = parseYaml(toYamlMetadata(withNull)) as Record<string, unknown>;

		expect(parsed.description).toBeUndefined();
		expect(parsed.cdnUrl).toBeUndefined();
		expect(parsed.locked).toBe(false);
		expect(parsed.size).toBe(0);
		expect(parsed.tags).toEqual([]);
	});

	it("wraps metadata in frontmatter without an empty body", () => {
		const yaml = toYamlMetadata(metadata);

		const result = toEmbeddingMarkdown(metadata);

		expect(result).toBe(`---\n${yaml}\n---`);
		expect(result.endsWith("\n\n")).toBe(false);
	});

	it("trims and separates body content from frontmatter", () => {
		const yaml = toYamlMetadata(metadata);

		const result = toEmbeddingMarkdown(metadata, "  First line\nSecond line  \n");

		expect(result).toBe(`---\n${yaml}\n---\n\nFirst line\nSecond line`);
	});

	it("extracts the stored body without truncating body delimiters", () => {
		const markdown = toEmbeddingMarkdown(metadata, "First section\n\n---\n\nSecond section");

		expect(embeddingMarkdownBody(markdown)).toBe(
			"First section\n\n---\n\nSecond section",
		);
	});

	it("returns an empty body for metadata-only markdown", () => {
		expect(embeddingMarkdownBody(toEmbeddingMarkdown(metadata))).toBe("");
	});

	it("joins and splits markdown pages with <!-- page: N --> markers", () => {
		expect(joinMarkdownPages([])).toBe("");
		expect(joinMarkdownPages(["   ", "\n"])).toBe("");
		expect(joinMarkdownPages(["  Only page  "])).toBe("Only page");
		expect(joinMarkdownPages(["Page one", "  Page two  ", "Page three"])).toBe(
			"Page one\n\n<!-- page: 2 -->\n\nPage two\n\n<!-- page: 3 -->\n\nPage three",
		);
		expect(joinMarkdownPages(["Page one", "", "Page three"])).toBe(
			"Page one\n\n<!-- page: 3 -->\n\nPage three",
		);

		const joined = joinMarkdownPages(["First\n\n---\n\nSection", "Second page"]);
		expect(splitMarkdownPages(joined)).toEqual(["First\n\n---\n\nSection", "Second page"]);
		expect(splitMarkdownPages("Inline <!-- page: 2 --> stays in page 1")).toEqual([
			"Inline <!-- page: 2 --> stays in page 1",
		]);
		expect(splitMarkdownPages("  <!-- page: 2 -->  \n\nOnly content")).toEqual(["Only content"]);
	});

	it("strips page markers cleanly for full-text search bodies", () => {
		const paged = joinMarkdownPages(["Alpha content", "Beta content", "Gamma content"]);
		expect(stripPageMarkers(paged)).toBe("Alpha content\n\nBeta content\n\nGamma content");
	});

	it("chunks oversized pages respecting headings, paragraphs, lines, and maxChars", () => {
		expect(chunkPageText("   ", 100)).toEqual([]);
		expect(chunkPageText("short text", 100)).toEqual(["short text"]);

		const doc =
			"# Intro\nPara 1 text.\n\n## Section A\nPara 2 text.\n\n## Section B\nPara 3 text.";
		const chunks = chunkPageText(doc, 35);
		expect(chunks.length).toBeGreaterThanOrEqual(3);
		for (const chunk of chunks) {
			expect(chunk.length).toBeLessThanOrEqual(35);
		}
		expect(chunks.join("\n")).toContain("# Intro");
		expect(chunks.join("\n")).toContain("## Section B");

		// Very long single line without spaces
		const longWord = "a".repeat(120);
		const sliced = chunkPageText(longWord, 50);
		expect(sliced).toEqual(["a".repeat(50), "a".repeat(50), "a".repeat(20)]);
	});

	it("builds one metadata-wrapped embedding text per page/chunk and falls back to metadata-only for empty bodies", () => {
		expect(toPageEmbeddingTexts(metadata, "")).toEqual([toEmbeddingMarkdown(metadata, "")]);
		expect(toPageEmbeddingTexts(metadata, "   \n  ")).toEqual([
			toEmbeddingMarkdown(metadata, ""),
		]);

		const paged = joinMarkdownPages(["Page 1 text", "Page 2 text"]);
		const texts = toPageEmbeddingTexts(metadata, paged);
		expect(texts).toEqual([
			toEmbeddingMarkdown(metadata, "Page 1 text"),
			toEmbeddingMarkdown(metadata, "Page 2 text"),
		]);

		// Subdivides oversized pages into multiple metadata-wrapped chunks
		const bigPage = `${"word ".repeat(30)}\n\n${"more ".repeat(30)}`;
		const chunked = toPageEmbeddingTexts(metadata, bigPage, 160);
		expect(chunked.length).toBeGreaterThanOrEqual(2);
		for (const entry of chunked) {
			expect(entry.startsWith("---\n")).toBe(true);
			expect(entry).toContain("title: Node One");
		}
	});
});
