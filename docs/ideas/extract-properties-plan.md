# Plano: actualização do Pi 1.12 e `extract_properties`

Estado: aprovado para implementação. Substitui por completo a acção `auto_tag`.

Repositórios:

- **antbox** (`/home/kindalus/workspace/src/github.com/kindalus/antbox`): etapas P, E1 e E2.
- **lightray** (`/home/kindalus/workspace/src/github.com/zafir-co-ao/lightray`): etapas LX1 e LX2.

## 0. Protocolo

### Antbox (agy do antbox implementa, Claude do antbox valida)

1. As etapas são feitas por ordem: **P → E1 → E2**. Não começar uma etapa antes de terminar a
   anterior.
2. No fim de cada etapa: `bun run fmt`, `bun run fmt:check`, `bun run lint`, `bun run typecheck`,
   `bun run test`. Tudo tem de passar, sem avisos de lint novos.
3. Um commit local por etapa (conventional commits, sem referências a Claude ou a agentes). **Nunca
   fazer push nem deploy.**
4. Avisar o Claude do antbox com uma mensagem neste formato:

   ```
   ETAPA <X> CONCLUÍDA — commit <sha>. Resumo: … Testes: N pass / M fail. Decisões tomadas fora do plano: …
   ```

5. O Claude responde logo "continua" e valida em segundo plano. As correcções de uma etapa chegam
   quando avisares o fim da etapa seguinte; aplica-as primeiro, num commit `fix(...)` separado, e só
   depois avança.
6. Nunca fazer chamadas reais a modelos (custam tokens). Os testes usam o fornecedor `faux` do
   `pi-ai` ou os mocks que já existem.
7. Se uma decisão do plano não for possível, ou o código mostrar uma solução claramente melhor,
   escolhe a mais conservadora, regista-a em "Decisões tomadas fora do plano" e continua.

### Lightray (agy do lightray implementa, Claude do lightray revê)

- **LX1** só começa quando o revisor receber `BACKEND ETAPA E1 VALIDADA`; **LX2** quando receber
  `BACKEND ETAPA E2 VALIDADA`.
- Mesmo processo das etapas L1–L4: commit local por etapa, `npm test` e `npm run build` a passar,
  aviso ao revisor (pane `w6:p1`), correcções entregues na etapa seguinte, nunca push nem deploy.

---

## Etapa P — Actualizar o Pi para 1.12.0

Objectivo: passar `@earendil-works/pi-ai`, `pi-agent-core` e `pi-coding-agent` de 0.84.1 para
1.12.0 **sem mudar o comportamento da API do Antbox**.

### P.1 O que muda no Pi (já verificado no pacote publicado)

| Assunto                  | 0.84.1                                  | 1.12.0                                                                                                     |
| ------------------------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Schemas das ferramentas  | `Type` e `TSchema` (TypeBox) do `pi-ai` | o `pi-ai` deixou de exportar `Type`; os construtores estão em `@earendil-works/pi-schema`                  |
| Validação dos argumentos | TypeBox, sem formatos                   | `pi-schema` com `coerce: true` e formatos (`date`, `date-time`, `uuid`, `email`, …)                        |
| Conversões               | `Value.Convert`                         | `"42"` → 42, valor único → array, `null` em opcional → omitido                                             |
| JSON malformado          | falha sem mensagem útil                 | `toolCall.argumentsError` → erro devolvido ao modelo                                                       |
| Erros de validação       | resultado de ferramenta com `isError`   | igual, com caminhos com pontos (`edits.0.oldText`)                                                         |
| `StreamFn`               | `(model, context, options)`             | o segundo argumento passa a `TranscriptContext`                                                            |
| `ToolDefinition`         | exportado pelo índice                   | continua exportado (tipos de extensões), confirmar a forma                                                 |
| Limite de voltas         | não há                                  | continua a não haver; o Antbox só tem o timeout da sessão (`pi_agent_session.ts`)                          |

### P.2 Trabalho

1. **Antes de actualizar**, gerar uma fixture com o JSON Schema dos parâmetros de todas as
   ferramentas que o Antbox constrói (`build_tools.ts`, `skill_read_tool.ts`): para cada ferramenta,
   `JSON.parse(JSON.stringify(tool.parameters))` (sem símbolos). Guardar em
   `src/application/ai/testdata/tool_schemas_0.84.json` e commitar junto com a etapa.
