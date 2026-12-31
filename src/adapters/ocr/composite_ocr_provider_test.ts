import { describe, it } from "bdd";
import { expect } from "expect";
import type { OCRProvider } from "domain/ai/ocr_provider.ts";
import { AntboxError } from "shared/antbox_error.ts";
import { left, right } from "shared/either.ts";
import { CompositeOCRProvider } from "./composite_ocr_provider.ts";
import { defaultMarkdownConverters } from "./converters/index.ts";

describe("CompositeOCRProvider", () => {
	it("uses deterministic conversion without calling fallback when supported and no fallback needed", async () => {
		let fallbackCalls = 0;
		const fallback: OCRProvider = {
			ocr: () => {
				fallbackCalls += 1;
				return Promise.resolve(
					right({
						text: "fallback",
						model: "gemini",
						usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
					}),
				);
			},
		};

		const provider = new CompositeOCRProvider(defaultMarkdownConverters(), fallback);
		const file = new File(["<h1>Olá</h1><p>Mundo</p>"], "page.html", { type: "text/html" });

		const res = await provider.ocr(file);
		expect(res.isRight()).toBe(true);
		expect(fallbackCalls).toBe(0);
		if (res.isRight()) {
			expect(res.value.text).toBe("# Olá\n\nMundo");
			expect(res.value.usage).toBeUndefined();
		}
	});

	it("delegates to fallback on needsOcrFallback, unsupported mimetype, or deterministic parse error", async () => {
		const fallbackSeen: string[] = [];
		const fallback: OCRProvider = {
			ocr: (file) => {
				fallbackSeen.push(file.name);
				return Promise.resolve(right({ text: `ocr:${file.name}`, model: "gemini" }));
			},
		};

		const provider = new CompositeOCRProvider(
			[
				{
					supports: (m) => m === "application/pdf",
					convert: (file) =>
						file.name === "corrupt.pdf"
							? Promise.resolve(left(new AntboxError("PdfError", "corrupt")))
							: Promise.resolve(right({ text: "", needsOcrFallback: true })),
				},
			],
			fallback,
		);

		const scanned = await provider.ocr(new File(["x"], "scan.pdf", { type: "application/pdf" }));
		const corrupt = await provider.ocr(
			new File(["x"], "corrupt.pdf", { type: "application/pdf" }),
		);
		const rtf = await provider.ocr(new File(["x"], "legacy.rtf", { type: "application/rtf" }));

		expect(scanned.isRight() && scanned.value.text).toBe("ocr:scan.pdf");
		expect(corrupt.isRight() && corrupt.value.text).toBe("ocr:corrupt.pdf");
		expect(rtf.isRight() && rtf.value.text).toBe("ocr:legacy.rtf");
		expect(fallbackSeen).toEqual(["scan.pdf", "corrupt.pdf", "legacy.rtf"]);
	});
});
