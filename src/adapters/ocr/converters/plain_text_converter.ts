import { AntboxError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import {
	type ConversionResult,
	type MarkdownConverter,
	normalizeBaseMimetype,
} from "./markdown_converter.ts";

const SUPPORTED_MIMETYPES = new Set(["text/plain", "text/markdown"]);

export class PlainTextConverter implements MarkdownConverter {
	supports(mimetype: string): boolean {
		return SUPPORTED_MIMETYPES.has(normalizeBaseMimetype(mimetype));
	}

	async convert(file: File): Promise<Either<AntboxError, ConversionResult>> {
		try {
			const bytes = await file.arrayBuffer();
			const decoded = new TextDecoder("utf-8").decode(bytes);
			const text = decoded.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
			return right({ text });
		} catch (error) {
			return left(
				new AntboxError(
					"PlainTextConversionError",
					`Failed to decode text file ${file.name}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				),
			);
		}
	}
}
