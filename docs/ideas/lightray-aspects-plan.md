# Plano de implementação no lightray: modelo de aspectos

Repositório: `/home/kindalus/workspace/src/github.com/zafir-co-ao/lightray` (Nuxt 4, Vue 3,
`@nuxt/ui`). Lê o `AGENTS.md` do lightray antes de começar.

Este plano acompanha o plano do backend,
`/home/kindalus/workspace/src/github.com/kindalus/antbox/docs/ideas/aspect-implementation-plan.md`,
que é a especificação do contrato (payloads, regras, mensagens de erro). Lê-o, sobretudo as secções
das etapas que estiveres a implementar. O `openapi.yaml` do antbox
(`/home/kindalus/workspace/src/github.com/kindalus/antbox/openapi.yaml`) é actualizado em cada etapa
do backend: confirma lá os nomes exactos antes de codificar.

## 0. Regras de trabalho

### Papéis

- **Implementador:** o agente agy no pane `w6:p8`.
- **Revisor do lightray:** o agente Claude no pane `w6:p1`. Valida cada etapa e autoriza a seguinte.
- **Coordenador / revisor do backend:** o agente Claude no pane `w6:p2`. Avisa o revisor do lightray
  quando cada etapa do backend fica validada (`BACKEND ETAPA <n> VALIDADA`).

### Processo (implementador)

- Quatro etapas, alinhadas com as do backend: **L1 Vocabulário**, **L2 Relações**, **L3 Herança**,
  **L4 Localizações**.
- **Uma etapa Ln só começa com autorização explícita** (do coordenador para L1, do revisor do
  lightray para as seguintes), dada só depois de a etapa n do backend estar validada.
- No fim de cada etapa:
  1. `npm test` e `npm run build` a passar.
  2. Commit local com conventional commits (`feat(aspects): …`), sem referências a ferramentas ou
     agentes. Ficheiros por caminho explícito; nunca `git add -A` nem `git add .`.
  3. **Nunca** fazer push nem deploy.
  4. Avisar o revisor do lightray:

     ```bash
     herdr agent prompt w6:p1 "LIGHTRAY L<n> CONCLUÍDA — commit <sha>. Resumo: <3-6 linhas>. Testes: <resultado>. Decisões tomadas fora do plano: <lista ou 'nenhuma'>."
     ```

  5. Terminar o turno e esperar. A resposta traz as correcções da etapa anterior (se houver) e,
     quando o backend correspondente estiver validado, a autorização para a etapa seguinte. Aplica as
     correcções primeiro, num commit próprio (`fix(aspects): …`).
- Depois de L4, o revisor envia as correcções finais; aplica-as, faz commit e avisa com
  `LIGHTRAY CORRECÇÕES FINAIS CONCLUÍDAS — commit <sha>`.
- Ambiguidades: escolhe a opção mais simples, regista-a no aviso e continua.

### Processo (revisor do lightray)

- Ao receber o aviso de Ln: responde ao implementador de imediato (`herdr agent prompt w6:p8 "…"`)
  com as correcções de L(n-1), se houver, e a autorização de L(n+1) se já tiveres recebido
  `BACKEND ETAPA <n+1> VALIDADA`; senão, diz-lhe para esperar. Quando essa mensagem chegar mais
  tarde, envia a autorização nessa altura.
- Depois valida Ln **sem interromper o implementador**: o implementador continua a trabalhar na
  árvore de trabalho, por isso corre os testes e o build numa worktree no commit da etapa
  (`git worktree add --detach <scratchpad>/wt-ln <sha>`, com `node_modules` ligado por symlink) e
  remove-a no fim. Compara com este plano e com o contrato do backend. Guarda as correcções e
  entrega-as no aviso da etapa seguinte.
- Depois de validar cada etapa, envia um resumo de uma linha ao coordenador:
  `herdr agent prompt w6:p2 "LIGHTRAY L<n> VALIDADA — <ok | n correcções pendentes>"`.
- Se encontrares um problema no contrato do backend (campo em falta, resposta diferente do plano),
  avisa o coordenador em vez de o contornar no lightray.

### Convenções

- Texto visível em português de Portugal, ortografia anterior a 1990 (ver
  `translation-needed.md`): "objecto", "colecção", "selecção", "acção".
