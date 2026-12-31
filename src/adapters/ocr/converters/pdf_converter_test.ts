import { describe, it } from "bdd";
import { expect } from "expect";
import { splitMarkdownPages } from "application/nodes/node_markdown.ts";
import { PdfConverter } from "./pdf_converter.ts";

/**
 * Builds a minimal valid PDF 1.4 file with one page per entry in `pageTexts`.
 * Pages with empty text simulate scanned/image-only pages with no text layer.
 */
function buildMinimalPdf(pageTexts: string[]): Uint8Array {
	const encoder = new TextEncoder();
	const objects: string[] = [];

	// 1: Catalog, 2: Pages, 3: Font
	const pageObjNums: number[] = [];
	const contentObjNums: number[] = [];
	let nextId = 4;
	for (let i = 0; i < pageTexts.length; i++) {
		pageObjNums.push(nextId++);
		contentObjNums.push(nextId++);
	}

	objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
	objects.push(
		`2 0 obj\n<< /Type /Pages /Kids [${
			pageObjNums.map((n) => `${n} 0 R`).join(" ")
		}] /Count ${pageTexts.length} >>\nendobj\n`,
	);
	objects.push(
		"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
	);

	for (let i = 0; i < pageTexts.length; i++) {
		const escaped = pageTexts[i].replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(
			/\)/g,
			"\\)",
		);
		const stream = escaped.length > 0 ? `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET` : "";
		const pageId = pageObjNums[i];
		const contentId = contentObjNums[i];
		objects.push(
			`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
		);
		objects.push(
			`${contentId} 0 obj\n<< /Length ${
				encoder.encode(stream).byteLength
			} >>\nstream\n${stream}\nendstream\nendobj\n`,
		);
	}

	let pdf = "%PDF-1.4\n";
	const offsets: number[] = [0];
	for (const obj of objects) {
		offsets.push(encoder.encode(pdf).byteLength);
		pdf += obj;
	}
	const xrefOffset = encoder.encode(pdf).byteLength;
	pdf += `xref\n0 ${objects.length + 1}\n`;
	pdf += "0000000000 65535 f \n";
	for (let i = 1; i <= objects.length; i++) {
		pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
	}
	pdf += `trailer\n<< /Size ${
		objects.length + 1
	} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

	return encoder.encode(pdf);
}

describe("PdfConverter", () => {
	const converter = new PdfConverter();

	it("supports application/pdf only", () => {
		expect(converter.supports("application/pdf")).toBe(true);
		expect(converter.supports("text/plain")).toBe(false);
	});

	it("extracts text page-by-page with <!-- page: N --> markers for digital PDFs", async () => {
		const bytes = buildMinimalPdf([
			"Invoice number FT-2026-0001 issued to Acme Corporation for software services.",
			"Page two contains payment terms and bank account IBAN details for wire transfer.",
		]);
		const file = new File([bytes.slice()], "invoice.pdf", { type: "application/pdf" });

		const res = await converter.convert(file);
		expect(res.isRight()).toBe(true);
		if (!res.isRight()) return;

		expect(res.value.needsOcrFallback).toBeUndefined();
		expect(res.value.text).toContain("<!-- page: 2 -->");
		const pages = splitMarkdownPages(res.value.text);
		expect(pages).toHaveLength(2);
		expect(pages[0]).toContain("FT-2026-0001");
		expect(pages[1]).toContain("payment terms");
	});

	it("signals needsOcrFallback for scanned/blank PDFs without a useful text layer", async () => {
		const bytes = buildMinimalPdf(["", "   "]);
		const file = new File([bytes.slice()], "scan.pdf", { type: "application/pdf" });

		const res = await converter.convert(file);
		expect(res.isRight()).toBe(true);
		if (!res.isRight()) return;

		expect(res.value.needsOcrFallback).toBe(true);
		expect(res.value.text).toBe("");
	});

	it("returns left for corrupted PDF bytes", async () => {
		const file = new File(["not a valid pdf"], "corrupt.pdf", { type: "application/pdf" });
		const res = await converter.convert(file);
		expect(res.isLeft()).toBe(true);
	});
});
