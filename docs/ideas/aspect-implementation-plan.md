# Plano de implementação: modelo de aspectos

Este plano é a especificação de trabalho. As decisões e a sua justificação estão em
`docs/ideas/aspect-vocabulary.md`, `aspect-relations.md`, `aspect-model-checks.md`,
`aspect-inheritance.md` e `aspect-locations.md`; lê-os antes de começar. `aspect-future.md` lista o
que **não** é para implementar. Em caso de conflito, este plano prevalece.

## 0. Regras de trabalho

### Processo

- Quatro etapas, por esta ordem: **1 Vocabulário**, **2 Relações**, **3 Herança**, **4
  Localizações**. Cada etapa depende das anteriores.
- No fim de cada etapa, antes de avisar:
  1. `bun run fmt`, `bun run fmt:check`, `bun run lint` (sem avisos novos), `bun run typecheck`,
     `bun run test` (tudo a passar).
  2. Commit local com conventional commits (`feat(aspects): …`). **Nunca** referir Claude, agy ou
     qualquer agente na mensagem. Adicionar os ficheiros por caminho explícito; **nunca**
     `git add -A` nem `git add .`. Não incluir nada de `docs/ideas/`.
  3. **Nunca** fazer push, deploy, nem tocar no servidor.
  4. Avisar o revisor (o agente Claude no pane `w6:p2`):

     ```bash
     herdr agent prompt w6:p2 "ETAPA <n> CONCLUÍDA — commit <sha>. Resumo: <3-6 linhas>. Testes: <n pass / 0 fail>. Decisões tomadas fora do plano: <lista ou 'nenhuma'>."
     ```

  5. Terminar o turno e esperar pela resposta do revisor antes de começar a etapa seguinte. A
     resposta traz "continua" e, a partir da etapa 2, as correcções da etapa anterior. Aplica essas
     correcções primeiro, num commit próprio (`fix(aspects): …`), e só depois começa a etapa nova.
- Depois da etapa 4, o revisor envia as correcções finais. Aplica-as, faz commit e avisa com
  `CORRECÇÕES FINAIS CONCLUÍDAS — commit <sha>`.
- Se encontrares uma ambiguidade que este plano não resolve, escolhe a opção mais simples e
  conservadora, regista-a no aviso ("Decisões tomadas fora do plano") e continua. Não esperes.

### Convenções do repositório

- Lê `AGENTS.md`. Bun + TypeScript, arquitectura hexagonal, `Either` em vez de excepções, Zod para
  validação, dprint (tabs, largura 100), oxlint.
- `Bun.*` só em `src/adapters/hono/serve.ts` e testes.
- Testes ao lado do código (`foo_test.ts` junto de `foo.ts`). Cada comportamento novo tem pelo menos
  um teste; cada erro novo tem um teste que o provoca.
- Qualquer endpoint novo ou alteração de payload actualiza `openapi.yaml` no mesmo commit.
- Documentação a actualizar em cada etapa, quando aplicável: `docs/nodes-and-aspects.md`,
  `docs/node-querying.md`, `docs/llms.md`, a skill `sdk-consumer` (procura `SKILL.md`) e o prompt do
  code writer agent (`code_writer_agent.ts`). Procura com `grep -rn "validationFilters" docs src` os
  sítios que descrevem aspectos.

### Mapa do código

| Área                                      | Ficheiro                                                |
| ----------------------------------------- | ------------------------------------------------------- |
| Tipos do aspecto                          | `src/domain/configuration/aspect_data.ts`               |
| Schema Zod do upload                      | `src/domain/configuration/aspect_schema.ts`             |
| Validação de valores, `isEmptyValue`      | `src/domain/aspects/aspects.ts`                         |
| Erros de propriedades                     | `src/domain/nodes/property_errors.ts`                   |
| Serviço de aspectos (CRUD)                | `src/application/aspects/aspects_service.ts`            |
| Handler de upload (`parseAspectUpload`)   | `src/api/aspects_handlers.ts`                           |
| Validação de nós contra aspectos          | `src/application/nodes/node_aspect_rules.ts`            |
| Create / update / delete / copy de nós    | `src/application/nodes/node_service.ts`                 |
| Pesquisas                                 | `src/application/nodes/find_service.ts`                 |
| Filtros em memória (com `@`)              | `src/application/nodes/parent_filters.ts`               |
| Filtros: schema, operadores, `${campo}`   | `src/domain/nodes/node_filter.ts`, `nodes_filters.ts`   |
| Catálogo de aspectos do agente RAG        | `src/application/ai/aspect_catalog.ts`                  |
| Contexto elevado (sistema)                | `src/application/security/elevated_context.ts`          |
| Montagem dos serviços por tenant          | `src/setup/setup_tenants.ts`                            |
| Features e workflows (avaliam filtros)    | `features_engine.ts`, `workflow_instances_engine.ts`    |