- `script setup lang="ts"`; tipos em `shared/types/antbox.d.ts`; chamadas por `/api/...`.
- Testes em `tests/*.test.mjs` com `node:test` e o helper `tests/helpers/mount-sfc.mjs` (ver
  `tests/aspect-editor.test.mjs`). Cada comportamento novo tem pelo menos um teste.
- Não editar `shared/utils/antbox.js` (bundle minificado).

### Mapa do código

| Área                                       | Ficheiro                                                   |
| ------------------------------------------ | ---------------------------------------------------------- |
| Tipos (`AspectDTO`, `AspectProperty`)      | `shared/types/antbox.d.ts`                                 |
| Editor de aspectos (formulário + JSON)     | `app/components/editors/AspectEditor.vue`                  |
| Assistentes de criação/upload de aspectos  | `app/pages/l/aspect-creator-wizard.vue`, `aspect-file-upload-wizard.vue` |
| Página e lista de aspectos                 | `app/pages/l/aspects/[uuid].vue`, `app/pages/n/aspects/index.vue` |
| Upload e cache de aspectos                 | `app/composables/useAspects.ts`, `app/utils/aspectUpload.ts` |
| Aspectos de um nó (acrescentar/remover)    | `app/components/node-forms/NodeAspectsTab.vue`             |
| Campos de propriedades                     | `app/components/node-forms/NodeFormField.vue`, `NodeFormRenderer.vue` |
| Editor genérico de propriedades            | `app/components/NodePropertiesGenericEditor.vue`, `NodePropertiesEditor.vue` |
| Formulários de nós                         | `app/composables/useNodeForms.ts`                          |
| Aspectos obrigatórios por pasta            | `app/utils/requiredAspects.ts`                             |
| Upload de ficheiros                        | `app/pages/l/file-upload-wizard.vue`                       |
| Selecção de nós                            | `app/components/UUIDSelectMenu.vue`, `NodePickerDialog.vue`, `app/composables/useNodePicker.ts` |
| Nós (apagar, breadcrumbs)                  | `app/composables/useNodes.ts`                              |

**Atenção:** `AspectEditor.vue` reconstrói o aspecto só com `uuid`, `title`, `description`,
`properties` e `filters` (`applyCode`, `getNode`). Hoje, qualquer outro campo de topo
editado no JSON perde-se ao gravar pelo formulário. Isso tem de mudar em L1: **todos os campos de
topo e de propriedade, conhecidos ou não, têm de sobreviver a uma ida e volta** pelo editor.

---

## L1 Vocabulário

Contrato: etapa 1 do backend (`labels`, `aliases`, `scopeNote`, `description` nas propriedades,
`warnings` na resposta do upload).

1. **Tipos.** `AspectDTO`: `labels?: Record<string, string>`, `aliases?: string[]`,
   `scopeNote?: string`. `AspectProperty`: `description?`, `labels?`, `aliases?`. Resposta do
   upload: `AspectDTO & { warnings?: string[] }`.
2. **Ida e volta sem perdas** no `AspectEditor.vue` (ver atenção acima), com teste: um JSON com
   campos desconhecidos (por exemplo `"extends": ["document"]`) mantém-nos depois de editar o título
   no formulário.
3. **Formulário do aspecto**, separador de dados gerais:
   - "Notas de âmbito" (`scopeNote`): textarea, ajuda "O que este aspecto inclui e não inclui".
   - "Sinónimos" (`aliases`): campo de etiquetas (uma por entrada), ajuda "Siglas, sinónimos e
     variantes de escrita, por exemplo FT, fatura".
   - "Outras línguas" (`labels`): lista de pares língua → título (`en` → `Invoice`), com botão
     "Acrescentar língua".
   - Campos vazios não são enviados (sem `""`, `[]` nem `{}`).
4. **Formulário da propriedade:** "Descrição" (`description`), "Sinónimos" (`aliases`) e "Outras
   línguas" (`labels`), com as mesmas regras.
5. **Avisos do upload:** depois de gravar, se a resposta trouxer `warnings`, mostrar um toast de
   aviso (cor de aviso, não de erro) com o texto de cada aviso. A gravação foi bem-sucedida.