2. Actualizar as três dependências para `1.12.0` (versões exactas, como agora) e acrescentar
   `@earendil-works/pi-schema` `1.12.0` se for importado directamente. `bun install`.
3. Trocar o TypeBox pelos construtores do `pi-schema`:

   | TypeBox                     | pi-schema                        |
   | --------------------------- | -------------------------------- |
   | `Type.Object({...})`        | `obj({...})`                     |
   | `Type.String({minLength})`  | `str({ minLength })`             |
   | `Type.Number()`             | `num()`                          |
   | `Type.Integer()`            | `int()`                          |
   | `Type.Boolean()`            | `bool()`                         |
   | `Type.Array(x)`             | `arr(x)`                         |
   | `Type.Optional(x)`          | `opt(x)`                         |
   | `Type.Union([...])`         | `union([...])`                   |
   | `Type.Literal(v)`           | `lit(v)`                         |
   | enums de literais           | `oneOf([...])`                   |
   | `Type.Record(String, x)`    | `map(x)`                         |
   | `Type.Any()`/`Unknown()`    | `unknown()`                      |
   | `TSchema`                   | `Schema` (tipo do `pi-schema`)   |

   As descrições (`description`) passam para as opções do construtor.

4. Novo teste `tool_schemas_test.ts`: o JSON Schema de cada ferramenta depois da troca é igual ao da
   fixture. Diferenças inevitáveis (por exemplo a ordem de chaves ou `additionalProperties`) são
   normalizadas no teste e listadas no aviso de fim de etapa.
5. Ajustar a sessão e o runtime ao que o typecheck mostrar: `pi_agent_session.ts`
   (`createAgentSession`, `noTools`, `tools`, `customTools`, `session.prompt`, `session.abort`,
   `agent.state`), `resolve_model.ts` (`ModelRuntime`, `resolveCliModel`,
   `InMemoryCredentialStore`, `InMemoryModelsStore`, `StreamFn`), `builtin_providers.ts`
   (`ProviderConfig`, `ProviderModelConfig`, incluindo o fornecedor Ollama Cloud), `messages.ts`
   (conversão do histórico) e `pi_coding_agent.ts`.
6. Comportamento que tem de ficar igual (os testes existentes cobrem quase tudo):
   - timeout da sessão e `IncompleteAgentRun` quando a sessão acaba sem resposta final;
   - eventos de consumo (`#publishUsage`) com modelo e tokens;
   - níveis de pensamento (`thinkingLevel`);
   - conversão do histórico de chat e `ensureTerminalModelMessage`;
   - ferramentas sem as ferramentas de ficheiro/bash do Pi (`noTools: "builtin"`);
   - skills, catálogo de aspectos e a data de hoje nas instruções;
   - selecção de modelo por agente e modelo por omissão do tenant.
7. Testes novos (com o fornecedor `faux`):
   - argumentos inválidos numa ferramenta → o modelo recebe um resultado com `isError` e a mensagem
     `Validation failed for tool …`; a segunda chamada, válida, executa;
   - argumentos com JSON malformado → resultado de erro `Invalid arguments for tool …`;
   - `"42"` num parâmetro `int()` chega à ferramenta como `42`.
8. Correr à parte os testes dos agentes (`agents_engine_test`, `agents_engine_sessions_test`,
   `pi_agent_session_test`, `pi_coding_agent_test`, `pi_runtime_compat_test`, `build_tools_test`,
   `messages_test`) e depois a suite toda.
9. Documentação: onde `docs/ai-agents.md` ou `docs/agent-sdk.md` falarem do TypeBox ou da versão do
   Pi, actualizar.

### P.3 Critérios de aceitação

- Nenhuma mudança em `openapi.yaml` nem no formato das respostas.
- Fixture de schemas igual (com as excepções documentadas).
- Tudo a passar.

Commit: `chore(ai): upgrade Pi runtime to 1.12`.

---

## Etapa E1 — `extract_properties`: motor, acção manual e agente

### E1.1 Remover o `auto_tag`

- Apagar `AUTO_TAG_FEATURE` e `AUTO_TAG_FEATURE_UUID` de
  `src/domain/configuration/builtin_features.ts`, o ramo e `runAutoTagFeature` de
  `src/application/features/builtin_feature_executor.ts`, e os testes respectivos
  (`actions_handlers_test.ts`, `features_engine_test.ts`).
- Sem alias: `auto_tag` deixa de existir e correr essa acção devolve 404 como qualquer feature
  desconhecida.
