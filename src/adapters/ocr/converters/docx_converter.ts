import { unzipSync } from "fflate";
import { JSDOM } from "jsdom";
import { joinMarkdownPages } from "application/nodes/node_markdown.ts";
import { AntboxError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import {
	type ConversionResult,
	formatGfmTable,
	type MarkdownConverter,
	normalizeBaseMimetype,
} from "./markdown_converter.ts";

const DOCX_MIMETYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const ORDERED_NUM_FORMATS = new Set([
	"decimal",
	"lowerLetter",
	"upperLetter",
	"lowerRoman",
	"upperRoman",
	"ordinal",
	"decimalZero",
]);

interface DocxContext {
	readonly relationships: ReadonlyMap<string, string>;
	readonly listFormats: ReadonlyMap<string, string>; // key: `${numId}:${ilvl}` -> numFmt
	readonly listCounters: Map<string, number>;
}

export class DocxConverter implements MarkdownConverter {
	supports(mimetype: string): boolean {
		return normalizeBaseMimetype(mimetype) === DOCX_MIMETYPE;
	}

	async convert(file: File): Promise<Either<AntboxError, ConversionResult>> {
		try {
			const bytes = new Uint8Array(await file.arrayBuffer());
			const archive = unzipSync(bytes);
			const documentXml = decodeZipEntry(archive, "word/document.xml");
			if (!documentXml) {
				return left(
					new AntboxError(
						"DocxConversionError",
						`DOCX ${file.name} is missing word/document.xml`,
					),
				);
			}

			const relsXml = decodeZipEntry(archive, "word/_rels/document.xml.rels");
			const numberingXml = decodeZipEntry(archive, "word/numbering.xml");

			const ctx: DocxContext = {
				relationships: relsXml ? parseRelationships(relsXml) : new Map(),
				listFormats: numberingXml ? parseNumberingFormats(numberingXml) : new Map(),
				listCounters: new Map(),
			};

			const doc = parseXml(documentXml);
			const body = findFirstLocal(doc.documentElement, "body");
			if (!body) {
				return right({ text: "" });
			}

			const pages: string[][] = [[]];
			const currentPage = () => pages[pages.length - 1];
			const startNewPage = () => {
				if (currentPage().length > 0) {
					pages.push([]);
				}
			};

			for (const child of Array.from(body.childNodes)) {
				if (child.nodeType !== 1) continue;
				const el = child as Element;
				const name = localNameOf(el);

				if (name === "p") {
					if (hasPageBreakBefore(el)) {
						startNewPage();
					}
					const segments = renderParagraphSegments(el, ctx);
					for (let i = 0; i < segments.length; i++) {
						if (i > 0) startNewPage();
						if (segments[i].length > 0) {
							currentPage().push(segments[i]);
						}
					}
				} else if (name === "tbl") {
					ctx.listCounters.clear();
					const table = renderDocxTable(el, ctx);
					if (table.length > 0) {
						currentPage().push(table);
					}
				}
			}

			const pageStrings = pages.map((blocks) => blocks.join("\n\n").trim());
			return right({ text: joinMarkdownPages(pageStrings) });
		} catch (error) {
			return left(
				new AntboxError(
					"DocxConversionError",
					`Failed to convert DOCX ${file.name}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				),
			);
		}
	}
}

function decodeZipEntry(archive: Record<string, Uint8Array>, path: string): string | undefined {
	const direct = archive[path];
	if (direct) return new TextDecoder("utf-8").decode(direct);
	const lower = path.toLowerCase();
	for (const [key, value] of Object.entries(archive)) {
		if (key.toLowerCase() === lower) {
			return new TextDecoder("utf-8").decode(value);
		}
	}
	return undefined;
}

function parseXml(xml: string): Document {
	const dom = new JSDOM(xml, { contentType: "text/xml" });
	return dom.window.document;
}

function localNameOf(el: Element): string {
	const name = el.localName ?? el.nodeName;
	const colon = name.indexOf(":");
	return colon >= 0 ? name.slice(colon + 1) : name;
}

function findFirstLocal(parent: Element | null, localName: string): Element | undefined {
	if (!parent) return undefined;
	for (const child of Array.from(parent.childNodes)) {
		if (child.nodeType === 1 && localNameOf(child as Element) === localName) {
			return child as Element;
		}
	}
	return undefined;
}

function findAllLocal(parent: Element, localName: string): Element[] {
	const out: Element[] = [];
	for (const child of Array.from(parent.childNodes)) {
		if (child.nodeType === 1 && localNameOf(child as Element) === localName) {
			out.push(child as Element);
		}
	}
	return out;
}

function attrLocal(el: Element, localName: string): string | undefined {
	for (const attr of Array.from(el.attributes)) {
		const name = attr.localName ?? attr.name;
		const colon = name.indexOf(":");
		const clean = colon >= 0 ? name.slice(colon + 1) : name;
		if (clean === localName) return attr.value;
	}
	return undefined;
}

function parseRelationships(xml: string): Map<string, string> {
	const map = new Map<string, string>();
	const doc = parseXml(xml);
	for (const rel of findAllLocal(doc.documentElement, "Relationship")) {
		const id = attrLocal(rel, "Id");
		const target = attrLocal(rel, "Target");
		if (id && target) {
			map.set(id, target);
		}
	}
	return map;
}

function parseNumberingFormats(xml: string): Map<string, string> {
	const doc = parseXml(xml);
	const abstractFormats = new Map<string, Map<string, string>>();
	for (const abs of findAllLocal(doc.documentElement, "abstractNum")) {
		const absId = attrLocal(abs, "abstractNumId");
		if (!absId) continue;
		const levels = new Map<string, string>();
		for (const lvl of findAllLocal(abs, "lvl")) {
			const ilvl = attrLocal(lvl, "ilvl") ?? "0";
			const numFmtEl = findFirstLocal(lvl, "numFmt");
			const fmt = numFmtEl ? attrLocal(numFmtEl, "val") : undefined;
			if (fmt) levels.set(ilvl, fmt);
		}
		abstractFormats.set(absId, levels);
	}

	const result = new Map<string, string>();
	for (const num of findAllLocal(doc.documentElement, "num")) {
		const numId = attrLocal(num, "numId");
		const absRef = findFirstLocal(num, "abstractNumId");
		const absId = absRef ? attrLocal(absRef, "val") : undefined;
		if (!numId || !absId) continue;
		const levels = abstractFormats.get(absId);
		if (!levels) continue;
		for (const [ilvl, fmt] of levels) {
			result.set(`${numId}:${ilvl}`, fmt);
		}
	}
	return result;
}

function hasPageBreakBefore(p: Element): boolean {
	const pPr = findFirstLocal(p, "pPr");
	if (!pPr) return false;
	const pb = findFirstLocal(pPr, "pageBreakBefore");
	if (!pb) return false;
	const val = attrLocal(pb, "val");
	return val !== "0" && val !== "false";
}

function headingLevelOf(p: Element): number | undefined {
	const pPr = findFirstLocal(p, "pPr");
	if (!pPr) return undefined;

	const styleEl = findFirstLocal(pPr, "pStyle");
	const styleVal = styleEl ? attrLocal(styleEl, "val") : undefined;
	if (styleVal) {
		const match = styleVal.match(/^(?:Heading|heading)\s*([1-6])$/);
		if (match) return Number(match[1]);
		if (styleVal.toLowerCase() === "title") return 1;
		if (styleVal.toLowerCase() === "subtitle") return 2;
	}

	const outline = findFirstLocal(pPr, "outlineLvl");
	const outlineVal = outline ? attrLocal(outline, "val") : undefined;
	if (outlineVal !== undefined) {
		const level = Number(outlineVal);
		if (Number.isInteger(level) && level >= 0 && level <= 5) {
			return level + 1;
		}
	}

	return undefined;
}

function listInfoOf(p: Element, ctx: DocxContext): { indent: string; marker: string } | undefined {
	const pPr = findFirstLocal(p, "pPr");
	const numPr = pPr ? findFirstLocal(pPr, "numPr") : undefined;
	if (!numPr) return undefined;

	const ilvlEl = findFirstLocal(numPr, "ilvl");
	const numIdEl = findFirstLocal(numPr, "numId");
	const ilvl = Number(ilvlEl ? attrLocal(ilvlEl, "val") ?? "0" : "0");
	const numId = numIdEl ? attrLocal(numIdEl, "val") : undefined;
	if (!numId || numId === "0") return undefined;

	const fmt = ctx.listFormats.get(`${numId}:${ilvl}`);
	const indent = "  ".repeat(Math.max(0, ilvl));

	if (fmt && ORDERED_NUM_FORMATS.has(fmt)) {
		const counterKey = `${numId}:${ilvl}`;
		const next = (ctx.listCounters.get(counterKey) ?? 0) + 1;
		ctx.listCounters.set(counterKey, next);
		return { indent, marker: `${next}.` };
	}

	return { indent, marker: "-" };
}

function renderParagraphSegments(p: Element, ctx: DocxContext): string[] {
	const rawSegments: string[] = [""];

	const appendText = (chunk: string) => {
		rawSegments[rawSegments.length - 1] += chunk;
	};
	const pushPageBreak = () => {
		rawSegments.push("");
	};

	const processNode = (node: Element) => {
		const name = localNameOf(node);
		if (name === "r") {
			renderRunInto(node, appendText, pushPageBreak);
		} else if (name === "hyperlink") {
			const relId = attrLocal(node, "id");
			const target = relId ? ctx.relationships.get(relId) : undefined;
			let linkText = "";
			for (const child of Array.from(node.childNodes)) {
				if (child.nodeType === 1 && localNameOf(child as Element) === "r") {
					renderRunInto(child as Element, (s) => {
						linkText += s;
					}, pushPageBreak);
				}
			}
			const cleanText = linkText.trim();
			if (target && cleanText) {
				appendText(`[${cleanText}](${target})`);
			} else if (cleanText) {
				appendText(cleanText);
			}
		} else if (name === "lastRenderedPageBreak") {
			pushPageBreak();
		} else if (name === "ins" || name === "smartTag" || name === "sdt" || name === "sdtContent") {
			for (const child of Array.from(node.childNodes)) {
				if (child.nodeType === 1) processNode(child as Element);
			}
		}
	};

	for (const child of Array.from(p.childNodes)) {
		if (child.nodeType === 1) {
			processNode(child as Element);
		}
	}

	const headingLevel = headingLevelOf(p);
	const listInfo = headingLevel === undefined ? listInfoOf(p, ctx) : undefined;
	if (!listInfo) {
		ctx.listCounters.clear();
	}

	return rawSegments.map((seg, idx) => {
		const cleaned = seg
			.split("\n")
			.map((line) => line.replace(/[ \t]+/g, " ").trim())
			.join("\n")
			.trim();
		if (!cleaned) return "";
		if (idx === 0 && headingLevel !== undefined) {
			return `${"#".repeat(headingLevel)} ${cleaned}`;
		}
		if (idx === 0 && listInfo) {
			return `${listInfo.indent}${listInfo.marker} ${cleaned}`;
		}
		return cleaned;
	});
}

function renderRunInto(
	run: Element,
	appendText: (text: string) => void,
	pushPageBreak: () => void,
): void {
	const rPr = findFirstLocal(run, "rPr");
	const bold = hasToggleProp(rPr, "b");
	const italic = hasToggleProp(rPr, "i");

	let buf = "";
	const flush = () => {
		if (!buf) return;
		const lead = buf.match(/^\s*/)?.[0] ?? "";
		const trail = buf.match(/\s*$/)?.[0] ?? "";
		const core = buf.trim();
		if (!core) {
			appendText(buf);
		} else {
			let formatted = core;
			if (bold && italic) formatted = `***${formatted}***`;
			else if (bold) formatted = `**${formatted}**`;
			else if (italic) formatted = `*${formatted}*`;
			appendText(`${lead}${formatted}${trail}`);
		}
		buf = "";
	};

	for (const child of Array.from(run.childNodes)) {
		if (child.nodeType !== 1) continue;
		const el = child as Element;
		const name = localNameOf(el);
		if (name === "t") {
			buf += el.textContent ?? "";
		} else if (name === "tab") {
			buf += " ";
		} else if (name === "br") {
			const brType = attrLocal(el, "type");
			if (brType === "page") {
				flush();
				pushPageBreak();
			} else {
				flush();
				appendText("\n");
			}
		} else if (name === "lastRenderedPageBreak") {
			flush();
			pushPageBreak();
		}
	}

	flush();
}

function hasToggleProp(rPr: Element | undefined, propName: string): boolean {
	if (!rPr) return false;
	const prop = findFirstLocal(rPr, propName);
	if (!prop) return false;
	const val = attrLocal(prop, "val");
	return val !== "0" && val !== "false";
}

function renderDocxTable(tbl: Element, ctx: DocxContext): string {
	const rows: string[][] = [];
	for (const tr of findAllLocal(tbl, "tr")) {
		const row: string[] = [];
		for (const tc of findAllLocal(tr, "tc")) {
			const cellParts: string[] = [];
			for (const p of findAllLocal(tc, "p")) {
				const text = renderParagraphSegments(p, ctx).filter(Boolean).join(" ").trim();
				if (text) cellParts.push(text);
			}
			row.push(cellParts.join(" "));
		}
		if (row.some((c) => c.length > 0)) {
			rows.push(row);
		}
	}
	return formatGfmTable(rows);
}
