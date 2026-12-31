import type { OCRProvider, OCRResult } from "domain/ai/ocr_provider.ts";
import type { AntboxError } from "shared/antbox_error.ts";
import { type Either, right } from "shared/either.ts";
import { Logger } from "shared/logger.ts";
import { fileMimetype } from "shared/mimetype.ts";
import type { MarkdownConverter } from "./converters/index.ts";

/**
 * CompositeOCRProvider - Runs deterministic Markdown converters first (zero token cost) and
 * delegates to a fallback multimodal OCR provider only when no converter matches, the converter
 * signals `needsOcrFallback` (e.g. scanned PDF), or deterministic parsing fails.
 */
export class CompositeOCRProvider implements OCRProvider {
	readonly #converters: readonly MarkdownConverter[];
	readonly #fallback: OCRProvider;

	constructor(converters: readonly MarkdownConverter[], fallback: OCRProvider) {
		this.#converters = converters;
		this.#fallback = fallback;
	}

	async ocr(file: File): Promise<Either<AntboxError, OCRResult>> {
		const mimetype = fileMimetype(file);
		const converter = this.#converters.find((c) => c.supports(mimetype));

		if (converter) {
			const resultOrErr = await converter.convert(file);
			if (resultOrErr.isRight() && !resultOrErr.value.needsOcrFallback) {
				return right({ text: resultOrErr.value.text });
			}

			if (resultOrErr.isLeft()) {
				Logger.warn("Deterministic conversion failed; falling back to OCR provider", {
					file: file.name,
					mimetype,
					error: resultOrErr.value.message,
				});
			}
		}

		return this.#fallback.ocr(file);
	}
}