Atenção: `parseAspectUpload` copia campos um a um. **Cada campo novo do aspecto tem de passar por
lá**, senão é descartado antes do schema.

### Avisos no upload de aspectos (mecanismo comum)

Algumas verificações dão aviso em vez de erro. Mecanismo, criado na etapa 1 e reutilizado depois:

- Função pura `aspectWarnings(aspect: AspectData, all: AspectData[]): string[]` em
  `src/domain/aspects/aspect_warnings.ts`.
- `AspectsService.createAspect` devolve o aspecto gravado e os avisos. Sugestão: tipo
  `AspectUploadResult = AspectData & { warnings?: string[] }`, em que `warnings` **não** é gravado.
- A resposta HTTP 200 do upload inclui `"warnings": [...]` quando houver avisos. Documentar em
  `openapi.yaml` (campo opcional na resposta de `createAspect`).
- Os avisos também vão para `Logger.warn`.

---

## Etapa 1: Vocabulário

### Especificação

Campos novos, todos opcionais:

| Campo         | Onde                  | Tipo                       | Regras                                                                                         |
| ------------- | --------------------- | -------------------------- | ---------------------------------------------------------------------------------------------- |
| `labels`      | aspecto e propriedade | `Record<string, string>`   | chaves BCP 47 (`^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$`); valores aparados, não vazios               |
| `aliases`     | aspecto e propriedade | `string[]`                 | valores aparados, não vazios; sem repetidos ignorando maiúsculas e espaços (`"FT"` ≡ `" ft "`) |
| `scopeNote`   | só aspecto            | `string`                   | aparado, não vazio                                                                             |
| `description` | propriedade (nova)    | `string`                   | aparado, não vazio                                                                             |

A `description` do aspecto já existe e continua opcional.

**Payload de exemplo:**

```json
{
	"uuid": "invoice",
	"title": "Factura",
	"description": "Documento fiscal emitido pelo vendedor para titular uma venda e exigir o seu pagamento.",
	"labels": { "en": "Invoice" },
	"aliases": ["FT", "fatura", "fatura comercial"],
	"scopeNote": "Não inclui facturas pró-forma nem notas de crédito.",
	"filters": [],
	"properties": [
		{
			"name": "date",
			"title": "Data de emissão",
			"description": "Data impressa no documento. Não é a data de recepção nem a de lançamento.",
			"labels": { "en": "Issue date" },
			"aliases": ["data da factura"],
			"type": "date"
		}
	]
}
```

**Erros (400):**

- `aliases: ["FT", " ft "]` → `aliases: duplicate alias 'ft'`.
- `labels: { "português": "Factura" }` → `labels: 'português' is not a BCP 47 language tag`.
- `labels: { "en": "  " }`, `scopeNote: ""`, `description: ""` (propriedade) → valor vazio.

**Avisos:** aspecto sem `description` → `Aspect 'invoice' has no description; the RAG agent works better with one`.

**Catálogo do agente** (`aspect_catalog.ts`): passa a mostrar, de forma compacta e dentro do limite
`MAX_CATALOG_CHARS`:

```
- invoice (Factura) — Documento fiscal emitido pelo vendedor… [aliases: FT, fatura, fatura comercial] [scope: Não inclui facturas pró-forma nem notas de crédito.]
  - date "Data de emissão": date — Data impressa no documento… [aliases: data da factura]
```

Descrições truncadas a ~160 caracteres com `…`. `labels` não entram no catálogo.

### Frentes de trabalho

1. Domínio: `aspect_data.ts`, `aspect_schema.ts` (Zod, mensagens de erro acima).
2. API: `parseAspectUpload` passa os campos novos; resposta com `warnings`.
3. Mecanismo de avisos (secção 0) e o aviso de `description` em falta.
4. Catálogo do agente.
5. `openapi.yaml` (`Aspect`, `AspectProperty`, `CreateAspectRequest`, resposta de upload) e
   documentação.
6. Testes: schema (aceita, recusa cada regra), upload HTTP com os campos novos de ida e volta
   (`GET` devolve-os), aviso presente/ausente, catálogo.

### Critérios de aceitação

