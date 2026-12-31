# Herança entre aspectos

## Problema

Os aspectos não têm hierarquia: não há forma de dizer que uma factura é um documento, nem de
pesquisar todos os documentos (facturas, recibos, notas de crédito) com um só filtro sobre
propriedades comuns. Cada aspecto repete as propriedades partilhadas, com chaves diferentes.

## Decisão

### `extends`

Um aspecto pode herdar de um ou mais aspectos:

```ts
{
	uuid: "document",
	title: "Documento",
	properties: [{ name: "date", title: "Data", type: "date" }],
}

{
	uuid: "invoice",
	title: "Factura",
	extends: ["document"],
	properties: [{ name: "amount", title: "Valor", type: "number" }],
}
```

A herança é "é um": `invoice extends document` só é válido se todo o nó com `invoice` for um
documento. Um ano, um cliente ou um estado não são subtipos, são valores de propriedades
(`invoice-2026 extends invoice` é um erro de modelação).

### Regras

- Uma propriedade herdada mantém a chave do aspecto que a define. A factura usa `document:date`; não
  existe `invoice:date`. Cada propriedade é guardada uma só vez no nó.
- A herança pode ser múltipla. Em diamante (B e C herdam de D, A herda de B e C), as propriedades de
  D aparecem uma vez, com a chave `D:…`. Dois pais com propriedades de nome igual (`b:date` e
  `c:date`) não colidem: são propriedades diferentes.
- Ciclos são recusados no upload.
- Os `filters` dos pais aplicam-se também ao filho.
- Uma propriedade nova do filho com o nome de uma do pai (`invoice:date` ao lado de
  `document:date`) é uma propriedade diferente. É permitida, mas o upload emite um aviso.

### Refinamento de propriedades herdadas

O filho pode apertar as regras de uma propriedade herdada, nunca alargá-las: as regras do pai
continuam a aplicar-se ao nó.

```ts
{
	uuid: "invoice",
	extends: ["document"],
	refinements: {
		"document:date": { required: true },
	},
}
```

| Campo               | Refinamento permitido                                 |
| ------------------- | ----------------------------------------------------- |
| `required`          | `false` → `true`                                      |
| `readonly`          | `false` → `true`                                      |
| `validationList`    | só um subconjunto da lista do pai                     |
| `validationRegex`   | acrescenta um padrão; o valor tem de cumprir os dois  |
| `validationFilters` | acrescenta filtros; aplicam-se os do pai e os do filho |
| `type`, `arrayType` | não podem mudar                                       |
| `defaultValue`      | não, para já                                          |

`defaultValue` fica de fora porque dois aspectos do mesmo nó podiam dar valores por omissão
diferentes à mesma propriedade herdada.

### Um aspecto por ramo

Os antepassados não são gravados no nó: `aspects` guarda só os aspectos declarados, e um nó não pode
ter ao mesmo tempo um aspecto e um dos seus antepassados.

```
A ─┬─ B ── C
   └─ D
```

| Aspectos do nó        | Aceite? |
| --------------------- | ------- |
| `B, D` ou `C, D`      | sim     |
| `A, B`, `A, C`, `A, D`| não     |

- Gravar um nó com um aspecto e um antepassado dele é recusado, com uma mensagem que indica o par.
- Remover `C` de um nó que só tem `C` deixa-o sem aspectos desse ramo. Para manter `A`, é preciso
  declará-lo explicitamente.
- Uma mudança de hierarquia que crie esse conflito em nós existentes (por exemplo, `D` passar a
  herdar de `B` com nós que têm `B, D`) é recusada enquanto esses nós existirem.

```ts
// enviado e gravado
{ title: "FTM", aspects: ["invoice"], properties: { "document:date": "2026-08-12", "invoice:amount": 1500 } }
```

### Expansão nas pesquisas

Como os antepassados não estão gravados, uma condição sobre um aspecto passa a abranger os seus
descendentes. A expansão é feita antes de pesquisar, por isso funciona em todos os repositórios:

```
aspects contains document
        ↓
aspects contains-any [document, invoice, receipt, credit-note]
```

- Aplica-se a pesquisas, smart folders e filtros avaliados contra um nó (aspectos, pastas, features,
  workflows, `validationFilters`), aos operadores `contains`, `contains-any`, `contains-all`,
  `not-contains` e `contains-none` sobre `aspects`.
- `target: "document"` aceita nós com `document` ou com um dos seus descendentes.
- Mudar a hierarquia não obriga a reescrever nós: a expansão usa sempre a hierarquia actual.

### Resolução de chaves herdadas em filtros

Em pesquisas e em filtros avaliados contra um nó (aspectos, pastas, features, workflows,
`validationFilters`) e nos valores `${campo}`, uma chave `aspecto:propriedade` em que o aspecto não
define a propriedade, mas um antepassado sim, é reescrita para a chave do antepassado, com uma
condição sobre o aspecto pedido:

```
invoice:date == 2026-08-12
        ↓
aspects contains invoice, document:date == 2026-08-12
```

(`aspects contains invoice` é depois expandido para incluir os descendentes de `invoice`.)

| Pesquisa                      | Resultado                                     |
| ----------------------------- | --------------------------------------------- |
| `document:date == 2026-08-12` | todos os documentos dessa data (facturas, …)  |
| `invoice:date == 2026-08-12`  | só as facturas dessa data                     |

- A condição `aspects contains invoice` mantém o significado de "a data das facturas"; sem ela, a
  pesquisa devolvia também recibos e notas de crédito.
- Se dois antepassados definirem a mesma propriedade, a chave é ambígua e o filtro dá erro a pedir a
  chave completa.
- Na gravação não há reescrita: criar ou actualizar um nó com `invoice:date` dá erro de validação.
  Só existe uma forma de gravar cada dado.

O catálogo de aspectos e o UI mostram as propriedades herdadas com a chave completa e a origem, por
exemplo `document:date (herdada de Documento)`.

### Outras decisões

- Mudar a hierarquia de um aspecto em uso (por exemplo `invoice` passa a herdar também de
  `archived`) é recusado enquanto houver nós que falhariam as regras do novo pai.
- Filtros sobre chaves que nenhum aspecto define dão erro, em vez de devolverem zero resultados sem
  aviso. Vale também sem herança (erros de escrita como `invoice:dat`).

## Fora de âmbito

Ver `aspect-future.md`.
