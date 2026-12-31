# Plano: skill de planeamento de ontologia no MCP

Estado: aprovado pelo utilizador. Repositório: **antbox**. Etapas: **M1 → M2 → M3**.

## 0. Protocolo

O mesmo das etapas anteriores (ver `docs/ideas/extract-properties-plan.md`, secção 0):

- etapas por ordem; no fim de cada uma, `bun run fmt`, `fmt:check`, `lint`, `typecheck` e `test` a
  passar, sem avisos novos;
- um commit local por etapa (conventional commits, sem referências a Claude ou a agentes), **nunca
  push nem deploy**;
- aviso ao Claude do antbox: `ETAPA M<n> CONCLUÍDA — commit <sha>. Resumo: … Testes: … Decisões
  tomadas fora do plano: …`;
- correcções de uma etapa chegam no fim da seguinte, num commit `fix(...)` separado;
- nunca chamadas reais a modelos.

## Objectivo

Um utilizador abre um cliente MCP (Claude Desktop, Claude Code, …) ligado ao Antbox com uma chave
de API e invoca "Planear ontologia". O modelo do cliente conduz uma conversa em quatro fases,
começa uma ontologia nova ou expande a existente, lê até 20 documentos de exemplo, negoceia as
classes e as propriedades, propõe as localizações com exemplos reais e termina com o upload para o
Antbox e/ou a exportação para OWL e SHACL.

Quem lê os documentos e conversa é o modelo do **cliente**. O Antbox fornece o texto do skill, as
regras e as ferramentas.

---

## Etapa M1 — MCP: prompts e ferramentas de aspectos

Ficheiros principais: `src/adapters/mcp/mcp_server.ts`, `src/adapters/mcp/mcp_http_handler.ts`,
`docs/mcp.md`.

### M1.1 Prompts

- `server/discover` passa a anunciar `prompts: {}` quando `toolsEnabled` (com autenticação). Sem
  autenticação não há prompts, porque o skill precisa das ferramentas.
- `prompts/list` devolve a lista de prompts registados. Nesta etapa a lista é alimentada por um
  registo simples (`mcpPrompts`), ainda vazio ou com um prompt de teste; o prompt real chega na M3.
- `prompts/get` com `params: { name, arguments? }` devolve
  `{ description, messages: [{ role: "user", content: { type: "text", text } }] }`.
  Nome desconhecido → erro JSON-RPC `invalid params`.
- O cabeçalho `Mcp-Name` é obrigatório em `prompts/get` e tem de coincidir com `params.name`, como
  em `tools/call` e `resources/read`. Actualizar a tabela de cabeçalhos em `docs/mcp.md`.
- Cache: `prompts/list` com a mesma política de `tools/list` (privada).

### M1.2 Ferramentas novas

Todas usam as verificações de autorização existentes e o mesmo formato de resultado das ferramentas
`nodes.*`.

**`aspects.list`**

```json
{ "withUsage": true }
```

Devolve, para cada aspecto: `uuid`, `title`, `description`, `extends`, número de propriedades
próprias, `locations` (sim/não) e, com `withUsage`, o número de nós **que o utilizador pode ler**
com esse aspecto ou um descendente (`aspects contains-any D(x)`, contagem sem carregar os nós).

**`aspects.get`**

```json
{ "uuid": "invoice" }
```

Devolve o `AspectData` completo e as **propriedades efectivas** (as próprias e as herdadas), cada
uma com a chave completa e o aspecto que a define.

**`aspects.validate`**

```json
{ "aspects": [ { "uuid": "document", "title": "Documento", "properties": [] }, { "uuid": "invoice", "...": "..." } ] }
```

Valida um **rascunho** (um conjunto de aspectos novos ou alterados) sem gravar nada:

- cada aspecto passa por `parseAspectUpload` e pelas mesmas validações do upload;
- a hierarquia usada é a existente com o rascunho por cima (os aspectos do rascunho substituem os
  gravados com o mesmo uuid), de forma a validar `extends`, ciclos, refinamentos, filtros,
  localizações e `target` entre aspectos do próprio rascunho;
- `createdTime`/`modifiedTime` podem faltar no rascunho (preenchidos internamente);
- resposta: `{ "valid": false, "results": [{ "uuid": "invoice", "errors": ["…"], "warnings": ["…"] }] }`.

Implementar como método do `AspectsService` (`validateDraft(ctx, drafts)`), reutilizando a validação
de `#validateAndSave` sem a parte de gravar. Disponível para qualquer utilizador autenticado.