6. **Validação local** (antes de enviar, para dar erro imediato): aliases repetidos ignorando
   maiúsculas e espaços; língua fora do formato BCP 47 (`^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$`). O
   backend continua a ser a autoridade: os erros 400 aparecem como hoje.
7. **Lista de aspectos e página do aspecto:** mostrar a descrição e os sinónimos, se existirem.

Testes: ida e volta no editor; campos vazios não enviados; toast de avisos; validação local.

---

## L2 Relações

Contrato: etapa 2 do backend (`target`, `minItems`, `maxItems`, `onDelete`, `[]` como vazio,
integridade ao apagar).

1. **Tipos** de `AspectProperty`: `target?: string | string[]`, `minItems?`, `maxItems?`,
   `onDelete?: "restrict" | "unset"`.
2. **Formulário da propriedade** (só visível quando o tipo é `uuid`, ou `array` com `arrayType`
   `uuid`):
   - "Tipos de nó aceites" (`target`): selecção múltipla dos aspectos existentes. Um só → grava
     string; vários → lista; nenhum → campo ausente.
   - "Ao apagar o nó referido" (`onDelete`): "Impedir a eliminação" (`restrict`, por omissão) ou
     "Limpar a referência" (`unset`). Mostrar ajuda: com "Limpar a referência" numa propriedade
     obrigatória, a eliminação continua a ser impedida.
3. **Formulário da propriedade** (só para `array`): "Mínimo de elementos" e "Máximo de elementos",
   numéricos inteiros. Validação local: mínimo ≥ 1, máximo ≥ 2, máximo ≥ mínimo.
4. **Selecção de nós com `target`:** nos campos de propriedades uuid/uuid[] (`NodeFormField.vue` e o
   editor genérico), usar `UUIDSelectMenu`/`NodePickerDialog` com filtro
   `[["aspects", "contains-any", <targets>]]` quando a propriedade tem `target` (múltiplo para
   `uuid[]`). Hoje estes campos são texto livre.
5. **Arrays vazios:** ao acrescentar um aspecto a um nó (`NodeAspectsTab.vue`, `getDefaultValue`),
   não inicializar propriedades array com `[]`: deixar ausentes. Ao gravar, não enviar `[]`.
   Propriedades obrigatórias com o array vazio mostram o erro de "obrigatório" antes de enviar.
6. **Limites nos campos array:** impedir acrescentar mais elementos que `maxItems` e indicar o
   mínimo quando `minItems` (ou `required`) existe.
7. **Erros ao apagar:** quando `DELETE` de um nó devolve 400 por estar referido, mostrar a mensagem
   do backend num diálogo (não só num toast curto), porque traz a lista dos nós que o referem. O
   mesmo na eliminação em massa: indicar quais falharam e porquê.

Testes: visibilidade condicional dos campos; serialização de `target` (string vs lista vs
ausente); filtro do selector; arrays não inicializados; diálogo de erro ao apagar.

---

## L3 Herança

Contrato: etapa 3 do backend (`extends`, `refinements`, um aspecto por ramo, propriedades herdadas
com a chave do aspecto que as define, expansão de `aspects contains` nas pesquisas).

1. **Tipos** de `AspectDTO`: `extends?: string[]`, `refinements?: Record<string, Refinement>`
   (ver o plano do backend, 3.2).
2. **Utilitário de hierarquia** `app/utils/aspectHierarchy.ts`, puro e testado, a partir da lista
   de aspectos em cache:
   - `ancestors(uuid)`, `descendants(uuid)`;
   - `effectiveProperties(uuid)`: próprias + herdadas, cada uma com a sua chave completa
     (`document:date`), o aspecto de origem e as regras com os refinamentos aplicados (`required`
     passa a `true`, `validationList` reduzida, etc.);
   - `sameBranch(a, b)`: verdadeiro se um é antepassado do outro.
3. **Formulário do aspecto:**
   - "Herda de" (`extends`): selecção múltipla de aspectos, excluindo o próprio e os seus
     descendentes (evita ciclos).
   - Lista de propriedades herdadas, só de leitura, com a origem ("herdada de Documento"), e para
     cada uma um botão "Restringir" que abre o editor de refinamento: obrigatório, só de leitura,
     lista de valores (só subconjunto da do pai, com selecção a partir dela), expressão regular
     adicional, filtros de validação adicionais, mínimo/máximo de elementos. Grava em
     `refinements["document:status"]`.
   - Aviso local quando uma propriedade própria tem o mesmo nome de uma herdada.
