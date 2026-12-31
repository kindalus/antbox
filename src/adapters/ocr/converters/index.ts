import { CodeBlockConverter } from "./code_block_converter.ts";
import { DocxConverter } from "./docx_converter.ts";
import { HtmlConverter } from "./html_converter.ts";
import type { MarkdownConverter } from "./markdown_converter.ts";
import { PdfConverter } from "./pdf_converter.ts";
import { PlainTextConverter } from "./plain_text_converter.ts";
import { SpreadsheetConverter } from "./spreadsheet_converter.ts";

export { CodeBlockConverter } from "./code_block_converter.ts";
export { DocxConverter } from "./docx_converter.ts";
export { HtmlConverter } from "./html_converter.ts";
export {
	type ConversionResult,
	formatGfmTable,
	type MarkdownConverter,
} from "./markdown_converter.ts";
export { PdfConverter } from "./pdf_converter.ts";
export { PlainTextConverter } from "./plain_text_converter.ts";
export { SpreadsheetConverter } from "./spreadsheet_converter.ts";

/**
 * Returns the default ordered list of deterministic Markdown converters.
 */
export function defaultMarkdownConverters(): MarkdownConverter[] {
	return [
		new PlainTextConverter(),
		new CodeBlockConverter(),
		new HtmlConverter(),
		new DocxConverter(),
		new SpreadsheetConverter(),
		new PdfConverter(),
	];
}