- Um aspecto com todos os campos novos é gravado e lido sem perdas.
- Um aspecto antigo (sem nenhum campo novo) continua válido e sem erros.
- Cada regra da tabela tem um teste de recusa.

---

## Etapa 2: Relações e verificações base

### 2.1 `target`

```json
{ "name": "process", "title": "Processo", "type": "uuid", "target": "process" }
{ "name": "documents", "title": "Documentos", "type": "array", "arrayType": "uuid", "target": ["invoice", "receipt"] }
```

- `target?: string | string[]`. Só em `type: "uuid"` ou `type: "array"` com `arrayType: "uuid"`.
  Noutros tipos → erro `target is only allowed on uuid properties`.
- Lista vazia ou com repetidos → erro. Cada valor segue o formato de uuid de aspecto.
- Na gravação de um nó: cada nó referido tem de ter **um** dos aspectos de `target` (ter vários
  também serve). Senão → `ValidationError` com um erro novo, por exemplo
  `PropertyTargetError("Processo", ["process"], "<uuid referido>")`, mensagem
  `Property 'Processo' must reference a node with aspect process; '<uuid>' has none`.
- Um `target` que não existe não é erro no upload (os aspectos podem ser criados por qualquer
  ordem): é **aviso**, `Property 'invoice:process' targets unknown aspect 'proces'`. Na gravação de
  nós, falha como qualquer nó que não tenha o aspecto.
- Na etapa 3, "ter o aspecto" passa a incluir os descendentes (ver 3.6).

### 2.2 `minItems` e `maxItems`

```json
{ "name": "documents", "title": "Documentos", "type": "array", "arrayType": "uuid", "required": true, "maxItems": 5 }
```

- Só em `type: "array"`. Inteiros. `minItems >= 1`, `maxItems >= 2`, `maxItems >= minItems`.
  Violações → erro no upload, com mensagens explícitas.
- `required: true` sem `minItems` comporta-se como `minItems: 1` (não é preciso gravar o valor).
- Na gravação de um nó: com o array não vazio, `length < minItems` ou `length > maxItems` → erros
  novos (`PropertyMinItemsError`, `PropertyMaxItemsError`).
- `minItems` sem `required`: um array ausente ou vazio é aceite; com valor, precisa de pelo menos N.

### 2.3 Array vazio é valor vazio

- `Aspects.isEmptyValue` e `#isMissingValue` (em `aspects.ts`) passam a tratar `[]` como vazio, para
  qualquer propriedade `array`.
- Consequências: `required` com `[]` → `PropertyRequiredError`; `#addProperty` em
  `node_aspect_rules.ts` deixa de gravar `[]` (cai para o `defaultValue`, que nunca é array, logo a
  propriedade fica ausente); `filterReadonly` trata `[]` gravado como "sem valor".
- Testes: required + `[]` recusado; não required + `[]` gravado como ausente.
- Contrato com o lightray: como o update junta as propriedades, enviar `null` numa propriedade é
  a forma de limpar um valor gravado. `null` tem de continuar a ser aceite como "sem valor".

### 2.4 `onDelete`

```json
{ "name": "process", "title": "Processo", "type": "uuid", "target": "process", "onDelete": "unset" }
```

- `onDelete?: "restrict" | "unset"`, só em propriedades uuid ou uuid[]. Por omissão `restrict`.
- Ao apagar um nó X (`NodeService.delete`), **antes** de apagar qualquer coisa:
  1. Calcula o conjunto de nós a apagar: X e, se for pasta, todos os descendentes.
  2. Para cada propriedade uuid/uuid[] de todos os aspectos (lista do `configRepo`), **sem filtrar
     por `target`** (um nó pode ter perdido o aspecto depois de ser referido), procura no repositório (sem
     permissões) os nós que o referem: `["<aspect>:<prop>", "==", X]` para uuid,
     `["<aspect>:<prop>", "contains", X]` para uuid[]. Faz isto para cada nó a apagar.
  3. Ignora as referências vindas de nós que também vão ser apagados nesta operação.
  4. Se alguma referência for por uma propriedade `restrict` → recusa com `BadRequestError`:
     `Cannot delete '<título>': referenced by invoice:process in 'FT 2026/123', 'FT 2026/124' (and 3 more)`.
  5. Se for `unset` mas a propriedade for `required`, ou tirar o uuid deixar o array abaixo de
     `minItems` (ou de 1, se `required`) → recusa da mesma forma, com a razão.
  6. Só depois apaga, e a seguir limpa as referências `unset`: uuid → propriedade removida; uuid[] →
     remove só esse uuid.
