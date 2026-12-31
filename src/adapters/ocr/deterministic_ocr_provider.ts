import type { OCRProvider, OCRResult } from "domain/ai/ocr_provider.ts";
import { AntboxError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { fileMimetype } from "shared/mimetype.ts";
import { defaultMarkdownConverters, type MarkdownConverter } from "./converters/index.ts";

/**
 * DeterministicOCRProvider - Converts supported structured/text formats to Markdown
 * deterministically with zero LLM token usage. Returns `UnsupportedMimetype` when no converter
 * handles the file or when the file requires multimodal OCR fallback (e.g. scanned PDFs).
 */
export class DeterministicOCRProvider implements OCRProvider {
	readonly #converters: readonly MarkdownConverter[];

	constructor(converters: readonly MarkdownConverter[] = defaultMarkdownConverters()) {
		this.#converters = converters;
	}

	async ocr(file: File): Promise<Either<AntboxError, OCRResult>> {
		const mimetype = fileMimetype(file);
		const converter = this.#converters.find((c) => c.supports(mimetype));
		if (!converter) {
			return left(
				new AntboxError(
					"UnsupportedMimetype",
					`No deterministic converter supports mimetype '${mimetype}'`,
				),
			);
		}

		const resultOrErr = await converter.convert(file);
		if (resultOrErr.isLeft()) {
			return left(resultOrErr.value);
		}

		if (resultOrErr.value.needsOcrFallback) {
			return left(
				new AntboxError(
					"UnsupportedMimetype",
					`File '${file.name}' (${mimetype}) requires multimodal OCR fallback`,
				),
			);
		}

		return right({ text: resultOrErr.value.text });
	}
}

export default function buildDeterministicOCRProvider(): Promise<
	Either<AntboxError, DeterministicOCRProvider>
> {
	return Promise.resolve(right(new DeterministicOCRProvider()));
}
