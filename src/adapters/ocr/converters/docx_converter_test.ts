import { describe, it } from "bdd";
import { expect } from "expect";
import { strToU8, zipSync } from "fflate";
import { splitMarkdownPages } from "application/nodes/node_markdown.ts";
import { DocxConverter } from "./docx_converter.ts";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function makeDocxFile(entries: Record<string, string>, name = "sample.docx"): File {
	const zipped = zipSync(
		Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])),
	);
	return new File([zipped.slice()], name, { type: DOCX_MIME });
}

describe("DocxConverter", () => {
	const converter = new DocxConverter();

	it("supports DOCX mimetype only", () => {
		expect(converter.supports(DOCX_MIME)).toBe(true);
		expect(converter.supports("application/msword")).toBe(false);
	});

	it("converts headings, inline styles, lists, hyperlinks, tables, and explicit page breaks", async () => {
		const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Contrato de Serviços</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">Texto com </w:t></w:r>
      <w:r><w:rPr><w:b/></w:rPr><w:t>negrito</w:t></w:r>
      <w:r><w:t xml:space="preserve"> e </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>itálico</w:t></w:r>
      <w:r><w:t xml:space="preserve"> e </w:t></w:r>
      <w:hyperlink r:id="rId1"><w:r><w:t>portal</w:t></w:r></w:hyperlink>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Primeiro item</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Segundo item</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr>
      <w:r><w:t>Ponto com marca</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:br w:type="page"/></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>Tabela de Preços</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Serviço</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Preço</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Auditoria</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>1500</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:pPr><w:pageBreakBefore/></w:pPr>
      <w:r><w:t>Anexo final na página 3.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`;

		const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://antbox.io" TargetMode="External"/>
</Relationships>`;

		const numberingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="10">
    <w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="20">
    <w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="10"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="20"/></w:num>
</w:numbering>`;

		const file = makeDocxFile({
			"word/document.xml": documentXml,
			"word/_rels/document.xml.rels": relsXml,
			"word/numbering.xml": numberingXml,
		});

		const result = await converter.convert(file);
		expect(result.isRight()).toBe(true);
		if (!result.isRight()) return;

		const md = result.value.text;
		expect(md).toContain("<!-- page: 2 -->");
		expect(md).toContain("<!-- page: 3 -->");

		const pages = splitMarkdownPages(md);
		expect(pages).toHaveLength(3);
		expect(pages[0]).toContain("# Contrato de Serviços");
		expect(pages[0]).toContain("Texto com **negrito** e *itálico* e [portal](https://antbox.io)");
		expect(pages[0]).toContain("1. Primeiro item");
		expect(pages[0]).toContain("2. Segundo item");
		expect(pages[0]).toContain("- Ponto com marca");

		expect(pages[1]).toContain("## Tabela de Preços");
		expect(pages[1]).toContain("| Serviço | Preço |\n| --- | --- |\n| Auditoria | 1500 |");

		expect(pages[2]).toBe("Anexo final na página 3.");
	});

	it("returns left for corrupted or non-DOCX archives", async () => {
		const bad = new File(["not a zip"], "broken.docx", { type: DOCX_MIME });
		const res = await converter.convert(bad);
		expect(res.isLeft()).toBe(true);
	});
});