- A limpeza corre como sistema: grava directamente no repositório (`node.update` +
  `repository.update`), **sem** verificar permissões, bloqueios (`locked`), workflows nem regras de
  aspecto. Publica um `NodeUpdatedEvent` por nó limpo, com o email do utilizador root
  (`Users.ROOT_USER_EMAIL`) como autor.
- Atenção à recursão actual: `delete` apaga as pastas chamando-se a si próprio para cada filho. A
  verificação tem de ser feita uma vez, no topo, sobre o conjunto completo, e as chamadas recursivas
  não a devem repetir (por exemplo, um parâmetro interno).
- As referências podem estar gravadas como uuid ou como fid (`--fid--<fid>`): procura as duas formas.
- Desempenho: as pesquisas são feitas por propriedade, não por nó, quando possível (por exemplo,
  `["<aspect>:<prop>", "in", [uuids a apagar]]` para uuid). Escolhe a forma que funcione nos quatro
  repositórios; confirma os operadores suportados.

**Testes:** restrict por omissão recusa; restrict explícito recusa; unset limpa uuid; unset tira
só um uuid de um array; unset em required recusa; unset abaixo de minItems recusa; pasta com
referências internas apaga-se; nó bloqueado que refere é limpo; evento publicado; nó sem referências
apaga-se como antes.

### 2.5 Verificações do modelo (parte desta etapa)

No upload do aspecto (erros 400, salvo indicação):

| Verificação                                              | Exemplo recusado                                            |
| -------------------------------------------------------- | ----------------------------------------------------------- |
| Valor de `validationList` que falha o `validationRegex`  | `validationList: ["2026"]`, `validationRegex: "^[A-Z]+$"`    |
| `minItems > maxItems`                                    | `minItems: 3, maxItems: 2`                                  |
| `filters` contraditórios num grupo AND                   | `[["mimetype","==","application/pdf"],["mimetype","==","image/png"]]` |
| idem                                                     | `[["aspects","contains","a"],["aspects","not-contains","a"]]` |
| idem                                                     | `[["x","==","1"],["x","!=","1"]]`                           |
| idem                                                     | `[["x","in",["a"]],["x","in",["b"]]]`                       |

Só estes casos simples: o mesmo campo, no mesmo grupo AND, com literais incompatíveis. Num filtro 2D,
o aspecto só é recusado se **todos** os grupos forem contraditórios. Implementação sugerida: função
pura `contradictoryGroups(filters)` em `src/domain/nodes/`, testada à parte.

Aviso (não erro): `target` desconhecido (2.1).

### Frentes de trabalho

1. Domínio: schema (`target`, `minItems`, `maxItems`, `onDelete`), erros novos, `isEmptyValue`.
2. Validação de nós: `target`, `minItems`/`maxItems` em `node_aspect_rules.ts`/`aspects.ts`.
3. Integridade ao apagar em `node_service.ts` (pode ir para um módulo novo, por exemplo
   `node_references.ts`).
4. Verificações do modelo e aviso de `target`.
5. API, `openapi.yaml`, documentação (incluindo a mudança de `[]`).
6. Testes.

### Critérios de aceitação

- Apagar um nó referido por uma propriedade sem `onDelete` é recusado (mudança de comportamento:
  hoje é aceite). Documentar no `openapi.yaml` (`deleteNode`) e na documentação.
- Nenhuma operação deixa referências penduradas, salvo nós referidos que já não existiam antes.

---

## Etapa 3: Herança

### 3.1 `extends` e regras

```json
{ "uuid": "document", "title": "Documento", "filters": [], "properties": [
	{ "name": "date", "title": "Data", "type": "date", "required": true },
	{ "name": "status", "title": "Estado", "type": "string", "validationList": ["draft", "final", "void"] }
] }

{ "uuid": "invoice", "title": "Factura", "extends": ["document"], "filters": [],
	"refinements": { "document:status": { "validationList": ["final", "void"] } },
	"properties": [{ "name": "amount", "title": "Valor", "type": "number", "required": true }] }
```

- `extends?: string[]`: uuids de aspectos **existentes** (erro se não existirem), sem repetidos,
  sem o próprio. Ciclos (directos ou indirectos) → erro `Aspect inheritance cycle: a → b → a`.
- Herança múltipla permitida. Em diamante, cada antepassado conta uma vez.
- Uma propriedade herdada mantém a chave do aspecto que a define: a factura grava `document:date`.
  Não existe `invoice:date`.
