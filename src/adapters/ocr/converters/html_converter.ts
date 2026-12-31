import { JSDOM } from "jsdom";
import { AntboxError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import {
	type ConversionResult,
	formatGfmTable,
	type MarkdownConverter,
	normalizeBaseMimetype,
} from "./markdown_converter.ts";

const STRIPPED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

export class HtmlConverter implements MarkdownConverter {
	supports(mimetype: string): boolean {
		return normalizeBaseMimetype(mimetype) === "text/html";
	}

	async convert(file: File): Promise<Either<AntboxError, ConversionResult>> {
		try {
			const bytes = await file.arrayBuffer();
			const html = new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
			const dom = new JSDOM(html);
			const root = dom.window.document.body ?? dom.window.document.documentElement;
			if (!root) {
				return right({ text: "" });
			}

			for (const selector of ["script", "style", "noscript", "template"]) {
				for (const node of Array.from(root.querySelectorAll(selector))) {
					node.remove();
				}
			}

			const blocks = renderChildrenAsBlocks(root, 0);
			const text = blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
			return right({ text });
		} catch (error) {
			return left(
				new AntboxError(
					"HtmlConversionError",
					`Failed to convert HTML file ${file.name}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				),
			);
		}
	}
}

const NODE_TYPE_ELEMENT = 1;
const NODE_TYPE_TEXT = 3;

function renderChildrenAsBlocks(parent: Element, listDepth: number): string[] {
	const blocks: string[] = [];
	let inlineBuf = "";

	const flushInline = () => {
		const cleaned = normalizeInlineWhitespace(inlineBuf);
		if (cleaned.length > 0) blocks.push(cleaned);
		inlineBuf = "";
	};

	for (const child of Array.from(parent.childNodes)) {
		if (child.nodeType === NODE_TYPE_TEXT) {
			inlineBuf += child.textContent ?? "";
			continue;
		}
		if (child.nodeType !== NODE_TYPE_ELEMENT) continue;

		const el = child as Element;
		const tag = el.tagName.toUpperCase();
		if (STRIPPED_TAGS.has(tag)) continue;

		if (isBlockTag(tag)) {
			flushInline();
			const block = renderBlockElement(el, listDepth);
			if (block.length > 0) blocks.push(block);
		} else {
			inlineBuf += renderInlineNode(el);
		}
	}

	flushInline();
	return blocks;
}

function isBlockTag(tag: string): boolean {
	return (
		/^H[1-6]$/.test(tag) ||
		tag === "P" ||
		tag === "DIV" ||
		tag === "SECTION" ||
		tag === "ARTICLE" ||
		tag === "MAIN" ||
		tag === "HEADER" ||
		tag === "FOOTER" ||
		tag === "NAV" ||
		tag === "ASIDE" ||
		tag === "PRE" ||
		tag === "BLOCKQUOTE" ||
		tag === "UL" ||
		tag === "OL" ||
		tag === "TABLE" ||
		tag === "HR"
	);
}

function renderBlockElement(el: Element, listDepth: number): string {
	const tag = el.tagName.toUpperCase();

	if (/^H[1-6]$/.test(tag)) {
		const level = Number(tag[1]);
		const content = normalizeInlineWhitespace(renderInlineChildren(el));
		return content ? `${"#".repeat(level)} ${content}` : "";
	}

	if (tag === "HR") {
		return "---";
	}

	if (tag === "PRE") {
		const codeEl = el.querySelector("code");
		const raw = (codeEl ?? el).textContent ?? "";
		const normalized = raw.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "");
		if (!normalized) return "";
		const langMatch = (codeEl?.getAttribute("class") ?? "").match(/\blanguage-([a-zA-Z0-9_-]+)/);
		const lang = langMatch?.[1] ?? "";
		const fence = backtickFenceFor(normalized);
		return `${fence}${lang}\n${normalized}\n${fence}`;
	}

	if (tag === "BLOCKQUOTE") {
		const inner = renderChildrenAsBlocks(el, listDepth).join("\n\n");
		if (!inner) return "";
		return inner.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
	}

	if (tag === "UL" || tag === "OL") {
		return renderList(el, tag === "OL", listDepth);
	}

	if (tag === "TABLE") {
		return renderTable(el);
	}

	if (tag === "P") {
		return normalizeInlineWhitespace(renderInlineChildren(el));
	}

	return renderChildrenAsBlocks(el, listDepth).join("\n\n");
}

function renderList(listEl: Element, ordered: boolean, depth: number): string {
	const lines: string[] = [];
	const indent = "  ".repeat(depth);
	let index = 1;

	for (const child of Array.from(listEl.children)) {
		if (child.tagName.toUpperCase() !== "LI") continue;
		const marker = ordered ? `${index}.` : "-";
		index += 1;

		const nestedLists: string[] = [];
		let inlineText = "";
		for (const liChild of Array.from(child.childNodes)) {
			if (liChild.nodeType === NODE_TYPE_ELEMENT) {
				const liEl = liChild as Element;
				const liTag = liEl.tagName.toUpperCase();
				if (liTag === "UL" || liTag === "OL") {
					const renderedNested = renderList(liEl, liTag === "OL", depth + 1);
					if (renderedNested) nestedLists.push(renderedNested);
					continue;
				}
			}
			inlineText += renderInlineNode(liChild);
		}

		const itemText = normalizeInlineWhitespace(inlineText);
		if (itemText) {
			lines.push(`${indent}${marker} ${itemText}`);
		} else if (nestedLists.length > 0) {
			lines.push(`${indent}${marker}`);
		}
		for (const nested of nestedLists) {
			lines.push(nested);
		}
	}

	return lines.join("\n");
}

function renderTable(tableEl: Element): string {
	const rows: string[][] = [];
	for (const tr of Array.from(tableEl.querySelectorAll("tr"))) {
		if (tr.closest("table") !== tableEl) continue;
		const cells: string[] = [];
		for (const cell of Array.from(tr.children)) {
			const cellTag = cell.tagName.toUpperCase();
			if (cellTag !== "TH" && cellTag !== "TD") continue;
			cells.push(normalizeInlineWhitespace(renderInlineChildren(cell)));
		}
		if (cells.length > 0) {
			rows.push(cells);
		}
	}
	return formatGfmTable(rows);
}

function renderInlineChildren(el: Element): string {
	let out = "";
	for (const child of Array.from(el.childNodes)) {
		out += renderInlineNode(child);
	}
	return out;
}

function renderInlineNode(node: ChildNode): string {
	if (node.nodeType === NODE_TYPE_TEXT) {
		return node.textContent ?? "";
	}
	if (node.nodeType !== NODE_TYPE_ELEMENT) return "";

	const el = node as Element;
	const tag = el.tagName.toUpperCase();
	if (STRIPPED_TAGS.has(tag)) return "";

	if (tag === "BR") return "\n";

	if (tag === "STRONG" || tag === "B") {
		const inner = normalizeInlineWhitespace(renderInlineChildren(el));
		return inner ? `**${inner}**` : "";
	}

	if (tag === "EM" || tag === "I") {
		const inner = normalizeInlineWhitespace(renderInlineChildren(el));
		return inner ? `*${inner}*` : "";
	}

	if (tag === "CODE") {
		const raw = (el.textContent ?? "").replace(/\r\n?/g, "\n").trim();
		if (!raw) return "";
		const ticks = inlineBackticksFor(raw);
		const pad = raw.startsWith("`") || raw.endsWith("`") ? " " : "";
		return `${ticks}${pad}${raw}${pad}${ticks}`;
	}

	if (tag === "A") {
		const label = normalizeInlineWhitespace(renderInlineChildren(el));
		const href = (el.getAttribute("href") ?? "").trim();
		if (!href || href.toLowerCase().startsWith("javascript:")) {
			return label;
		}
		return `[${label || href}](${href})`;
	}

	return renderInlineChildren(el);
}

function normalizeInlineWhitespace(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function backtickFenceFor(content: string): string {
	let maxRun = 0;
	let run = 0;
	for (const ch of content) {
		if (ch === "`") {
			run += 1;
			if (run > maxRun) maxRun = run;
		} else {
			run = 0;
		}
	}
	return "`".repeat(Math.max(3, maxRun + 1));
}

function inlineBackticksFor(content: string): string {
	let maxRun = 0;
	let run = 0;
	for (const ch of content) {
		if (ch === "`") {
			run += 1;
			if (run > maxRun) maxRun = run;
		} else {
			run = 0;
		}
	}
	return "`".repeat(maxRun + 1);
}
