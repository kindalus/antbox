# Plano: filtros de nós no lightray depois da herança de aspectos

Estado: aprovado. Etapa **LF** do lightray, antes da LX1 (a LX1 continua à espera de
`BACKEND ETAPA E1 VALIDADA`). O agy do lightray implementa, o Claude do lightray revê, com o
processo das etapas L1–L4: commit local, `npm test` e `npm run build` a passar, nunca push nem
deploy.

## 1. O que mudou na semântica dos filtros no antbox

Referência: `src/domain/aspects/aspect_filters.ts`, `src/application/nodes/parent_filters.ts`,
`src/domain/nodes_filters.ts` e `docs/nodes-and-aspects.md` no repositório do antbox.

1. **Expansão pela hierarquia.** `aspects` e `@aspects` com `contains`, `contains-any`,
   `contains-all`, `not-contains` e `contains-none` incluem os descendentes. Um nó com `invoice`
   satisfaz `["aspects", "contains", "document"]` quando `invoice extends document`.
2. **Chaves herdadas.** `invoice:date` (propriedade definida em `document`) passa a
   `document:date` mais `aspects contains-any [invoice, …descendentes]`. O mesmo para
   `@invoice:date` e para `${invoice:date}`.
3. **Chaves desconhecidas ou ambíguas.** Nas pesquisas (`/nodes/-/find`, smart folders ao gravar)
   dão 400. Nos filtros gravados (aspectos, pastas, features, workflows) são avaliadas em memória de
   forma tolerante: uma chave ambígua nunca é satisfeita.
4. **`${campo}`.** O valor lê o próprio nó (por exemplo `["process:date", "<=", "${date}"]`). Não
   aceita `@`.
5. **`@campo`.** A condição é avaliada contra a pasta-mãe do nó.
6. **`contains-none`** estava errado no bundle antigo; o bundle actual já o corrige.
7. **Filtros acumulados dos aspectos.** Um nó com `invoice` tem de satisfazer os filtros de
   `invoice` e de todos os seus antepassados.

No servidor, toda a avaliação em memória (acções, hooks de pastas, workflows, filtros de filhos,
validação de aspectos) aplica 1, 2 e 5. O ponto 4 (`${campo}`) hoje só é resolvido nos filtros de
filhos e na validação de aspectos; **por decisão do utilizador passa a ser resolvido em toda a
avaliação em memória** (`NodeService.filtersSatisfiedBy`). A alteração entra no antbox nas
correcções das etapas P/E1; o helper do lightray resolve sempre. O lightray tem de dar os mesmos resultados, senão
mostra acções ou aspectos que o servidor depois recusa, ou esconde os que ele aceita.

## 2. Bundle novo com a hierarquia

Gerei um bundle que acrescenta aos exports actuais:

```ts
export { AspectHierarchySnapshot } from "domain/aspects/aspect_hierarchy.ts";
export {
	expandAspectHierarchy,
	findUnknownFilterFields,
	rewriteSearchFilters,
} from "domain/aspects/aspect_filters.ts";
export { resolveSelfReferences } from "domain/nodes_filters.ts";
```

Ficheiro: `/tmp/claude-1000/s/767065648437/scratchpad/antbox-hier.js` (72 KB, gerado a partir do
commit `2779685`). Uso:

```ts
const hierarchy = new AspectHierarchySnapshot(aspects); // AspectData[] de GET /aspects
const effective = expandAspectHierarchy(filters, hierarchy);
NodesFilters.satisfiedBy(effective, node);
// expandAspectHierarchy([["aspects","contains","document"],["invoice:date","==","2026-08-15"]], h)
// → [["aspects","contains-any",["document","invoice"]],["document:date","==","2026-08-15"],["aspects","contains-any",["invoice"]]]
```

A alteração correspondente em `tools/utils_bundle.ts` do antbox ainda não está commitada; entra
quando o utilizador aprovar. O bundle não depende de mais nada.