- Os `filters` dos antepassados aplicam-se também ao filho (todos têm de ser cumpridos).
- Uma propriedade própria com o mesmo `name` de uma herdada (`invoice:date` ao lado de
  `document:date`) é permitida, com **aviso**.
- Apagar um aspecto que outro estende → erro `Aspect 'document' is extended by: invoice, receipt`.

### 3.2 `refinements`

`refinements?: Record<string, Refinement>`, em que a chave é a chave completa de uma propriedade
**herdada** (`document:status`); chave própria ou inexistente → erro.

```ts
interface Refinement {
	required?: true;
	readonly?: true;
	validationList?: (string | number)[];
	validationRegex?: string;
	validationFilters?: NodeFilters;
	minItems?: number;
	maxItems?: number;
}
```

Só apertam:

| Campo               | Regra                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------- |
| `required`          | só `true`                                                                             |
| `readonly`          | só `true`                                                                             |
| `validationList`    | subconjunto da lista do pai; se o pai não tiver lista, qualquer lista (passa a limitar) |
| `validationRegex`   | acrescenta: o valor tem de cumprir o do pai **e** este                                |
| `validationFilters` | acrescenta: os do pai **e** estes (mesmas regras de `${campo}` e `@`)                 |
| `minItems`          | `>=` ao efectivo do pai                                                               |
| `maxItems`          | `<=` ao efectivo do pai                                                               |

`type`, `arrayType`, `defaultValue`, `target`, `onDelete` não são refináveis (erro se aparecerem).
Refinamentos vindos de vários caminhos acumulam-se. Verificações do modelo desta etapa (erro):
refinamentos de pais diferentes com `validationList` sem valores em comum; `defaultValue` do pai que
falha o refinamento (o nó nunca teria valor válido por omissão) → **aviso**.

### 3.3 Um aspecto por ramo

- Um nó não pode ter ao mesmo tempo um aspecto e um antepassado dele. Com `A → B → C` e `A → D`:
  `[B, D]` e `[C, D]` aceites; `[A, B]`, `[A, C]`, `[A, D]` → `ValidationError`
  `Aspects 'invoice' and 'document' are in the same branch: keep only 'invoice'`.
- Os antepassados **não** são gravados em `aspects`. O FTM grava `aspects: ["invoice"]`.
- Remover `invoice` de um nó remove tudo o que vinha por herança; para manter `document`, o cliente
  tem de o declarar.
- Propriedades aceites na gravação: as próprias de cada aspecto declarado **e** as dos seus
  antepassados. As outras são descartadas (como hoje).

### 3.4 Hierarquia partilhada

Criar um componente por tenant, por exemplo `AspectHierarchy` (em `src/application/aspects/`), que:

- carrega todos os aspectos do `configRepo` e calcula: antepassados, descendentes, propriedades
  efectivas (próprias + herdadas, com refinamentos acumulados), resolução de chaves (3.6);
- é invalidado (ou recarregado) sempre que um aspecto é gravado ou apagado;
- é injectado em `AspectsService`, `NodeAspectRules`, `NodeService`/`FindService`, `parent_filters`
  e onde mais for preciso. Ajustar `setup_tenants.ts` (ordem de criação dos serviços).

### 3.5 Expansão de `aspects` nos filtros

Antes de pesquisar e antes de avaliar em memória, as condições sobre `aspects` (e `@aspects`) são
reescritas para incluir os descendentes. `D(X)` = X e todos os seus descendentes.

| Original                         | Reescrito                                               |
| -------------------------------- | ------------------------------------------------------- |
| `aspects contains X`             | `aspects contains-any D(X)`                             |
| `aspects not-contains X`         | `aspects contains-none D(X)`                            |
| `aspects contains-any [X, Y]`    | `aspects contains-any D(X) ∪ D(Y)`                      |
| `aspects contains-none [X, Y]`   | `aspects contains-none D(X) ∪ D(Y)`                     |
| `aspects contains-all [X, Y]`    | `aspects contains-any D(X)`, `aspects contains-any D(Y)` (duas condições no mesmo grupo) |

Aplica-se em: `FindService.find` (filtros em lista e em texto), smart folders, `find_documents`,
`parent_filters.filtersSatisfiedBy` (que serve aspectos, `validationFilters`, filtros de pastas,
features e workflows) e na avaliação directa em `features_engine.ts` (procura
`NodesFilters.satisfiedBy(`). Sugestão: função pura
`expandAspectHierarchy(filters, hierarchy): NodeFilters` em `src/domain/aspects/`, chamada num só
sítio por caminho.