4. **Aspectos de um nó** (`NodeAspectsTab.vue`):
   - Na lista de aspectos disponíveis, esconder os que estão no mesmo ramo de um já atribuído
     (antepassados e descendentes). Um aspecto disponível só se o nó cumprir também os `filters`
     dos antepassados.
   - Ao atribuir um aspecto, inicializar as propriedades efectivas (incluindo as herdadas, com a
     chave do antepassado) com os valores por omissão.
   - Ao remover, remover as propriedades efectivas desse aspecto que nenhum outro aspecto atribuído
     use.
5. **Campos de propriedades** (`NodeFormRenderer.vue`, editor genérico, `requiredAspects.ts`,
   `useNodeForms.ts`): usar `effectiveProperties`, agrupando por aspecto de origem com o título do
   grupo ("Documento", herdado). Nos formulários de nós, um campo definido como `invoice:date`
   resolve para `document:date` quando `invoice` herda `date`.
6. **Lista de aspectos:** mostrar a hierarquia (indentação ou indicação "herda de …").
7. **Apagar um aspecto estendido:** mostrar a mensagem do backend (lista dos aspectos que o
   estendem).

Testes: `aspectHierarchy` (diamante, refinamentos acumulados, mesmo ramo); filtragem dos aspectos
disponíveis; inicialização de propriedades herdadas; agrupamento por origem.

---

## L4 Localizações

Contrato: etapa 4 do backend (`locations`, `locationPolicy`, arquivo automático, título calculado,
`POST /v2/aspects/{uuid}/-/refile`).

1. **Tipos** de `AspectDTO`: `locations?: string[]`, `locationPolicy?: "existing" |
   "create-if-missing"`. Tipos da resposta do re-arquivo (ver plano do backend, 4.8).
2. **Formulário do aspecto**, novo separador "Arquivo":
   - Lista ordenada de localizações (acrescentar, remover, reordenar), cada uma num campo de texto
     monoespaçado, com ajuda curta da sintaxe: `{campo}`, `{campo, formato}`, `/` final = só pasta,
     `@campo` só no título, datas em LDML (`yyyy-MM-dd`), texto e números em printf (`%.10s`,
     `%05d`).
   - "Criar pastas em falta" (`locationPolicy`): interruptor; ligado = `create-if-missing`.
   - Inserção rápida de campos: botão que lista as propriedades efectivas do aspecto e insere
     `{chave}` no cursor.
   - Indicar quando as localizações são herdadas de um antepassado (e que definir as próprias as
     substitui).
3. **Re-arquivar:** na página do aspecto, botão "Re-arquivar documentos" (só quando há localizações
   efectivas):
   1. Chama o endpoint com `{ "dryRun": true }` e mostra a lista: título, de, para, estado, razão.
      Totais no topo (a mover, sem alteração, com erro).
   2. Botão "Executar" chama com `{ "dryRun": false }` e mostra o resultado.
4. **Aviso de arquivo:** depois de criar um nó (upload de ficheiros, criação, duplicação, cópia) ou
   de lhe acrescentar um aspecto, se o `parent` devolvido for diferente da pasta onde o utilizador
   estava, mostrar um toast "Arquivado em /Facturas/2026/…" (caminho pelos breadcrumbs) com acção
   "Abrir pasta". Se o título mudou, mostrar também o novo título.
5. **Movimento recusado:** arrastar um nó para uma pasta ou usar "Mover" quando o backend recusa
   por causa das localizações: mostrar a mensagem do backend.
6. **Upload sem pasta:** nada muda na interface (o upload continua a enviar a pasta actual); o
   backend arquiva.

Testes: serialização das localizações e da política; inserção de campos; fluxo simulação →
execução do re-arquivo; toast de arquivo quando o `parent` muda e ausência quando não muda.

---

## Fora deste plano

- Aspectos virtuais, disjunção, exportação RDF e o resto de `docs/ideas/aspect-future.md` no
  antbox.
