# Relações entre nós

## Problema

Uma propriedade `uuid` ou `uuid[]` liga um nó a outro, mas não diz a que tipo de nó pode ligar, não
limita o número de elementos de uma lista e não protege as referências quando o nó referido é
apagado. Hoje, apagar um processo deixa as facturas que o referem com uma referência pendurada, e
essas facturas deixam de poder ser actualizadas porque a validação exige que o nó referido exista.

## Decisão

### `target`

```ts
{ name: "process", type: "uuid", target: "process" }
{ name: "documents", type: "array", arrayType: "uuid", target: ["invoice", "receipt"] }
```

- `target?: string | string[]`, só válido em `type: "uuid"` ou em `type: "array"` com
  `arrayType: "uuid"`. Noutros tipos, o upload do aspecto é recusado.
- O nó referido tem de ter um dos aspectos indicados. Ter mais do que um deles também serve.
- Com herança, `target: "document"` aceita também os subtipos, porque os aspectos herdados ficam
  materializados no nó.
- Lista vazia e valores repetidos são recusados no upload.
- O upload não verifica se os aspectos de `target` existem: isso obrigaria a criar os aspectos numa
  ordem certa e impediria referências cruzadas. Um aspecto inexistente faz falhar a validação ao
  gravar nós.

### `minItems` e `maxItems`

- Só válidos em propriedades `array`; inteiros.
- `minItems >= 1`. Sem `required`, quer dizer "pode estar ausente, mas, se tiver valor, tem pelo
  menos N elementos".
- `required: true` sem `minItems` equivale a `minItems: 1`.
- `maxItems > 1` (com um só elemento usa-se `uuid` e não `uuid[]`) e `maxItems >= minItems`.

### Array vazio é valor vazio

`[]` passa a ser tratado como ausência de valor, tal como `undefined`, `null` e `""`. Uma
propriedade `required` com `[]` é recusada. Hoje `Aspects.isEmptyValue` aceita `[]`.

Esta regra vale para todas as propriedades `array`, não só as `uuid[]`. Nós já gravados com `[]`
numa propriedade obrigatória passam a falhar na próxima actualização; convém fazer um levantamento
em produção antes do deploy.

### Integridade ao apagar (`onDelete`)

```ts
{ name: "process", type: "uuid", target: "process", onDelete: "unset" }
```

- `onDelete?: "restrict" | "unset"`, por propriedade `uuid` ou `uuid[]`. Por omissão: `restrict`.
- `restrict`: apagar o nó referido é recusado enquanto houver nós a referi-lo por essa propriedade.
  A mensagem indica quais.
- `unset`: apagar o nó referido limpa a referência. Num `uuid[]` remove-se só esse uuid.
- A limpeza corre como sistema: não depende das permissões de quem apaga nem de bloqueios (*locks*)
  nos nós referentes. Fica no audit como actualização feita pelo sistema.
- Cada nó limpo gera um `NodeUpdatedEvent`; as features com `runOnUpdates` correm.
- `unset` numa propriedade `required`, ou que deixe o array abaixo de `minItems`, deixaria o nó
  referente inválido: nesses casos o apagar é recusado, como em `restrict`.
- Apagar uma pasta aplica as regras a todos os nós apagados com ela.
- Custo: cada `delete` pesquisa todas as propriedades `uuid` (sem filtrar por `target`, porque um
  nó pode ter perdido o aspecto depois de ser referido), nas formas uuid e fid.

## Fora de âmbito

Ver `aspect-future.md`.
