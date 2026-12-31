import type { AntboxError } from "shared/antbox_error.ts";
import type { Either } from "shared/either.ts";

export interface ConversionResult {
	/** Corpo Markdown já paginado com <!-- page: N --> quando aplicável. */
	text: string;
	/** true quando o ficheiro precisa de fallback para OCR multimodal (ex.: PDF digitalizado). */
	needsOcrFallback?: boolean;
}

export interface MarkdownConverter {
	supports(mimetype: string): boolean;
	convert(file: File): Promise<Either<AntboxError, ConversionResult>>;
}

export function normalizeBaseMimetype(mimetype: string): string {
	return mimetype.split(";")[0].trim().toLowerCase();
}

export function escapeGfmTableCell(value: string): string {
	return value
		.replace(/\r\n?/g, "\n")
		.replace(/\n+/g, " ")
		.replace(/\|/g, "\\|")
		.trim();
}

/**
 * Formats a 2D array of string cells as a GFM Markdown table.
 * The first row is treated as the header row.
 */
export function formatGfmTable(rows: readonly (readonly string[])[]): string {
	if (rows.length === 0) return "";
	let columnCount = 0;
	for (const row of rows) {
		if (row.length > columnCount) columnCount = row.length;
	}
	if (columnCount === 0) return "";

	const formatRow = (row: readonly string[]): string => {
		const cells: string[] = [];
		for (let i = 0; i < columnCount; i++) {
			cells.push(escapeGfmTableCell(row[i] ?? ""));
		}
		return `| ${cells.join(" | ")} |`;
	};

	const lines: string[] = [
		formatRow(rows[0]),
		`| ${Array.from({ length: columnCount }, () => "---").join(" | ")} |`,
	];

	for (let i = 1; i < rows.length; i++) {
		lines.push(formatRow(rows[i]));
	}

	return lines.join("\n");
}