- Retirar as referências em `docs/agent-sdk.md`, `docs/ai-agents.md`, `docs/features.md`,
  `docs/nodes-and-aspects.md` e no exemplo do `code_writer_agent.ts` (substituir por
  `extract_properties`). `tasks/plan.md` e `tasks/todo.md` ficam como estão (histórico).

### E1.2 A acção `extract_properties`

Nova feature embutida em `builtin_features.ts`:

```ts
export const EXTRACT_PROPERTIES_FEATURE_UUID = "extract_properties";

export const EXTRACT_PROPERTIES_FEATURE: FeatureData = {
	uuid: EXTRACT_PROPERTIES_FEATURE_UUID,
	title: "Extract properties",
	description:
		"Classifies each node with one of the candidate aspects and fills its properties from the node content using AI",
	exposeAction: true,
	runManually: true,
	runOnCreates: false,
	runOnUpdates: false,
	runOnDeletes: false,
	runOnEmbeddingsCreated: false,
	runOnEmbeddingsUpdated: false,
	filters: [],
	exposeExtension: false,
	exposeAITool: false,
	runAs: undefined,
	groupsAllowed: [],
	parameters: [
		{
			name: "uuids",
			type: "array",
			arrayType: "string",
			required: true,
			description: "Nodes to process (at most 10)",
		},
		{
			name: "targets",
			type: "array",
			arrayType: "string",
			required: true,
			description: "Candidate aspect UUIDs; the model picks the best fit (at most 10)",
		},
	],
	returnType: "object",
	returnDescription: "Per-node extraction report",
	tags: ["ai", "aspects"],
	run: EXTRACT_PROPERTIES_RUN, // corpo vazio, como os outros embutidos
	createdTime: BASE_TIME,
	modifiedTime: BASE_TIME,
};
```

Pedido HTTP (pelo endpoint de acções que já existe):

```http
POST /v2/actions/extract_properties/-/run
{ "uuids": ["n1", "n2"], "parameters": { "targets": ["invoice", "receipt", "document"] } }
```

O endpoint fica como está (`runActionSchema` em `src/api/actions_handlers.ts`): `uuids` na raiz e os
restantes parâmetros dentro de `parameters`.

Validação do pedido (400, antes de qualquer chamada ao modelo):

- `uuids` vazio ou com mais de 10 elementos;
- `targets` vazio, com mais de 10 elementos ou com aspectos desconhecidos (`Unknown aspect(s): x`);
- utilizador anónimo (403).

Os duplicados em `targets` são removidos mantendo a primeira ocorrência. A acção processa os nós com
concorrência 2 e responde de forma síncrona com o relatório (E1.6).

### E1.3 O serviço

Criar `src/application/aspects/property_extraction_service.ts` (`PropertyExtractionService`),
construído em `setup_tenants.ts` com `NodeService`, `AgentsEngine`, `AspectHierarchy` partilhado e
`NodeAspectRules`. O executor de features embutidas chama-o; a etapa E2 reutiliza-o.

```ts
extract(
	ctx: AuthenticationContext,
	nodeUuid: string,
	targets: string[],
	options?: { unknownTargets: "error" | "skip" },
): Promise<Either<AntboxError, NodeExtractionResult>>;
```

### E1.4 Algoritmo, por nó

O nó termina com **no máximo um** aspecto da lista `targets`.

**Passo 0 — preparar.**

1. Ler o nó com o contexto do utilizador e o snapshot da hierarquia.
2. Ler o conteúdo indexado com `nodeService.getContents(ctx, [uuid])`. Sem conteúdo → estado
   `no_content`, nada muda.
3. Retirar os aspectos cujos filtros efectivos (do próprio e dos antepassados) o nó não satisfaz,
   por exemplo um aspecto só para PDFs num `.docx`. Motivo: `filters`.
4. Se não sobrar nenhum → estado `no_candidates`.

**Passo 1 — uma chamada ao modelo para todos os aspectos** (melhoria 1).

- O conjunto de propriedades pedidas é a união das **propriedades efectivas** (as próprias e as
  herdadas) de todos os candidatos, com as **chaves completas** (`document:date`, não `date`) e sem
  repetidos (`invoice` e `document` partilham `document:date`).
- Não se pedem: as propriedades `readonly` nem as que o nó já tem preenchidas (os valores existentes
  **nunca são substituídos**, mas contam para a validação).