`@campo` não está no bundle (no servidor precisa de ler a pasta-mãe): o lightray avalia as
condições com `@` contra a pasta que já tem carregada (a pasta actual, ou a pasta-mãe do nó), com a
mesma regra do servidor: em cada grupo AND, as condições com `@` vão contra a pasta-mãe sem o `@`, as
outras contra o nó; os grupos são OR. Sem pasta-mãe conhecida, as condições `@` falham.

## 3. Trabalho

### 3.1 Levantamento exaustivo (primeiro, antes de mudar código)

Procurar no lightray **todos** os sítios que avaliam, constroem ou editam filtros de nós:
`NodesFilters`, `satisfiedBy`, `isNodeFilters2D`, `expandAspectHierarchyFilters`, `filters`,
`validationFilters`, operadores (`contains`, `in`, `match`, …), editores de filtros, smart folders,
selectores de acções, de aspectos e de nós (`UUIDSelectMenu`, `NodePickerDialog`), filtros de
pastas, de features e de workflows, pesquisa, e código dos lightlets ou agentes que gere filtros.

Para cada um, registar em `docs/node-filters-audit.md` no lightray:

| Coluna             | Conteúdo                                                                              |
| ------------------ | ------------------------------------------------------------------------------------- |
| Sítio              | ficheiro:linha e funcionalidade (por exemplo, "selector de acções no menu de contexto") |
| Origem dos filtros | filtros de feature, de aspecto, de pasta, introduzidos pelo utilizador, …              |
| Avaliação          | cliente (bundle, código próprio) ou servidor                                          |
| Comportamento hoje | o que faz com hierarquia, chaves herdadas, `${}`, `@`, chaves desconhecidas           |
| Divergência        | caso concreto em que o resultado difere do servidor                                   |
| Ajuste             | o que muda                                                                            |

Enviar o levantamento ao revisor antes de ajustar.

### 3.2 Ajustes

1. Substituir `shared/utils/antbox.js` pelo bundle novo e acrescentar os tipos em
   `shared/types/antbox`.
2. Criar **um único** helper no lightray (por exemplo `useNodeFilters`) que recebe filtros, o nó, a
   lista de aspectos e, se houver, a pasta-mãe, e aplica: `expandAspectHierarchy`, `${campo}`
   (`resolveSelfReferences`), `@campo` como em 2, e `NodesFilters.satisfiedBy`. A
   `AspectHierarchySnapshot` é construída uma vez a partir da cache de aspectos e reconstruída
   quando a cache muda.
3. Todos os sítios do levantamento que avaliam filtros no cliente passam a usar esse helper. O
   `expandAspectHierarchyFilters` próprio do lightray é retirado.
4. **Selector de acções**: uma acção aparece para os nós seleccionados quando os filtros da feature
   são satisfeitos com o helper, como o servidor faz em `runAction`.
5. **Selector de aspectos** (atribuição manual, LX1, LX2): um aspecto só aparece se o nó satisfizer
   os filtros dele **e de todos os antepassados**.
6. **Editores de filtros** (smart folders, pastas, features, aspectos): aceitar e sugerir chaves
   herdadas (`invoice:date`) e `${campo}`; avisar de chaves desconhecidas com
   `findUnknownFilterFields`; nas smart folders, o 400 do servidor é mostrado junto ao campo.
7. Onde o resultado depende de dados que o cliente não tem (por exemplo `@campo` sem a pasta-mãe
   carregada), preferir a decisão do servidor ou mostrar a opção e deixar o servidor recusar com a
   mensagem dele, em vez de esconder.

### 3.3 Testes

- helper: expansão por herança (incluindo herança múltipla), chave herdada, `${campo}`, `@campo`
  com e sem pasta-mãe, `contains-none`, chave ambígua nunca satisfeita;
- selector de acções e de aspectos com `invoice extends document`;
- os casos de divergência encontrados no levantamento.

### 3.4 Critério de aceitação

Para os mesmos filtros, nó, aspectos e pasta-mãe, o lightray dá o mesmo resultado que
`NodeService.filtersSatisfiedBy` no servidor.