**`aspects.upload`**

```json
{ "aspects": [ "…" ] }
```

Só administradores (403 para os outros):

1. valida o conjunto inteiro com `validateDraft`; havendo erros, não grava nada e devolve-os;
2. grava por ordem topológica (pais antes dos filhos), com a semântica do upload actual (um uuid
   existente é substituído);
3. se uma gravação falhar a meio, pára e devolve quais foram gravados e qual falhou (o upload não é
   atómico; documentar);
4. resposta: `{ "saved": ["document", "invoice"], "warnings": { "invoice": ["…"] } }`.

**`nodes.content`**

```json
{ "uuid": "n1", "maxChars": 20000 }
```

Devolve o texto indexado do nó (`nodeService.getContents`, corpo sem o frontmatter), truncado a
`maxChars` (por omissão 20 000, máximo 60 000, por code points), com `truncated: true|false`. Nó
sem conteúdo indexado → `{ "text": "", "indexed": false }`.

### M1.3 Testes

- discover com e sem autenticação (prompts só com autenticação);
- `prompts/list` e `prompts/get` (nome desconhecido, `Mcp-Name` em falta ou diferente);
- cada ferramenta: caminho feliz, argumentos inválidos, permissões (`aspects.upload` por não
  administrador → erro; `withUsage` só conta nós legíveis; `nodes.content` de nó ilegível → erro);
- `aspects.validate` com rascunho que estende um aspecto existente, com ciclo, com refinamento que
  alarga, com `target` para um aspecto do rascunho, com localização inválida;
- `aspects.upload` grava pais antes dos filhos; erro de validação não grava nada.

### M1.4 Documentação

`docs/mcp.md`: métodos suportados, cabeçalhos, catálogo de ferramentas e prompts.

Commit: `feat(mcp): add prompts and aspect tools`.

---

## Etapa M2 — Exportação para OWL e SHACL

### M2.1 Endpoints

- `GET /v2/aspects/-/export?format=owl|shacl` → os aspectos gravados.
- `POST /v2/aspects/-/export` com `{ "format": "owl" | "shacl", "aspects": [ … ] }` → um rascunho
  (validado como em `aspects.validate`; com erros → 400 com os erros).
- Resposta `text/turtle; charset=utf-8` (com `fileResponse` ou `Response` de texto, conforme as
  convenções do repositório).
- Qualquer utilizador autenticado. `openapi.yaml` actualizado no mesmo commit.
- Ferramenta MCP `aspects.export` com `{ format, aspects? }`, que devolve o Turtle como texto.

### M2.2 Correspondência

Base dos IRIs: `urn:antbox:aspect:` para classes e `urn:antbox:property:` para propriedades. Um
parâmetro opcional `baseIri` substitui o prefixo (`<baseIri>aspect/` e `<baseIri>property/`).

**OWL (RDFS + OWL leve)**

| Antbox                          | OWL/RDFS                                                                   |
| ------------------------------- | -------------------------------------------------------------------------- |
| aspecto                         | `owl:Class`                                                                |
| `title`                         | `rdfs:label` (sem língua) e `skos:prefLabel`                               |
| `labels` (`{"en": "Invoice"}`)  | `rdfs:label "Invoice"@en`                                                  |
| `description`                   | `rdfs:comment`                                                             |
| `scopeNote`                     | `skos:scopeNote`                                                           |
| `aliases`                       | `skos:altLabel`                                                            |
| `extends`                       | `rdfs:subClassOf`                                                          |
| propriedade própria, escalar    | `owl:DatatypeProperty`, `rdfs:domain` o aspecto, `rdfs:range` o tipo XSD   |
| propriedade `uuid` com `target` | `owl:ObjectProperty`, `rdfs:range` o alvo (vários → `owl:unionOf`)         |
| propriedade `uuid` sem `target` | `owl:ObjectProperty` sem `rdfs:range`                                      |
| `title`/`description` da prop.  | `rdfs:label`/`rdfs:comment`                                                |

Tipos: `string` → `xsd:string`, `number` → `xsd:decimal`, `boolean` → `xsd:boolean`, `date` →
`xsd:date` (ou `xsd:dateTime` se o schema aceitar data e hora; seguir `aspects.ts`), `object` →
`rdfs:Literal`, `array` → o tipo de `arrayType`.

IRI de uma propriedade: `urn:antbox:property:<aspecto-que-a-define>/<nome>`, por exemplo
`urn:antbox:property:document/date`.