Exemplo de pesquisa com `document → invoice`, `document → receipt`:

```
[["aspects","contains","document"],["document:date","==","2026-08-12"]]
        ↓
[["aspects","contains-any",["document","invoice","receipt"]],["document:date","==","2026-08-12"]]
```

### 3.6 Resolução de chaves herdadas

Uma chave `X:p` em que X não define `p` mas um antepassado A define (um só) é reescrita para `A:p`,
com a condição `aspects contains-any D(X)` acrescentada ao mesmo grupo AND:

```
[["invoice:date","==","2026-08-12"]]
        ↓
[["document:date","==","2026-08-12"],["aspects","contains-any",["invoice", …descendentes]]]
```

- Dois antepassados definem `p` → ambígua. Em pesquisas: erro 400
  `Ambiguous field 'invoice:date': use document:date or archived:date`.
- Aplica-se a pesquisas, filtros em memória, valores `${invoice:date}` (lêem `document:date` do
  nó) e, na etapa 4, às `locations`.
- **Na gravação não há reescrita**: enviar `invoice:date` num nó é tratado como propriedade não
  declarada (descartada, como hoje).

### 3.7 Chaves desconhecidas

- Em pesquisas (`FindService.find`, `find_documents`, smart folders): um campo `aspecto:prop` cujo
  aspecto não existe, ou que nem o aspecto nem os seus antepassados definem, → erro 400
  `Unknown filter field 'invoice:dat'`. O mesmo para campos sem prefixo que não sejam campos de nó.
  Constrói a lista de campos de nó a partir de `NodeMetadata` e dos campos que os repositórios já
  suportam (inclui `fulltext`, `@…`, `parent`, `aspects`, `tags`, `owner`, `group`, `createdTime`,
  `modifiedTime`, `size`, `fid`, `mimetype`, `title`, `description`, `uuid`, `related`,
  `workflowState`, …). Confirma nos testes existentes que nenhum filtro legítimo é recusado.
- Em filtros gravados (aspectos, pastas, features, workflows): sem erro. No upload de aspectos,
  chaves desconhecidas em `filters`, `validationFilters` e `refinements` dão **aviso**.

### 3.8 Mudanças de hierarquia com nós existentes

- Quando o upload altera o `extends` de um aspecto em uso:
  1. Se algum nó ficaria com um aspecto e um antepassado (3.3) → erro, com até 10 uuids.
  2. Se algum nó com o aspecto (ou descendentes) falharia as regras dos novos antepassados (validação
     a seco com a hierarquia candidata) → erro, com até 10 uuids e a primeira razão de cada.
- Só para mudanças de `extends`. Mudanças de propriedades continuam sem revalidar nós (como hoje).
- `AspectsService` precisa de consultar nós: injectar uma porta mínima (por exemplo, uma função
  `findNodes(filters)` com contexto elevado) a partir de `setup_tenants.ts`.

### 3.9 Catálogo do agente

- Mostra `extends` e as propriedades herdadas com a chave completa e a origem:

```
- invoice (Factura) extends document — …
  - amount "Valor": number (required)
  - document:date "Data": date (required, inherited from document)
  - document:status "Estado": string ["final", "void"] (inherited from document, refined)
```

- O cabeçalho explica que `aspects contains <x>` inclui os subtipos e que as propriedades herdadas
  se filtram pela chave do aspecto que as define.

### Frentes de trabalho

1. `AspectHierarchy` e injecção (3.4).
2. Schema e verificações de upload: `extends`, ciclos, `refinements`, avisos (3.1, 3.2, 3.7).
3. Validação de nós: propriedades efectivas, filtros dos antepassados, um aspecto por ramo (3.3).
4. Reescrita de filtros: expansão, resolução de chaves, chaves desconhecidas, `${campo}` (3.5–3.7).
5. Mudanças de hierarquia e apagar aspectos estendidos (3.1, 3.8).
6. `target` com descendentes (2.1) e catálogo (3.9).
7. `openapi.yaml`, documentação, testes.

### Critérios de aceitação

- O exemplo FTM (`document {date}`, `invoice extends document {amount}`) funciona de ponta a ponta:
  gravar com `document:date` e `invoice:amount`; encontrar com `document:date == …`, com
  `aspects contains document` e com `invoice:date == …`; recusar `[invoice, document]`.
- Todas as pesquisas e filtros existentes sem herança dão os mesmos resultados de antes.

---

## Etapa 4: Localizações

### 4.1 Payload

