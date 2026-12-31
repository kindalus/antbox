import type { NodeMetadata } from "domain/nodes/node_metadata.ts";
import { stringify as yamlStringify } from "yaml";

const PAGE_MARKER_LINE_REGEX = /^[ \t]*<!--\s*page:\s*\d+\s*-->[ \t]*$/;
export const DEFAULT_EMBEDDING_PAGE_MAX_CHARS = 6000;

export function toYamlMetadata(node: NodeMetadata): string {
	const filtered: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(node)) {
		if (value !== undefined && value !== null) {
			filtered[key] = value;
		}
	}

	return yamlStringify(filtered, { lineWidth: 0 }).trimEnd();
}

export function embeddingMarkdownBody(markdown: string): string {
	const frontmatter = markdown.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
	return (frontmatter ? markdown.slice(frontmatter[0].length) : markdown).trim();
}

export function toEmbeddingMarkdown(metadata: NodeMetadata, content = ""): string {
	const frontmatter = toYamlMetadata(metadata);
	const body = content.trim();

	if (!body) {
		return `---\n${frontmatter}\n---`;
	}

	return `---\n${frontmatter}\n---\n\n${body}`;
}

export function joinMarkdownPages(pages: readonly string[]): string {
	const nonEmpty: Array<{ pageNumber: number; text: string }> = [];
	for (let i = 0; i < pages.length; i++) {
		const trimmed = pages[i].trim();
		if (trimmed.length > 0) {
			nonEmpty.push({ pageNumber: i + 1, text: trimmed });
		}
	}

	if (nonEmpty.length === 0) return "";
	if (nonEmpty.length === 1) return nonEmpty[0].text;

	let out = nonEmpty[0].text;
	for (let i = 1; i < nonEmpty.length; i++) {
		out += `\n\n<!-- page: ${nonEmpty[i].pageNumber} -->\n\n${nonEmpty[i].text}`;
	}
	return out;
}

export function splitMarkdownPages(body: string): string[] {
	const normalized = body.replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");
	const pages: string[] = [];
	let current: string[] = [];

	for (const line of lines) {
		if (PAGE_MARKER_LINE_REGEX.test(line)) {
			const page = current.join("\n").trim();
			if (page.length > 0) {
				pages.push(page);
			}
			current = [];
		} else {
			current.push(line);
		}
	}

	const last = current.join("\n").trim();
	if (last.length > 0) {
		pages.push(last);
	}

	return pages;
}

export function stripPageMarkers(body: string): string {
	const normalized = body.replace(/\r\n?/g, "\n");
	const kept = normalized.split("\n").filter((line) => !PAGE_MARKER_LINE_REGEX.test(line));
	return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function chunkPageText(
	text: string,
	maxChars = DEFAULT_EMBEDDING_PAGE_MAX_CHARS,
): string[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	const limit = Math.max(1, Math.floor(maxChars));
	if (trimmed.length <= limit) return [trimmed];

	const normalized = trimmed.replace(/\r\n?/g, "\n");
	const blocks = splitIntoBlocks(normalized);
	const chunks: string[] = [];
	let current = "";

	const pushCurrent = () => {
		const clean = current.trim();
		if (clean.length > 0) chunks.push(clean);
		current = "";
	};

	for (const block of blocks) {
		const cleanBlock = block.trim();
		if (!cleanBlock) continue;

		if (cleanBlock.length <= limit) {
			if (!current) {
				current = cleanBlock;
			} else if (current.length + 2 + cleanBlock.length <= limit) {
				current += `\n\n${cleanBlock}`;
			} else {
				pushCurrent();
				current = cleanBlock;
			}
			continue;
		}

		// Oversized block: flush current and split by lines
		pushCurrent();
		const lines = cleanBlock.split("\n");
		let lineBuf = "";
		for (const line of lines) {
			if (line.length <= limit) {
				if (!lineBuf) {
					lineBuf = line;
				} else if (lineBuf.length + 1 + line.length <= limit) {
					lineBuf += `\n${line}`;
				} else {
					const cleanBuf = lineBuf.trim();
					if (cleanBuf) chunks.push(cleanBuf);
					lineBuf = line;
				}
				continue;
			}

			if (lineBuf.trim()) {
				chunks.push(lineBuf.trim());
				lineBuf = "";
			}
			for (const slice of splitLongLine(line, limit)) {
				chunks.push(slice);
			}
		}
		if (lineBuf.trim()) {
			chunks.push(lineBuf.trim());
		}
	}

	pushCurrent();
	return chunks;
}

function splitIntoBlocks(text: string): string[] {
	// Split at blank lines first, and keep headings attached to the start of a new block.
	const paragraphs = text.split(/\n{2,}/);
	const blocks: string[] = [];
	for (const para of paragraphs) {
		const lines = para.split("\n");
		let buf: string[] = [];
		for (const line of lines) {
			if (/^#{1,6}\s/.test(line) && buf.length > 0) {
				blocks.push(buf.join("\n"));
				buf = [line];
			} else {
				buf.push(line);
			}
		}
		if (buf.length > 0) {
			blocks.push(buf.join("\n"));
		}
	}
	return blocks;
}

function splitLongLine(line: string, maxChars: number): string[] {
	const chunks: string[] = [];
	let rest = line.trim();
	while (rest.length > maxChars) {
		// Prefer breaking on whitespace before maxChars
		let cut = rest.lastIndexOf(" ", maxChars);
		if (cut <= 0) {
			cut = maxChars;
			// Do not split a UTF-16 surrogate pair
			const code = rest.charCodeAt(cut - 1);
			if (code >= 0xd800 && code <= 0xdbff && cut > 1) {
				cut -= 1;
			}
		}
		const head = rest.slice(0, cut).trim();
		if (head.length > 0) chunks.push(head);
		rest = rest.slice(cut).trimStart();
	}
	if (rest.length > 0) chunks.push(rest);
	return chunks;
}

export function toPageEmbeddingTexts(
	metadata: NodeMetadata,
	body: string,
	maxChars = DEFAULT_EMBEDDING_PAGE_MAX_CHARS,
): string[] {
	const trimmedBody = body.trim();
	if (!trimmedBody) {
		return [toEmbeddingMarkdown(metadata, "")];
	}

	const pages = splitMarkdownPages(trimmedBody);
	if (pages.length === 0) {
		return [toEmbeddingMarkdown(metadata, "")];
	}

	const result: string[] = [];
	for (const page of pages) {
		for (const chunk of chunkPageText(page, maxChars)) {
			result.push(toEmbeddingMarkdown(metadata, chunk));
		}
	}

	return result.length > 0 ? result : [toEmbeddingMarkdown(metadata, "")];
}
