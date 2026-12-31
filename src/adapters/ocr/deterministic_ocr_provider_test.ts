import { describe, it } from "bdd";
import { expect } from "expect";
import { right } from "shared/either.ts";
import buildDeterministicOCRProvider, {
	DeterministicOCRProvider,
} from "./deterministic_ocr_provider.ts";

describe("DeterministicOCRProvider", () => {
	it("converts supported formats deterministically with no model usage", async () => {
		const built = await buildDeterministicOCRProvider();
		expect(built.isRight()).toBe(true);
		if (built.isLeft()) return;

		const provider = built.value;
		const jsonFile = new File(['{"ok":true}'], "data.json", { type: "application/json" });
		const res = await provider.ocr(jsonFile);
		expect(res.isRight()).toBe(true);
		if (res.isRight()) {
			expect(res.value.text).toBe('```json\n{"ok":true}\n```');
			expect(res.value.usage).toBeUndefined();
			expect(res.value.model).toBeUndefined();
		}
	});

	it("returns UnsupportedMimetype for unsupported mimetypes or files needing OCR fallback", async () => {
		const provider = new DeterministicOCRProvider([
			{
				supports: (m) => m === "application/pdf",
				convert: () => Promise.resolve(right({ text: "", needsOcrFallback: true })),
			},
		]);

		const scan = new File(["scan"], "scan.pdf", { type: "application/pdf" });
		const scanRes = await provider.ocr(scan);
		expect(scanRes.isLeft()).toBe(true);
		if (scanRes.isLeft()) expect(scanRes.value.errorCode).toBe("UnsupportedMimetype");

		const img = new File(["png"], "photo.png", { type: "image/png" });
		const imgRes = await provider.ocr(img);
		expect(imgRes.isLeft()).toBe(true);
		if (imgRes.isLeft()) expect(imgRes.value.errorCode).toBe("UnsupportedMimetype");
	});
});
