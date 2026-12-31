import { describe, it } from "bdd";
import { expect } from "expect";
import { HtmlConverter } from "./html_converter.ts";

describe("HtmlConverter", () => {
	const converter = new HtmlConverter();

	it("supports text/html only", () => {
		expect(converter.supports("text/html")).toBe(true);
		expect(converter.supports("text/html; charset=utf-8")).toBe(true);
		expect(converter.supports("text/plain")).toBe(false);
	});

	it("strips scripts/styles/templates and converts semantic HTML into clean Markdown", async () => {
		const html = `<!doctype html>
<html>
<head>
  <style>body { color: red; }</style>
  <script>alert("xss")</script>
</head>
<body>
  <h1>Relatório Anual</h1>
  <p>Resumo com <strong>negrito</strong>, <em>itálico</em>, <code>valor</code> e <a href="https://example.org">link</a>.</p>
  <noscript>Ignorado</noscript>
  <template><p>Template ignorado</p></template>
  <h2>Lista</h2>
  <ul>
    <li>Item A
      <ol>
        <li>Sub 1</li>
        <li>Sub 2</li>
      </ol>
    </li>
    <li>Item B</li>
  </ul>
  <blockquote><p>Nota importante.</p></blockquote>
  <pre><code class="language-ts">const total = 100;</code></pre>
  <hr />
  <table>
    <thead><tr><th>Mês</th><th>Valor</th></tr></thead>
    <tbody>
      <tr><td>Jan</td><td>100</td></tr>
      <tr><td>Fev</td><td>200</td></tr>
    </tbody>
  </table>
</body>
</html>`;

		const file = new File([html], "report.html", { type: "text/html" });
		const result = await converter.convert(file);
		expect(result.isRight()).toBe(true);
		if (!result.isRight()) return;

		const md = result.value.text;
		expect(md).not.toContain("alert(");
		expect(md).not.toContain("color: red");
		expect(md).not.toContain("Ignorado");
		expect(md).not.toContain("Template ignorado");

		expect(md).toContain("# Relatório Anual");
		expect(md).toContain(
			"Resumo com **negrito**, *itálico*, `valor` e [link](https://example.org).",
		);
		expect(md).toContain("- Item A\n  1. Sub 1\n  2. Sub 2\n- Item B");
		expect(md).toContain("> Nota importante.");
		expect(md).toContain("```ts\nconst total = 100;\n```");
		expect(md).toContain("---");
		expect(md).toContain("| Mês | Valor |\n| --- | --- |\n| Jan | 100 |\n| Fev | 200 |");
	});
});