**SHACL**

Uma `sh:NodeShape` por aspecto, com `sh:targetClass` a classe e um `sh:property` por propriedade
**efectiva** (incluindo as herdadas, para que cada forma seja completa):

| Antbox                     | SHACL                                                            |
| -------------------------- | ---------------------------------------------------------------- |
| `required`                 | `sh:minCount 1`                                                  |
| escalar (não array)        | `sh:maxCount 1`                                                  |
| `minItems` / `maxItems`    | `sh:minCount` / `sh:maxCount`                                    |
| tipo                       | `sh:datatype` (escalares) ou `sh:class` (uuid com `target`)      |
| `validationList`           | `sh:in ( … )`                                                    |
| `validationRegex`          | `sh:pattern`                                                     |
| refinamentos               | aplicados na forma do aspecto que refina (já efectivos)          |
| `title` / `description`    | `sh:name` / `sh:description`                                     |

Não exportados (documentar): `filters`, `validationFilters`, `locations`, `locationPolicy`,
`onDelete`, `readonly`, `searchable`, `defaultValue`, `contentType`.

### M2.3 Exemplo (OWL, excerto)

```turtle
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

<urn:antbox:aspect:invoice> a owl:Class ;
	rdfs:label "Factura" , "Invoice"@en ;
	rdfs:comment "Documento fiscal emitido a um cliente." ;
	skos:altLabel "fatura" ;
	rdfs:subClassOf <urn:antbox:aspect:document> .

<urn:antbox:property:invoice/customer> a owl:ObjectProperty ;
	rdfs:label "Cliente" ;
	rdfs:domain <urn:antbox:aspect:invoice> ;
	rdfs:range <urn:antbox:aspect:client> .
```

### M2.4 Implementação e testes

- Gerador puro no domínio (`src/domain/aspects/aspect_export.ts`) a partir de uma
  `AspectHierarchySnapshot`, sem dependências novas; escape correcto de literais Turtle (aspas,
  barras, quebras de linha) e ordem determinística (por uuid).
- Testes com uma hierarquia de exemplo (`document`, `invoice extends document`, `client`, herança
  múltipla, refinamento, lista, regex, `target` múltiplo): saída OWL e SHACL comparadas com ficheiros
  esperados em `testdata/`; literais com caracteres especiais; rascunho inválido → 400.
- `docs/nodes-and-aspects.md`: secção "Exportação".

Commit: `feat(aspects): export aspects as OWL and SHACL`.

---

## Etapa M3 — O skill `ontology-planner`

### M3.1 Onde vive

- `src/application/ai/builtin_skills/ontology-planner/SKILL.md`, com referências em
  `references/` (por exemplo `references/aspect-reference.md` e `references/rules.md`). Fica também
  disponível para os agentes internos do Antbox, como os outros skills embutidos.
- No MCP:
  - prompt `ontology-planner` em `prompts/list`, com o argumento opcional `mode` (`new` ou
    `expand`); `prompts/get` devolve o texto do `SKILL.md` com as referências anexadas;
  - recurso `antbox://skills/ontology-planner` (`text/markdown`) com o mesmo texto.
- O texto é lido do ficheiro em tempo de execução (ou embutido na compilação), nunca duplicado.

### M3.2 Conteúdo do skill

Escrito em inglês (instruções para o modelo), a conversar com o utilizador na língua dele.

**Fase 0 — Modo.** Chamar `aspects.list` com `withUsage`. Se não houver aspectos, modo "nova". Se
houver, mostrar a ontologia actual (classes, hierarquia, uso) e perguntar se o utilizador quer
expandi-la ou começar uma área nova. O argumento `mode` do prompt salta a pergunta.

**Fase 1 — Levantamento.**

1. Modo "nova": pedir a descrição do contexto (organização, processos, que documentos circulam,
   para que serve a classificação). Modo "expandir": perguntar o que falta na ontologia actual.
2. Pedir os documentos de exemplo, **no máximo 20** no total, de duas fontes que podem ser
   combinadas:
   - caminhos de PDFs no computador do utilizador (lidos pelo cliente);
   - documentos do Antbox: uma pasta ou uma pesquisa (`nodes.list`, `nodes.find`), lidos com
     `nodes.content`.

   Se o utilizador der mais de 20, ler só os primeiros 20 e dizê-lo. Ler primeiro o início de cada
   documento (por exemplo as duas primeiras páginas) e só aprofundar quando for preciso.
