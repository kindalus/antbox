import { describe, it } from "bdd";
import { expect } from "expect";
import { strToU8, zipSync } from "fflate";
import { splitMarkdownPages } from "application/nodes/node_markdown.ts";
import { parseCsvRfc4180, SpreadsheetConverter } from "./spreadsheet_converter.ts";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function makeXlsxFile(entries: Record<string, string>, name = "workbook.xlsx"): File {
	const zipped = zipSync(
		Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])),
	);
	return new File([zipped.slice()], name, { type: XLSX_MIME });
}

describe("SpreadsheetConverter", () => {
	const converter = new SpreadsheetConverter();

	it("supports text/csv and xlsx mimetypes", () => {
		expect(converter.supports("text/csv")).toBe(true);
		expect(converter.supports(XLSX_MIME)).toBe(true);
		expect(converter.supports("text/plain")).toBe(false);
	});

	it("parses RFC 4180 CSV with quoted commas, newlines, and escaped double quotes", async () => {
		const csv = [
			"Name,Notes,Amount",
			'"Acme, Inc.","Line 1\nLine ""2""",1500.50',
			'Beta,"Pipe | test",200',
		].join("\r\n");

		expect(parseCsvRfc4180(csv)).toEqual([
			["Name", "Notes", "Amount"],
			["Acme, Inc.", 'Line 1\nLine "2"', "1500.50"],
			["Beta", "Pipe | test", "200"],
		]);

		const file = new File([csv], "invoices.csv", { type: "text/csv" });
		const res = await converter.convert(file);
		expect(res.isRight()).toBe(true);
		if (!res.isRight()) return;

		expect(res.value.text).toBe(
			[
				"| Name | Notes | Amount |",
				"| --- | --- | --- |",
				'| Acme, Inc. | Line 1 Line "2" | 1500.50 |',
				"| Beta | Pipe \\| test | 200 |",
			].join("\n"),
		);
	});

	it("paginates large CSVs repeating headers and truncates above maxDataRows", async () => {
		const smallConv = new SpreadsheetConverter({ rowsPerPage: 2, maxDataRows: 3 });
		const csv = "ColA,ColB\n1,a\n2,b\n3,c\n4,d\n5,e\n";
		const file = new File([csv], "big.csv", { type: "text/csv" });

		const res = await smallConv.convert(file);
		expect(res.isRight()).toBe(true);
		if (!res.isRight()) return;

		const pages = splitMarkdownPages(res.value.text);
		expect(pages).toHaveLength(2);
		expect(pages[0]).toContain("| ColA | ColB |");
		expect(pages[0]).toContain("| 2 | b |");
		expect(pages[1]).toContain("| ColA | ColB |");
		expect(pages[1]).toContain("| 3 | c |");
		expect(pages[1]).not.toContain("| 4 | d |");
		expect(pages[1]).toContain("[... truncated 2 remaining rows ...]");
	});

	it("converts multi-sheet XLSX with shared strings, inline strings, booleans, and sparse columns", async () => {
		const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Vendas" sheetId="1" r:id="rId1"/>
    <sheet name="Vazia" sheetId="2" r:id="rId2"/>
    <sheet name="Resumo" sheetId="3" r:id="rId3"/>
  </sheets>
</workbook>`;

		const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet3.xml"/>
</Relationships>`;

		const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
  <si><t>Produto</t></si>
  <si><t>Pago</t></si>
  <si><t>Total</t></si>
  <si><r><t>Licença </t></r><r><t>Anual</t></r></si>
</sst>`;

		const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>3</v></c>
      <c r="B2" t="b"><v>1</v></c>
      <c r="C2"><v>990</v></c>
    </row>
  </sheetData>
</worksheet>`;

		const sheet2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData/>
</worksheet>`;

		const sheet3Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Métrica</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Valor</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>Total Geral</t></is></c>
      <c r="C2"><v>990</v></c>
    </row>
  </sheetData>
</worksheet>`;

		const file = makeXlsxFile({
			"xl/workbook.xml": workbookXml,
			"xl/_rels/workbook.xml.rels": relsXml,
			"xl/sharedStrings.xml": sharedStringsXml,
			"xl/worksheets/sheet1.xml": sheet1Xml,
			"xl/worksheets/sheet2.xml": sheet2Xml,
			"xl/worksheets/sheet3.xml": sheet3Xml,
		});

		const res = await converter.convert(file);
		expect(res.isRight()).toBe(true);
		if (!res.isRight()) return;

		const pages = splitMarkdownPages(res.value.text);
		expect(pages).toHaveLength(2);
		expect(pages[0]).toContain("## Vendas");
		expect(pages[0]).toContain(
			"| Produto | Pago | Total |\n| --- | --- | --- |\n| Licença Anual | TRUE | 990 |",
		);
		expect(pages[1]).toContain("## Resumo");
		expect(pages[1]).toContain(
			"| Métrica |  | Valor |\n| --- | --- | --- |\n| Total Geral |  | 990 |",
		);
	});
});