- O modelo **escolhe também o aspecto**: o candidato que melhor descreve o documento (o mais
  específico que se aplica), ou `null` se nenhum se aplicar. Só preenche as propriedades efectivas
  do aspecto que escolheu. A chamada faz-se sempre, mesmo com um único candidato ou sem
  propriedades a pedir, porque a escolha é o que confirma que o documento é daquele tipo.
- Resposta:

  ```json
  { "aspect": "invoice", "properties": { "document:date": "2026-08-15", "invoice:amount": 125000 } }
  ```

**Passo 1b — filtrar pela escolha do modelo.**

- `aspect: null` → estado `no_match`, motivo `model_no_match`; nada muda.
- `aspect` que não é um dos candidatos restantes → estado `failed`, motivo `invalid_response`.
- Ficam na lista só o aspecto escolhido e os seus **antepassados** que estejam na lista, pela ordem
  original. Os outros saem com o motivo `not_chosen`.
- Dos valores devolvidos só contam as chaves efectivas do aspecto escolhido; as outras são
  ignoradas.

Assim, se a escolha do modelo falhar na validação (por exemplo, o cliente não foi encontrado), o
resultado é o antepassado válido mais específico (`document`), nunca um aspecto de outro ramo que o
modelo não escolheu.

**Passo 2 — validar cada valor** (melhorias 3 e 4).

Para cada chave devolvida que foi pedida (as outras são ignoradas):

1. Conversões seguras, conforme o tipo:
   - `number`: `"125000"` → 125000, `"125 000,50"` → **não** (descartado; só se aceita o formato
     numérico simples);
   - `boolean`: `"true"`/`"false"` → booleano;
   - `date`/`dateTime`: aceitar ISO; normalizar para o formato que o schema de propriedades aceita;
   - arrays: um valor único → array com esse valor.
2. Validar a propriedade sozinha com os validadores que já existem: tipo, `validationList`,
   `validationRegex`, `minItems`/`maxItems` e refinamentos efectivos. Inválido → descartado, com
   motivo.
3. **Referências** (propriedades `uuid`/`uuid[]`):
   - com `target`: o modelo devolve o **nome** da entidade como está no documento. O Antbox procura,
     entre os nós que o utilizador pode ler com `aspects contains-any D(target)` (o alvo e os seus
     descendentes):
     1. título exactamente igual;
     2. se não houver, título igual depois de normalizar (NFD sem acentos, minúsculas, espaços
        colapsados), usando uma pesquisa por título como pré-filtro.

     Uma única correspondência → o uuid. Zero → descartado (`reference_not_found`). Várias →
     descartado (`reference_ambiguous`).
   - se o modelo devolver um uuid ou fid existente, legível e que satisfaz o `target`, é aceite;
   - sem `target`: só se aceita um uuid ou fid existente e legível;
   - **nunca** se aceita um uuid que não exista.

**Passo 3 — validar cada candidato** (passo 2 do algoritmo pedido).

Para cada aspecto T, por ordem, construir um nó candidato (um clone, nada é gravado):

| Aspecto E já no nó        | Resultado                                                                       |
| ------------------------- | ------------------------------------------------------------------------------- |
| E é antepassado de T      | substituir E por T (refinamento)                                                |
| E é T ou descendente de T | os aspectos ficam iguais; só se preenchem os valores em falta das chaves de T   |
| outro ramo                | acrescentar T                                                                   |

As propriedades do candidato são as actuais mais os valores aceites das chaves efectivas de T.
Validar com `NodeAspectRules.validateWithHierarchy(clone, snapshot)`, que já cobre `required`,
`minItems`, filtros, a regra "um aspecto por ramo" e conflitos de localizações. Inválido → T sai da
lista, com o motivo `invalid` e a mensagem em `detail`.

**Passo 4 — ficar com o mais específico.** Retirar os aspectos que têm um descendente ainda na lista.
Motivo: `superseded`, com o descendente em `detail`.

**Passo 5 — escolher e gravar.**

- O escolhido é o primeiro da lista resultante.
- Gravar com `nodeService.update(ctx, uuid, { aspects, properties })`, só com os valores das chaves
  efectivas do escolhido. Os valores extraídos para os outros candidatos são descartados.
- O update passa por todas as regras normais: permissões de escrita, bloqueios, workflows,
  validação e **arquivo automático** (o nó pode mudar de pasta; o relatório indica onde ficou).
