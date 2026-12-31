import { extractText } from "unpdf";
import { joinMarkdownPages } from "application/nodes/node_markdown.ts";
import { AntboxError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import {
	type ConversionResult,
	type MarkdownConverter,
	normalizeBaseMimetype,
} from "./markdown_converter.ts";

const PDF_MIMETYPE = "application/pdf";
const MIN_USEFUL_NON_WHITESPACE_CHARS = 20;

export class PdfConverter implements MarkdownConverter {
	supports(mimetype: string): boolean {
		return normalizeBaseMimetype(mimetype) === PDF_MIMETYPE;
	}

	async convert(file: File): Promise<Either<AntboxError, ConversionResult>> {
		try {
			const bytes = new Uint8Array(await file.arrayBuffer());
			const { text } = await extractText(bytes, { mergePages: false });
			const pages = Array.isArray(text) ? text : [text];

			if (pages.length === 0) {
				return right({ text: "", needsOcrFallback: true });
			}

			const usefulPages = pages.filter(
				(page) => page.replace(/\s+/g, "").length >= MIN_USEFUL_NON_WHITESPACE_CHARS,
			).length;

			if (usefulPages === 0 || usefulPages / pages.length < 0.5) {
				return right({ text: "", needsOcrFallback: true });
			}

			return right({ text: joinMarkdownPages(pages) });
		} catch (error) {
			return left(
				new AntboxError(
					"PdfConversionError",
					`Failed to extract text from PDF ${file.name}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				),
			);
		}
	}
}
