import { fileMimetype } from "shared/mimetype.ts";
import process from "node:process";
import { left, right } from "shared/either.ts";
import type { Either } from "shared/either.ts";
import type { AntboxError } from "shared/antbox_error.ts";
import { Logger } from "shared/logger.ts";
import type { TokenUsage } from "domain/ai/chat_message.ts";
import type { OCRProvider, OCRResult } from "domain/ai/ocr_provider.ts";
import { type GenerateContentResponseUsageMetadata, GoogleGenAI } from "@google/genai";
import { aiErrorFrom } from "domain/ai/ai_provider_errors.ts";

/** Maps Gemini usage the way Pi does: thinking tokens are billed as output. */
export function geminiUsageToTokenUsage(
	metadata: GenerateContentResponseUsageMetadata | undefined,
): TokenUsage | undefined {
	if (!metadata) return undefined;
	const promptTokens = metadata.promptTokenCount ?? 0;
	const completionTokens = (metadata.candidatesTokenCount ?? 0) +
		(metadata.thoughtsTokenCount ?? 0);
	return {
		promptTokens,
		completionTokens,
		totalTokens: metadata.totalTokenCount ?? promptTokens + completionTokens,
	};
}

export const OCR_MARKDOWN_PROMPT = [
	"Convert this document or image into faithful, clean Markdown.",
	"Rules:",
	"- Transcribe all text verbatim in its original language. Do not summarize, paraphrase, translate, or omit any content.",
	"- Preserve the exact spelling, numbers, dates, identifiers, currency symbols, URLs, emails, and punctuation.",
	"- Preserve document structure and reading order using Markdown: headings, paragraphs, bullet/numbered lists, and Markdown tables.",
	"- For multi-page documents, insert <!-- page: N --> on its own line between pages (starting with <!-- page: 2 --> before page 2; omit page markers on single-page documents).",
	"- If any text is illegible or cut off, write [illegible] rather than guessing.",
	"- Return only the Markdown content, with no preamble, commentary, or wrapping code fences.",
].join("\n");

/**
 * GeminiOCRProvider - Uses Google Gemini multimodal models for OCR.
 *
 * @remarks
 * External setup:
 * - Set GOOGLE_API_KEY environment variable or pass apiKey parameter.
 * - Ensure the process can reach Google APIs.
 *
 * @example
 * const provider = new GeminiOCRProvider("gemini-flash-latest");
 */
export class GeminiOCRProvider implements OCRProvider {
	readonly #client: GoogleGenAI;
	readonly #modelName: string;

	constructor(modelName = "gemini-flash-latest", apiKey?: string) {
		const key = apiKey ?? process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY;
		if (!key) {
			Logger.error("GOOGLE_API_KEY nor GEMINI_API_KEY is set");
			process.exit(1);
		}
		this.#modelName = modelName;
		this.#client = new GoogleGenAI({ apiKey: key });
	}

	async ocr(file: File): Promise<Either<AntboxError, OCRResult>> {
		try {
			const base64Data = await this.#fileToBase64(file);

			const response = await this.#client.models.generateContent({
				model: this.#modelName,
				contents: [
					{
						role: "user",
						parts: [
							{
								text: OCR_MARKDOWN_PROMPT,
							},
							{
								inlineData: {
									mimeType: fileMimetype(file),
									data: base64Data,
								},
							},
						],
					},
				],
			});

			return right({
				text: response.text ?? "",
				model: this.#modelName,
				usage: geminiUsageToTokenUsage(response.usageMetadata),
			});
		} catch (error) {
			return left(aiErrorFrom(error, "GeminiOCRError", `OCR failed for file ${file.name}`));
		}
	}

	async #fileToBase64(file: File): Promise<string> {
		const arrayBuffer = await file.arrayBuffer();
		const bytes = new Uint8Array(arrayBuffer);
		let binary = "";
		for (let i = 0; i < bytes.byteLength; i++) {
			binary += String.fromCharCode(bytes[i]);
		}
		return btoa(binary);
	}
}

/**
 * Factory function for loading GeminiOCRProvider from configuration
 */
export default function buildGeminiOCRProvider(
	modelName?: string,
	apiKey?: string,
): Promise<Either<AntboxError, GeminiOCRProvider>> {
	return Promise.resolve(
		right(new GeminiOCRProvider(modelName ?? "gemini-flash-latest", apiKey)),
	);
}