- Se o update falhar → estado `failed`, com o erro.
- Se não sobrar nenhum candidato → estado `no_match`, nada muda.

### E1.5 Exemplo

Aspectos:

- `document { date: date, required }`
- `invoice extends document { amount: number, required; customer: uuid, target: client, required }`
- `receipt extends document { number: string, required }`
- `client` (sem propriedades obrigatórias)

Nó `scan.pdf`, sem aspectos. `targets = ["receipt", "invoice", "document"]`.

1. Pedido: `document:date`, `invoice:amount`, `invoice:customer`, `receipt:number`.
2. Resposta:
   `{"aspect": "invoice", "properties": {"document:date": "2026-08-15", "invoice:amount": "125000", "invoice:customer": "Clínica Veterinária Novavet"}}`.
3. Escolha do modelo: ficam `invoice` e o seu antepassado `document`; `receipt` sai
   (`not_chosen`).
4. Validação dos valores: `invoice:amount` → 125000; `invoice:customer` → o uuid do único `client`
   com esse título.
5. Candidatos: `invoice` passa; `document` passa.
6. Mais específico: `document` sai (`superseded`, `detail: "invoice"`).
7. Escolhido: `invoice`. O nó é gravado com `aspects: ["invoice"]` e os três valores. Se `invoice`
   tiver localizações, vai para `/Facturas/2026/…`.

### E1.6 Relatório

```json
{
	"results": [
		{
			"uuid": "n1",
			"title": "2026-08-15 - Clínica Ve.pdf",
			"status": "applied",
			"modelChoice": "invoice",
			"aspect": "invoice",
			"filled": {
				"document:date": "2026-08-15",
				"invoice:amount": 125000,
				"invoice:customer": "c1"
			},
			"discarded": [{ "key": "invoice:nif", "value": "12A", "reason": "validationRegex" }],
			"rejectedTargets": [
				{ "aspect": "receipt", "reason": "not_chosen" },
				{ "aspect": "document", "reason": "superseded", "detail": "invoice" }
			],
			"truncated": false,
			"parent": "f-2026"
		},
		{ "uuid": "n2", "title": "foto.jpg", "status": "no_content" },
		{ "uuid": "n3", "title": "carta.pdf", "status": "no_match", "modelChoice": null, "reason": "model_no_match" }
	]
}
```

**Lista fechada de códigos.** O lightray traduz os códigos conhecidos; `detail` e `error` são texto
livre e são mostrados tal como vêm.

| Campo                       | Estado ou contexto | Códigos                                                                                                                                         |
| --------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                    | —                  | `applied`, `no_match`, `no_candidates` (todos os aspectos saíram pelos filtros), `no_content` (sem conteúdo indexado), `failed`                 |
| `reason`                    | `no_match`         | `model_no_match` (o modelo respondeu `null`), `validation_failed` (o modelo escolheu, mas nem o escolhido nem os antepassados passaram)          |
| `reason`                    | `failed`           | `read_failed` (falha antes da chamada ao modelo: nó inexistente ou ilegível, conteúdo, clonagem), `invalid_response`, `limit_exceeded`, `model_error` (a chamada ao agente falhou ou expirou), `update_failed` (só a gravação); o erro do servidor vai em `error` |
| `rejectedTargets[].reason`  | —                  | `filters`, `not_chosen`, `superseded` (`detail`: o descendente), `invalid` (`detail`: a mensagem de validação)                                  |
| `discarded[].reason`        | —                  | `type`, `validationList`, `validationRegex`, `minItems`, `maxItems`, `refinement`, `reference_not_found`, `reference_ambiguous`, `reference_invalid`; `detail` opcional |

`applied`, `no_candidates` e `no_content` não levam `reason`. Um nó que falha não
impede os outros. Além do relatório, cada nó gera uma linha `Logger.info` com o estado, o aspecto e
as contagens (melhoria 7).

### E1.7 O agente `--aspect-field-extractor--`

O uuid mantém-se (é interno e não está referido em configurações de tenants).

- Continua interno: `exposedToUsers: false`, `tools: false`, modelo por omissão (melhoria 8).
- Nova instrução de sistema, curta:
  - responder **só** com um objecto JSON `{ "aspect": …, "properties": { … } }`;
  - em `aspect`, o uuid do candidato que melhor descreve o documento (o mais específico que se
    aplica), ou `null` se nenhum se aplicar; não escolher um aspecto só porque alguns campos
    parecem preenchíveis;
  - em `properties`, só as propriedades do aspecto escolhido (incluindo as herdadas), com as chaves
    completas;
  - omitir o que não estiver no documento ou for incerto; nunca inventar;
  - datas em ISO (`YYYY-MM-DD`), números sem separadores de milhares e com ponto decimal;
  - em referências, devolver o nome da entidade exactamente como aparece no documento;
  - em listas fechadas, usar só os valores permitidos.