3. Analisar os documentos **sem mostrar ao utilizador** a classificação que lhe parece certa.
   Perguntar que classes ele acha que são precisas. Lembrar o limite: **máximo 10 classes, ideal
   5**.

**Fase 2 — Negociação e inventário.**

1. Comparar as classes do utilizador com o que os documentos mostram e apresentar uma proposta:
   o que coincide, o que falta, o que pode ser junto ou separado.
2. Negociar: que classes ficam, a nomenclatura (uuid em kebab-case, títulos na língua do
   utilizador, `labels` noutras línguas), a hierarquia (`extends`) e as relações entre classes
   (propriedades `uuid` com `target`).
3. Fechar o inventário (tabela com uuid, título, pai, uma frase de descrição) e pedir confirmação.

**Fase 3 — Detalhe, classe a classe.** Para cada classe, o agente **sugere primeiro** e depois
espera as alterações do utilizador:

- classe: `uuid`, `title`, `description`, `scopeNote`, `aliases`, `labels`, `extends`, `filters`
  (por exemplo o tipo de ficheiro), `refinements` das propriedades herdadas;
- cada propriedade **própria**: `name`, `title`, `description`, `type` (e `arrayType`),
  `required`, `validationList`, `validationRegex`, `defaultValue`, `readonly`, `searchable`, e para
  relações `target`, `minItems`, `maxItems`, `onDelete`;
- **localizações**: propor `locations` e `locationPolicy`, mostrando para 2 ou 3 dos documentos
  lidos o caminho e o título que teriam (por exemplo
  `/Facturas/2026/2026-08-15 - Clínica Ve.pdf`), com a sintaxe `{campo, formato}` (LDML para datas,
  printf para texto e números);
- sugerir, no fim, uma pasta de entrada com `extractProperties` para a classificação automática.

As sugestões baseiam-se no levantamento e nas fases anteriores.

**Rascunho.** Manter o rascunho completo como JSON de aspectos (o formato do upload) num ficheiro
local `ontology-draft.json`, se o cliente puder escrever ficheiros; senão, na conversa. Actualizar
depois de cada classe e chamar `aspects.validate` para apanhar erros cedo.

**Fase 4 — Resumo e saída.**

1. Resumo: tabela de classes, hierarquia, relações, propriedades por classe e localizações.
2. `aspects.validate` sem erros (corrigir com o utilizador os que houver; mostrar os avisos).
3. Perguntar o que fazer:
   - upload para o Antbox (`aspects.upload`; exige chave de administrador);
   - exportação para OWL e/ou SHACL (`aspects.export`), gravando os ficheiros `.ttl` localmente se o
     cliente puder;
   - as duas.

**Regras do Antbox** (em `references/rules.md`, para nunca propor modelos impossíveis):

- um nó só pode ter um aspecto de cada ramo da hierarquia;
- herança com `extends` (pode ser múltipla, sem ciclos); refinamentos só apertam regras;
- `target`, `minItems`, `maxItems` e `onDelete` só em propriedades `uuid` ou `array` de `uuid`;
- `onDelete` por omissão `restrict`; `unset` numa obrigatória é recusado ao apagar;
- não há disjunção, relações inversas, hierarquia de propriedades nem aspectos definidos;
- chaves das propriedades `aspecto:propriedade`; propriedades herdadas usam a chave do aspecto que
  as define;
- localizações: primeira que funciona, `/` final = só pasta, `@` só no título e refere a pasta de
  destino, `/` nos valores passa a `-`, segmentos literais com pelo menos 3 caracteres;
- limites do skill: 20 documentos, 10 classes (ideal 5).

**`references/aspect-reference.md`**: gerado a partir de `aspect_schema.ts` (todos os campos de
aspecto, de propriedade e de refinamento, com tipos e restrições) e um exemplo completo
(`document`, `invoice extends document`, `client`), para o modelo produzir JSON válido.

### M3.3 Testes

- o skill aparece em `prompts/list` e como recurso; `prompts/get` devolve o texto do ficheiro com as
  referências e respeita `mode`;
- o exemplo de `references/aspect-reference.md` passa em `aspects.validate` (teste que extrai o JSON
  do Markdown e o valida), para o exemplo nunca ficar desactualizado;
- o skill é carregado pelo `skills_loader` como os outros embutidos.

### M3.4 Documentação

`docs/mcp.md` (prompts e o skill), `docs/agent-skills.md` (novo skill embutido).

Commit: `feat(mcp): add ontology planner skill`.
