import { AntboxError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { fileMimetype } from "shared/mimetype.ts";
import {
	type ConversionResult,
	type MarkdownConverter,
	normalizeBaseMimetype,
} from "./markdown_converter.ts";

const LANGUAGE_BY_MIMETYPE: Readonly<Record<string, string>> = {
	"application/json": "json",
	"text/json": "json",
	"application/yaml": "yaml",
	"text/yaml": "yaml",
	"application/x-yaml": "yaml",
	"application/xml": "xml",
	"text/xml": "xml",
};

export class CodeBlockConverter implements MarkdownConverter {
	supports(mimetype: string): boolean {
		return normalizeBaseMimetype(mimetype) in LANGUAGE_BY_MIMETYPE;
	}

	async convert(file: File): Promise<Either<AntboxError, ConversionResult>> {
		const language = LANGUAGE_BY_MIMETYPE[normalizeBaseMimetype(fileMimetype(file))];
		if (!language) {
			return left(
				new AntboxError(
					"UnsupportedMimetype",
					`Unsupported mimetype for CodeBlockConverter: ${fileMimetype(file)}`,
				),
			);
		}

		try {
			const bytes = await file.arrayBuffer();
			const raw = new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "").replace(
				/\r\n?/g,
				"\n",
			);

			if (raw.trim().length === 0) {
				return right({ text: "" });
			}

			const fence = computeBacktickFence(raw);
			const body = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
			return right({ text: `${fence}${language}\n${body}\n${fence}` });
		} catch (error) {
			return left(
				new AntboxError(
					"CodeBlockConversionError",
					`Failed to convert ${file.name}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				),
			);
		}
	}
}

function computeBacktickFence(content: string): string {
	let maxRun = 0;
	let current = 0;
	for (let i = 0; i < content.length; i++) {
		if (content[i] === "`") {
			current += 1;
			if (current > maxRun) maxRun = current;
		} else {
			current = 0;
		}
	}
	return "`".repeat(Math.max(3, maxRun + 1));
}