- Mensagem do utilizador (melhoria 2, vocabulário), por exemplo:

  ```
  ## Document
  <conteúdo indexado, truncado>

  ## Candidate aspects
  ### invoice: Factura (extends document)
  Description: Documento fiscal emitido a um cliente.
  Scope note: Não inclui facturas pró-forma.
  Aliases: fatura, factura comercial

  ## Properties to extract
  - document:date (date, required): Data de emissão.
  - invoice:amount (number, required): Montante total com IVA.
  - invoice:customer (reference to "client", required): Cliente; return the name as written.
  - invoice:status (string, one of: paid, pending)
  ```

  As propriedades incluem `description` e `aliases` quando existem. Os `labels` não são enviados.
- **Limites do tenant**: confirmar que `runInternalAnswer` passa pelo
  `tenantLimitsGuard.ensureCanRunAgent()` e publica o consumo (`#publishUsage`) como as outras
  chamadas. Se não passar, acrescentar. Limite atingido → estado `failed`, motivo `limit_exceeded`.
- **Orçamento de conteúdo** (melhoria 6): o documento é truncado a **60 000 caracteres** (por code
  points), com `truncated: true` no relatório e `Logger.warn`.
- **Resposta**: retirar blocos de código (```json … ```), extrair o primeiro objecto JSON de topo e
  fazer `JSON.parse`. Falha → estado `failed`, motivo `invalid_response`. Sem segunda tentativa (a
  saída estruturada, melhoria 5, fica de fora).

### E1.8 Testes (mínimo)

- remoção do `auto_tag`: correr a acção devolve 404;
- validação do pedido (vazio, mais de 10, aspecto desconhecido, anónimo);
- uma única chamada ao modelo para vários candidatos, com chaves completas e propriedades herdadas;
- escolha do modelo: `null` → `no_match`; aspecto fora dos candidatos → `invalid_response`; só
  ficam o escolhido e os antepassados; valores de chaves de outros aspectos ignorados; escolha
  inválida na validação → fica o antepassado válido; um aspecto de outro ramo sem obrigatórias
  nunca ganha se o modelo não o escolheu;
- a chamada é feita mesmo com um único candidato;
- limites do tenant aplicados à chamada interna (`limit_exceeded`) e consumo publicado;
- propriedades já preenchidas e `readonly` não são pedidas nem substituídas;
- conversões (número em texto, booleano, valor único em array) e descartes por regex e lista;
- referências: exacta, normalizada, não encontrada, ambígua, uuid inventado rejeitado, sem
  permissão de leitura = não encontrada;
- os passos 3, 4 e 5 com o exemplo de E1.5 (`receipt` inválido, `document` substituído, `invoice`
  escolhido);
- aspecto existente antepassado substituído; aspecto existente descendente mantido;
- filtros do aspecto não satisfeitos → `filters`;
- arquivo automático: o nó muda de pasta e o relatório indica o `parent`;
- nó bloqueado ou sem permissão de escrita → `failed`; os outros nós continuam;
- resposta inválida → `invalid_response`; conteúdo grande → `truncated`;
- relatório com todos os estados.

### E1.9 Documentação

- `docs/nodes-and-aspects.md` (ou `docs/features.md`): secção "Extracção de propriedades" com o
  algoritmo, o exemplo de E1.5 e o relatório.
- `openapi.yaml`: se o endpoint de acções documentar acções embutidas ou o corpo da resposta,
  acrescentar `extract_properties` com o pedido e o relatório.

Commit: `feat(aspects): add extract_properties action and remove auto_tag`.

---

## Etapa E2 — Extracção automática por pasta

### E2.1 Campo novo nas pastas

`FolderNode` ganha `extractProperties?: string[]`: a lista de aspectos candidatos (a ordem só
desempata entre antepassados sem relação entre si). O nome segue a convenção dos outros campos dos nós (`onEmbeddingsCreated`,
`onCreate`).

