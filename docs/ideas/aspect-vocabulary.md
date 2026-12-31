# Vocabulário dos aspectos

## Problema

Os aspectos já definem esquema e regras de validação, mas dizem pouco sobre o significado de cada
termo. Hoje um aspecto tem `title` e uma `description` opcional; uma propriedade tem só `title`.
Agentes (RAG, classificador), pesquisa e UI dependem desse texto para distinguir termos parecidos,
como factura e pró-forma, ou data de emissão e data de recepção.

## Decisão

Acrescentar três campos opcionais, inspirados no SKOS, e uma `description` opcional nas
propriedades. Nenhum é obrigatório, por isso os aspectos
existentes continuam válidos.

| Campo | Forma | Aspecto | Propriedade | SKOS |
| --- | --- | --- | --- | --- |
| `labels` | `{ [língua]: string }` | sim | sim | `prefLabel` noutras línguas |
| `aliases` | `string[]` | sim | sim | `altLabel` + `hiddenLabel` |
| `scopeNote` | `string` | sim | não | `scopeNote` |
| `description` | `string` | já existe | nova | `definition` |

- `title` continua a ser a etiqueta principal, na língua do tenant. `labels` dá as outras línguas,
  com chaves BCP 47 (`pt`, `en`, `pt-AO`).
- `aliases` é uma lista única, sem separação por língua: sinónimos, siglas e variantes de escrita,
  por exemplo `["FT", "fatura", "fatura comercial"]`. Sem valores vazios e sem repetidos, ignorando
  maiúsculas e espaços.
- `scopeNote` diz o que o aspecto inclui e não inclui, por exemplo "Não inclui facturas pró-forma
  nem notas de crédito". Uma só nota, na língua do tenant, sem tradução por enquanto.
- `description` nas propriedades define a propriedade e cobre o seu âmbito; por isso não há
  `scopeNote` nas propriedades.
- A `description` do aspecto continua opcional, para não partir os aspectos existentes. O upload
  emite um aviso quando falta, porque o agente RAG depende dela.
- `equivalentTo` (equivalência com vocabulários externos, como schema.org) fica de fora: não é
  necessário.

Exemplo:

```ts
{
	uuid: "invoice",
	title: "Factura",
	description: "Documento fiscal emitido pelo vendedor para titular uma venda e exigir o seu pagamento.",
	labels: { en: "Invoice" },
	aliases: ["FT", "fatura", "fatura comercial"],
	scopeNote: "Não inclui facturas pró-forma nem notas de crédito.",
	properties: [{
		name: "date",
		title: "Data de emissão",
		description: "Data impressa no documento. Não é a data de recepção nem a de lançamento.",
		labels: { en: "Issue date" },
		aliases: ["data da factura"],
		type: "date",
	}],
}
```

## Utilização prevista

- Catálogo de aspectos do agente RAG: etiquetas, aliases e notas de âmbito entram no texto que o
  agente recebe, para ligar "FT" a `invoice` sem adivinhar.
- Classificador: as notas de âmbito ajudam a decidir entre aspectos parecidos.
- UI: etiquetas na língua de quem vê; edição dos campos no lightray (repositório à parte).

Os aliases pertencem ao aspecto, não ao nó: procurar "fatura" não encontra por si só os nós com o
aspecto `invoice`. Expandir a pesquisa com aliases (reconhecer o alias e acrescentar o filtro
`aspects contains invoice`) é uma funcionalidade à parte, com risco de falsos positivos em palavras
comuns, e não faz parte desta decisão.

## Impacto

- `src/domain/configuration/aspect_schema.ts` e `aspect_data.ts`, com validação Zod.
- Catálogo de aspectos do agente RAG.
- `openapi.yaml`, `docs/nodes-and-aspects.md`, skill `sdk-consumer` e code writer agent.
- Testes do schema e do catálogo.