```json
{
	"uuid": "invoice",
	"title": "Factura",
	"locationPolicy": "create-if-missing",
	"locations": [
		"/Facturas/{document:date, yyyy}/{document:date, yyyy-MM}/{document:date, yyyy-MM-dd} - {invoice:customer.title, %.10s}",
		"/Invalidos/"
	]
}
```

- `locations?: string[]` (não vazia se presente) e `locationPolicy?: "existing" | "create-if-missing"`
  (por omissão `existing`; presente sem `locations` → erro).

### 4.2 Gramática dos modelos

```
location  := "/" segment ("/" segment)* "/"?      -- "/" final: só pasta
segment   := (literal | field)+
field     := "{" ref ("," format)? "}"
ref       := nodeField | aspect ":" prop | aspect ":" prop "." nodeField | "@" nodeField | "@" aspect ":" prop
literal   := texto; "{{" e "}}" são chavetas literais
```

- Um caminho que acaba em `/` indica só a pasta; o título do nó é livre.
- Um caminho que não acaba em `/` usa o último segmento como **título** do nó.
- `nodeField`: campos do próprio nó (`title`, `createdTime`, `mimetype`, …).
- `aspect:prop.nodeField`: campo do nó referido por uma propriedade **uuid simples** (não array);
  lido como sistema; um nível só. `nodeField` aqui pode ser também `aspecto:prop` do nó referido.
- `@…`: campo da **pasta de destino**. Só permitido no segmento do título.
- Chaves herdadas resolvem-se como em 3.6 (`invoice:date` → `document:date`).

### 4.3 Formatos

- Datas (propriedades `date`, `createdTime`, `modifiedTime`): padrões LDML, em UTC. Suportar pelo
  menos `yyyy`, `yy`, `MM`, `M`, `MMM`, `MMMM`, `dd`, `d`, `HH`, `H`, `mm`, `ss` e texto entre plicas
  (`'T'`). `MMM`/`MMMM` em português (`Intl.DateTimeFormat("pt-PT")`). `mm` são minutos.
- Texto, números e booleanos: subconjunto de printf: `%s`, `%Ns`, `%-Ns`, `%.Ns` (trunca), `%d`,
  `%0Nd`, `%.Nf`, `%%`.
- Sem formato: `String(valor)` (datas como estão gravadas).
- Implementação própria (sem dependência nova), em `src/domain/aspects/location_template.ts`, com
  testes por token.