- `folder_mixin.ts`: schema Zod `z.array(z.string()).optional()`, getter, `update`, `toMetadata`.
- `NodeMetadata`: o campo opcional.
- Ao criar ou actualizar uma pasta:
  - aspectos desconhecidos → 400 `Unknown aspect(s) in extractProperties: x`;
  - mais de 10 → 400;
  - duplicados removidos, mantendo a ordem;
  - `[]` ou ausente = desligado.
- Apagar um aspecto referido numa pasta **não** é recusado; na execução, os aspectos que já não
  existem são ignorados com `Logger.warn`.

Exemplo:

```json
{
	"uuid": "entrada",
	"title": "Entrada",
	"mimetype": "application/vnd.antbox.folder",
	"parent": "--root--",
	"extractProperties": ["invoice", "receipt", "document"]
}
```

### E2.2 Quando corre

- Quando é publicado um `EmbeddingCreatedEvent` (a primeira indexação de um nó) e a **pasta-mãe
  directa** do nó tem `extractProperties` não vazio.
- **Não** corre em `EmbeddingUpdatedEvent`. A gravação feita pela própria extracção gera um
  `NodeUpdatedEvent`, que reindexa e publica `EmbeddingUpdated`. Ignorar esse evento evita ciclos.
- Não corre nas reindexações (que não publicam eventos) nem para pastas, smart folders ou nós sem
  conteúdo.
- Corre com o utilizador do evento (como os hooks de pastas), com `unknownTargets: "skip"`.
- Uploads **anónimos** não são processados (`Logger.info`). Não se eleva o contexto para o dono da
  pasta: a execução privilegiada de features está marcada para revisão em `AGENTS.md`.
- A subscrição fica no `PropertyExtractionService` (ou num subscritor dedicado ligado em
  `setup_tenants.ts`), e não como string de acção nos hooks da pasta.
- As falhas ficam só em log (`Logger.warn`/`Logger.error`); nunca lançam excepções para o event bus.

### E2.3 Resumo da última extracção no nó

Para se perceber no lightray porque é que um documento ficou por classificar, o nó guarda o resumo
da última extracção (automática ou manual):

```json
"propertiesExtraction": {
	"status": "no_match",
	"reason": "model_no_match",
	"aspect": null,
	"time": "2026-12-31T01:20:00.000Z"
}
```

- Campo opcional de `NodeMetadata`, gerido pelo sistema: os utilizadores não o podem definir (é
  retirado nos creates e updates, como os outros campos de sistema).
- `status`, `reason` e `aspect` têm os mesmos valores do relatório de E1.6.
- Em `applied`, é gravado no mesmo update que os aspectos e as propriedades.
- Nos outros estados, é gravado directamente no repositório, com contexto de sistema, **sem alterar
  `modifiedTime`** e **sem publicar `NodeUpdatedEvent`** (logo sem reindexar, sem hooks e sem
  arquivo). Um documento por classificar não aparece como modificado. Se falhar (por exemplo, nó
  apagado entretanto), ignora-se com `Logger.warn`.
- Testes: escrita nos estados todos; campo ignorado quando enviado por um utilizador; a escrita só
  do resumo não muda `modifiedTime` nem publica eventos.

### E2.4 Interacção com o arquivo automático

É o padrão "caixa de entrada": a pasta `/Entrada` tem `extractProperties`; um PDF carregado lá é
indexado, classificado como `invoice` e, como `invoice` tem localizações, é movido para
`/Facturas/2026/…`. Um documento que não encaixe em nenhum candidato fica em `/Entrada`, sem
alterações.

Um nó movido para uma pasta com `extractProperties` depois de já estar indexado não é processado
(não há `EmbeddingCreated`). Para esses casos usa-se a acção manual.

### E2.5 Testes (mínimo)

- schema do campo, validação no create/update da pasta (desconhecido, mais de 10, duplicados);
- `EmbeddingCreated` de um ficheiro numa pasta com o campo → extracção com o utilizador do evento;
- `EmbeddingUpdated` → não corre; a gravação da extracção não volta a disparar a extracção;
- pasta sem o campo, ou o nó numa subpasta → não corre;
- aspecto apagado depois de configurado → ignorado com aviso;
- caixa de entrada: o nó é classificado e movido pelas localizações;
- falha do modelo → só log; o upload não é afectado;
- upload anónimo → não corre.

### E2.6 Documentação

- `docs/nodes-and-aspects.md`: o campo, quando corre, o exemplo da caixa de entrada e o custo (uma
  chamada ao modelo por documento indexado na pasta).
