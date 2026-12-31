import { unzipSync } from "fflate";
import { JSDOM } from "jsdom";
import { joinMarkdownPages } from "application/nodes/node_markdown.ts";
import { AntboxError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { fileMimetype } from "shared/mimetype.ts";
import {
	type ConversionResult,
	formatGfmTable,
	type MarkdownConverter,
	normalizeBaseMimetype,
} from "./markdown_converter.ts";

const CSV_MIMETYPE = "text/csv";
const XLSX_MIMETYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const DEFAULT_ROWS_PER_PAGE = 100;
export const DEFAULT_MAX_DATA_ROWS = 5000;

export interface SpreadsheetConverterOptions {
	readonly rowsPerPage?: number;
	readonly maxDataRows?: number;
}

export class SpreadsheetConverter implements MarkdownConverter {
	readonly #rowsPerPage: number;
	readonly #maxDataRows: number;

	constructor(options: SpreadsheetConverterOptions = {}) {
		this.#rowsPerPage = Math.max(1, options.rowsPerPage ?? DEFAULT_ROWS_PER_PAGE);
		this.#maxDataRows = Math.max(1, options.maxDataRows ?? DEFAULT_MAX_DATA_ROWS);
	}

	supports(mimetype: string): boolean {
		const base = normalizeBaseMimetype(mimetype);
		return base === CSV_MIMETYPE || base === XLSX_MIMETYPE;
	}

	async convert(file: File): Promise<Either<AntboxError, ConversionResult>> {
		const mime = normalizeBaseMimetype(fileMimetype(file));
		if (mime === CSV_MIMETYPE) {
			return this.#convertCsv(file);
		}
		if (mime === XLSX_MIMETYPE) {
			return this.#convertXlsx(file);
		}
		return left(
			new AntboxError(
				"UnsupportedMimetype",
				`Unsupported mimetype for SpreadsheetConverter: ${mime}`,
			),
		);
	}

	async #convertCsv(file: File): Promise<Either<AntboxError, ConversionResult>> {
		try {
			const bytes = await file.arrayBuffer();
			const raw = new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
			const rows = trimEmptyTrailingRows(parseCsvRfc4180(raw));
			if (rows.length === 0) {
				return right({ text: "" });
			}
			const pages = paginateTableRows(rows, undefined, this.#rowsPerPage, this.#maxDataRows);
			return right({ text: joinMarkdownPages(pages) });
		} catch (error) {
			return left(
				new AntboxError(
					"SpreadsheetConversionError",
					`Failed to convert CSV ${file.name}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				),
			);
		}
	}

	async #convertXlsx(file: File): Promise<Either<AntboxError, ConversionResult>> {
		try {
			const bytes = new Uint8Array(await file.arrayBuffer());
			const archive = unzipSync(bytes);
			const workbookXml = decodeZipEntry(archive, "xl/workbook.xml");
			if (!workbookXml) {
				return left(
					new AntboxError(
						"SpreadsheetConversionError",
						`XLSX ${file.name} is missing xl/workbook.xml`,
					),
				);
			}

			const relsXml = decodeZipEntry(archive, "xl/_rels/workbook.xml.rels");
			const rels = relsXml ? parseWorkbookRels(relsXml) : new Map<string, string>();
			const sharedStringsXml = decodeZipEntry(archive, "xl/sharedStrings.xml");
			const sharedStrings = sharedStringsXml ? parseSharedStrings(sharedStringsXml) : [];

			const sheets = parseWorkbookSheets(workbookXml);
			const allPages: string[] = [];

			for (let idx = 0; idx < sheets.length; idx++) {
				const sheet = sheets[idx];
				const relTarget = sheet.relId ? rels.get(sheet.relId) : undefined;
				const sheetPath = resolveSheetPath(relTarget, idx + 1);
				const sheetXml = decodeZipEntry(archive, sheetPath);
				if (!sheetXml) continue;

				const rows = trimEmptyTrailingRows(parseWorksheetRows(sheetXml, sharedStrings));
				if (rows.length === 0) continue;

				const sheetPages = paginateTableRows(
					rows,
					`## ${sheet.name}`,
					this.#rowsPerPage,
					this.#maxDataRows,
				);
				allPages.push(...sheetPages);
			}

			return right({ text: joinMarkdownPages(allPages) });
		} catch (error) {
			return left(
				new AntboxError(
					"SpreadsheetConversionError",
					`Failed to convert XLSX ${file.name}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				),
			);
		}
	}
}

export function parseCsvRfc4180(input: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let inQuotes = false;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i];

		if (inQuotes) {
			if (ch === '"') {
				if (input[i + 1] === '"') {
					field += '"';
					i += 1;
				} else {
					inQuotes = false;
				}
			} else {
				field += ch;
			}
			continue;
		}

		if (ch === '"' && field.length === 0) {
			inQuotes = true;
		} else if (ch === ",") {
			row.push(field);
			field = "";
		} else if (ch === "\r" || ch === "\n") {
			if (ch === "\r" && input[i + 1] === "\n") {
				i += 1;
			}
			row.push(field);
			field = "";
			rows.push(row);
			row = [];
		} else {
			field += ch;
		}
	}

	if (field.length > 0 || row.length > 0) {
		row.push(field);
		rows.push(row);
	}

	return rows;
}

function trimEmptyTrailingRows(rows: string[][]): string[][] {
	const nonEmpty = rows.filter((row) => row.some((cell) => cell.trim().length > 0));
	return nonEmpty;
}

function paginateTableRows(
	rows: readonly string[][],
	heading: string | undefined,
	rowsPerPage: number,
	maxDataRows: number,
): string[] {
	if (rows.length === 0) return [];

	const header = rows[0];
	const allDataRows = rows.slice(1);
	const truncated = allDataRows.length > maxDataRows;
	const dataRows = truncated ? allDataRows.slice(0, maxDataRows) : allDataRows;

	if (dataRows.length === 0) {
		const table = formatGfmTable([header]);
		return [heading ? `${heading}\n\n${table}` : table];
	}

	const pages: string[] = [];
	for (let offset = 0; offset < dataRows.length; offset += rowsPerPage) {
		const slice = dataRows.slice(offset, offset + rowsPerPage);
		const table = formatGfmTable([header, ...slice]);
		const isLast = offset + rowsPerPage >= dataRows.length;
		const suffix = isLast && truncated
			? `\n\n[... truncated ${allDataRows.length - maxDataRows} remaining rows ...]`
			: "";
		pages.push(`${heading ? `${heading}\n\n` : ""}${table}${suffix}`);
	}

	return pages;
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
	return new JSDOM(xml, { contentType: "text/xml" }).window.document;
}

function localNameOf(el: Element): string {
	const name = el.localName ?? el.nodeName;
	const colon = name.indexOf(":");
	return colon >= 0 ? name.slice(colon + 1) : name;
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

function parseWorkbookRels(xml: string): Map<string, string> {
	const map = new Map<string, string>();
	const doc = parseXml(xml);
	for (const el of Array.from(doc.getElementsByTagName("*"))) {
		if (localNameOf(el) !== "Relationship") continue;
		const id = attrLocal(el, "Id");
		const target = attrLocal(el, "Target");
		if (id && target) map.set(id, target);
	}
	return map;
}

function parseWorkbookSheets(xml: string): Array<{ name: string; relId?: string }> {
	const sheets: Array<{ name: string; relId?: string }> = [];
	const doc = parseXml(xml);
	for (const el of Array.from(doc.getElementsByTagName("*"))) {
		if (localNameOf(el) !== "sheet") continue;
		const name = attrLocal(el, "name") ?? `Sheet${sheets.length + 1}`;
		const relId = attrLocal(el, "id");
		sheets.push({ name, relId });
	}
	return sheets;
}

function resolveSheetPath(target: string | undefined, fallbackIndex: number): string {
	if (!target) return `xl/worksheets/sheet${fallbackIndex}.xml`;
	const trimmed = target.replace(/^\/+/, "");
	return trimmed.startsWith("xl/") ? trimmed : `xl/${trimmed}`;
}

function parseSharedStrings(xml: string): string[] {
	const doc = parseXml(xml);
	const strings: string[] = [];
	for (const el of Array.from(doc.getElementsByTagName("*"))) {
		if (localNameOf(el) !== "si") continue;
		let value = "";
		for (const child of Array.from(el.getElementsByTagName("*"))) {
			if (localNameOf(child) === "t") {
				value += child.textContent ?? "";
			}
		}
		strings.push(value);
	}
	return strings;
}

function columnLettersToIndex(ref: string): number | undefined {
	const match = ref.match(/^([A-Za-z]+)/);
	if (!match) return undefined;
	const letters = match[1].toUpperCase();
	let col = 0;
	for (let i = 0; i < letters.length; i++) {
		col = col * 26 + (letters.charCodeAt(i) - 64);
	}
	return col - 1;
}

function parseWorksheetRows(xml: string, sharedStrings: readonly string[]): string[][] {
	const doc = parseXml(xml);
	const rows: string[][] = [];

	for (const el of Array.from(doc.getElementsByTagName("*"))) {
		if (localNameOf(el) !== "row") continue;
		const cells: string[] = [];
		let fallbackCol = 0;

		for (const child of Array.from(el.childNodes)) {
			if (child.nodeType !== 1) continue;
			const cellEl = child as Element;
			if (localNameOf(cellEl) !== "c") continue;

			const ref = attrLocal(cellEl, "r");
			const colIdx = ref ? (columnLettersToIndex(ref) ?? fallbackCol) : fallbackCol;
			fallbackCol = colIdx + 1;

			while (cells.length <= colIdx) cells.push("");
			cells[colIdx] = extractCellValue(cellEl, sharedStrings);
		}

		if (cells.length > 0) {
			rows.push(cells);
		}
	}

	return rows;
}

function extractCellValue(cellEl: Element, sharedStrings: readonly string[]): string {
	const type = attrLocal(cellEl, "t");
	if (type === "inlineStr") {
		let text = "";
		for (const el of Array.from(cellEl.getElementsByTagName("*"))) {
			if (localNameOf(el) === "t") text += el.textContent ?? "";
		}
		return text;
	}

	let rawValue = "";
	for (const child of Array.from(cellEl.childNodes)) {
		if (child.nodeType === 1 && localNameOf(child as Element) === "v") {
			rawValue = child.textContent ?? "";
			break;
		}
	}

	if (type === "s") {
		const index = Number(rawValue);
		return Number.isInteger(index) && index >= 0 && index < sharedStrings.length
			? sharedStrings[index]
			: "";
	}
	if (type === "b") {
		return rawValue === "1" ? "TRUE" : "FALSE";
	}
	return rawValue;
}