Exemplos (`document:date = "2026-08-12"`, `invoice:amount = 1500.5`, cliente "Clínica Veterinária
Novavet"):

| Modelo                                   | Resultado              |
| ---------------------------------------- | ---------------------- |
| `{document:date, yyyy-MM}`               | `2026-08`              |
| `{document:date, MMMM 'de' yyyy}`        | `agosto de 2026`       |
| `{invoice:customer.title, %.10s}`        | `Clínica Ve`           |
| `{invoice:amount, %.2f}`                 | `1500.50`              |
| `{invoice:number, %05d}` (42)            | `00042`                |

### 4.4 Valores

- Depois de formatado, cada valor: `/ \ : * ? " < > |` e caracteres de controlo → `-`; aparado;
  normalizado em NFC. Vazio (ou só espaços) → o campo não tem valor.
- Campo sem valor (ausente, `null`, `""`, `[]`), nó referido inexistente → a localização "não dá".

### 4.5 Validação no upload (erros)

Sintaxe; começa por `/`; segmentos vazios (`//`) recusados; literais sem `\ : * ? " < > |`; formato
LDML só em datas, `%d`/`%f` só em números; `.campo` só em propriedades uuid simples; propriedades
array recusadas; `@` só no segmento do título; `locationPolicy` sem `locations`. Uma chave de outro
aspecto é aceite (se o nó não a tiver, a localização não dá); uma chave que ninguém define → aviso.

### 4.6 Localizações efectivas e herança

- Efectivas de um aspecto: as próprias; senão, as do antepassado mais próximo que as tenha. Dois pais
  com localizações diferentes e filho sem próprias → erro no upload do filho (tem de definir as suas).
- `locationPolicy` segue a mesma regra que `locations` (vem do mesmo aspecto).
- Um nó com dois aspectos declarados que tenham localizações efectivas → `ValidationError`
  `Aspects 'invoice' and 'contract' both define locations`.

### 4.7 Arquivo

Corre na criação, na actualização e na cópia/duplicação de um nó cujos aspectos tenham localizações
efectivas, **depois** da validação de aspectos e **antes** da verificação dos filtros da pasta-mãe.

```
para cada modelo, por ordem:
  calcula os segmentos de pasta; se algum campo não tem valor → razão, próximo
  resolve a pasta a partir da raiz, por título exacto (NFC); títulos repetidos → a mais antiga (createdTime)
  pasta em falta:
    existing          → razão "path does not exist", próximo
    create-if-missing → cria as pastas em falta como sistema, com permissões e grupo da pasta-mãe
  filtros da pasta de destino recusam o nó, ou pasta bloqueada → razão, próximo
  se o modelo define título: calcula-o (agora `@` lê a pasta de destino)
  coloca o nó: parent = pasta; title = título calculado (se houver)
  fim
nenhum deu → erro 400 com as razões por modelo
```

- **Ordem estrita.** O nó fica sempre na primeira localização que dá. Uma actualização que mude os
  campos usados move o nó. Uma actualização que peça explicitamente outro `parent` → erro
  `Location of 'FT 2026/123' is set by aspect 'invoice'`.
- **Criação:** `parent` passa a ser opcional para nós cujos aspectos tenham localizações; se vier,
  aplica-se a verificação de escrita nessa pasta e depois o nó é arquivado na localização calculada.
  Sem `parent`, o principal tem de estar autenticado (não anónimo). A escrita na pasta de destino é
  feita como sistema.
- **Título calculado:** substitui o enviado. Ficheiros: mantém a extensão do título original se o
  modelo não terminar nela (`… - Novavet.pdf`). Colisão com outro nó na mesma pasta (excluindo o
  próprio) → ` (2)`, ` (3)`, … antes da extensão.
- **Concorrência:** a criação de pastas e o cálculo do sufixo são serializados por tenant + caminho
  com um mutex em memória (`src/shared/keyed_mutex.ts`, sem `Bun.*`), com nova pesquisa depois de
  obter o mutex.
- As pastas que ficam vazias não são apagadas.
- Movimentos geram o `NodeUpdatedEvent` normal (mudança de `parent`/`title`).

### 4.8 Re-arquivar

Endpoint novo (admin):

```
POST /v2/aspects/{uuid}/-/refile
Content-Type: application/json

{ "dryRun": true }
```

Resposta 200:

```json
{
	"dryRun": true,
	"total": 3,
	"moved": 2,
	"unchanged": 0,
	"failed": 1,
	"items": [
		{ "uuid": "…", "title": "FT 123.pdf", "from": "/Contabilidade", "to": "/Facturas/2026/2026-08/2026-08-12 - Clínica Ve.pdf", "status": "move" },
		{ "uuid": "…", "title": "FT 124.pdf", "from": "/Contabilidade", "to": "/Invalidos/FT 124.pdf", "status": "move" },
		{ "uuid": "…", "title": "FT 125.pdf", "from": "/Contabilidade", "status": "error", "reason": "no location applies: …" }
	]
}
```

- Percorre todos os nós com o aspecto ou descendentes (paginação do repositório).
- `dryRun: true` não altera nada (nem cria pastas). `dryRun: false` move, como sistema.
- `from`/`to` são caminhos de títulos. Documentar em `openapi.yaml`.

### Frentes de trabalho

1. Parser e formatador de modelos (4.2–4.4), puro, com testes exaustivos.
2. Schema e verificações de upload (4.1, 4.5, 4.6).
3. Motor de arquivo em `NodeService` (create, update, copy), com mutex (4.7). Sugestão: módulo
   `src/application/nodes/node_filing.ts`.
4. Endpoint de re-arquivo (4.8).
5. `openapi.yaml`, documentação, testes de ponta a ponta (o exemplo do payload 4.1 com
   `create-if-missing`; o mesmo com `existing` a cair em `/Invalidos/`; correcção da data move o nó;
   movimento manual recusado; colisão de títulos; criação concorrente de duas facturas do mesmo dia
   cria uma só pasta).

### Critérios de aceitação

- Criar uma factura sem `parent` arquiva-a e dá-lhe o título calculado.
- Nós sem aspectos com localizações comportam-se exactamente como antes.

---

## Fora deste plano

- Tudo o que está em `docs/ideas/aspect-future.md` (aspectos virtuais, disjunção, exportação,
  relações inversas, fuso horário, …).
- Alterações no lightray (formulários dos campos novos, botão "Re-arquivar", aviso de arquivo): são
  noutro repositório.
- Levantamento em produção dos arrays obrigatórios gravados com `[]`: feito pelo revisor antes do
  deploy.