- `openapi.yaml`: `propertiesExtraction` (só de leitura) e `extractProperties` no schema `NodeMetadata` (e nos schemas de criação e update
  de pastas, se forem separados).

Commit: `feat(aspects): run property extraction on folder embeddings`.

---

## Etapas do lightray

### LX1 — Acção manual "Extrair propriedades" (depois de `BACKEND ETAPA E1 VALIDADA`)

1. Quando o utilizador corre a acção `extract_properties` (menu de contexto de um ou mais nós, na
   pasta, na pesquisa ou no nó), abrir um diálogo próprio, `ExtractPropertiesDialog.vue`, em vez do
   `ActionParametersDialog` genérico (encaminhar pelo uuid da acção).
2. No diálogo:
   - escolher **um ou mais aspectos**, numa selecção múltipla simples, sem reordenar. Depois do
     passo 1b a ordem só desempata entre antepassados sem relação entre si; envia-se pela ordem em
     que foram escolhidos;
   - mostrar só os aspectos cujos filtros **pelo menos um** dos nós seleccionados satisfaz
     (reutilizar a lógica de `expandAspectHierarchyFilters` usada em
     `NodePropertiesGenericEditor.vue`); o backend recusa por nó, com o motivo `filters`;
   - no máximo 10 aspectos, como o backend;
   - texto de ajuda: "O modelo escolhe, entre estes aspectos, o que melhor descreve cada documento e
     preenche as propriedades. Se a escolha não for válida, fica o antepassado mais específico que o
     seja. Os valores já preenchidos não são alterados.";
   - botão **"Extrair"**.
3. Envio com `runAction` (`POST /api/actions/extract_properties/-/run`), com
   `{ uuids, parameters: { targets } }`, em **lotes de 2 nós**, um lote de cada vez, com barra de
   progresso. A resposta é síncrona e cada sessão do agente pode durar até 5 minutos, o mesmo limite
   do `fetch` do proxy; lotes de 2 mantêm a concorrência do backend e reduzem o risco, sem o
   eliminar. O limite de 10 do backend não muda.
   - Se o pedido expirar ou a rede falhar, os nós do lote ficam como "resultado desconhecido,
     verifique o documento" (não "falhou") e os lotes seguintes continuam.
   - Se um nó vier com `limit_exceeded`, os lotes seguintes não são enviados e o diálogo indica
     quantos nós ficaram por processar.
4. Resultado por nó:
   - estado (com texto em português para cada um dos cinco estados);
   - aspecto escolhido pelo modelo e aspecto aplicado (podem diferir, por exemplo `invoice` escolhido
     e `document` aplicado);
   - valores preenchidos, com o título das propriedades;
   - valores descartados e motivo;
   - aspectos recusados e motivo;
   - nova localização, se o nó mudou de pasta;
   - aviso de conteúdo truncado.
5. Depois de terminar, actualizar a lista de nós.
6. Erros 400 e 403 mostrados com a mensagem do servidor.
7. Testes unitários do encaminhamento, da ordem dos aspectos, dos lotes e da apresentação do
   relatório.

### LX2 — Campo "Extrair propriedades" nas pastas (depois de `BACKEND ETAPA E2 VALIDADA`)

1. Em `NodePropertiesGenericEditor.vue`, só para pastas: campo "Extrair propriedades" com
   selecção de aspectos (o mesmo componente da LX1), gravado em `extractProperties`.
   Lista vazia envia `[]`.
2. Selecção múltipla simples, sem reordenar (como na LX1). Texto de ajuda: "Quando um documento
   desta pasta é indexado pela primeira vez, o modelo escolhe, entre estes aspectos, o que melhor o
   descreve e preenche as propriedades. Se a escolha não for válida, fica o antepassado mais
   específico que o seja. Cada documento custa uma chamada ao modelo de IA."
3. Erros 400 do servidor (aspecto desconhecido, mais de 10) mostrados junto ao campo.
4. Nos detalhes de um nó, mostrar o resumo `propertiesExtraction` quando existir ("Última
   extracção: sem correspondência, o modelo não reconheceu nenhum dos aspectos — 31/12/2026 02:20").
   A hora é mostrada na hora local do utilizador (o `time` vem em UTC: `01:20Z` aparece como
   02:20 em Luanda).
5. Actualizar `shared/types/antbox` com `extractProperties` e `propertiesExtraction` em
   `NodeMetadata`.
6. Testes unitários.
