# Aspectos: propostas futuras

Estado: nada deste documento é para implementar agora. A secção "A rever" tem propostas com
especificação suficiente para serem retomadas; a secção "Deixado de fora" regista o que foi
discutido e posto de lado, com a razão.

Completa os documentos de vocabulário, herança, relações, localizações e verificação do modelo dos
aspectos (`docs/ideas/aspect-*.md`).

## A rever

### Disjunção declarada

**O que é.** Uma declaração de que dois tipos são incompatíveis: nenhum nó pode ser ao mesmo tempo
uma factura e uma nota de crédito. Em OWL chama-se `owl:disjointWith`. Serve para apanhar erros de
classificação (à mão, por uma feature ou pelo agente) e torna o modelo mais explícito.

```json
{ "uuid": "invoice", "disjointWith": ["credit-note", "proforma"] }
```

- Um nó não pode ter ao mesmo tempo dois aspectos disjuntos, nem descendentes deles.
- A relação é simétrica: basta declará-la num dos aspectos.
- Hoje aproxima-se com `filters: [["aspects", "not-contains", "credit-note"]]`. A declaração própria
  é mais clara, aparece no catálogo do agente e entra na detecção de modelos impossíveis (por
  exemplo, `invoice extends [document, credit-note]` com `document` disjunto de `credit-note`).

### Aspectos virtuais (classificação automática por regras)

**O que é.** Um aspecto que não se atribui: um nó pertence-lhe quando os seus dados cumprem uma
condição. "Factura vencida" é uma factura cuja data de vencimento passou e que não foi paga. Em OWL
corresponde a uma classe definida (`owl:equivalentClass`), com condição necessária e suficiente. No
Antbox, os `filters` de um aspecto são só condição necessária; o aspecto virtual tem uma condição
suficiente, avaliada no momento da pesquisa. Nada é gravado nos nós.

**Payload:**

```json
{
	"uuid": "overdue-invoice",
	"title": "Factura vencida",
	"description": "Factura cuja data de vencimento já passou e que ainda não foi paga.",
	"labels": { "en": "Overdue invoice" },
	"aliases": ["factura em atraso", "fatura vencida"],
	"extends": ["invoice"],
	"definition": [
		["invoice:dueDate", "<", "${today}"],
		["invoice:paid", "==", false]
	]
}
```

O exemplo assume que `invoice` define `dueDate` (data) e `paid` (booleano com
`defaultValue: false`, para todas as facturas terem o campo gravado e `== false` dar o mesmo
resultado em memória e em SQL).

**Regras:**

- Ter `definition` torna o aspecto virtual. A sintaxe é a das pesquisas (AND numa lista simples,
  grupos OR numa lista de listas).
- `extends` junta a condição do pai: com `extends: ["invoice"]`, a definição fica implicitamente
  `aspects contains invoice AND …`.
- `${today}` e `${now}` são valores novos: a data e a hora em que a pesquisa corre, em UTC. Não
  colidem com `${campo}`, porque os campos sem prefixo são só os do nó e nenhum se chama `today` ou
  `now`.
- `${campo}` é recusado numa definição: a definição é uma pesquisa à base de dados, e as pesquisas
  não comparam dois campos do mesmo nó.
- `@campo` é aceite, como nas pesquisas.
- Um aspecto virtual não pode ter `properties`, `filters`, `locations` nem `locationPolicy`, não pode
  ser usado como `target` e não pode ser pai de um aspecto normal. Pode herdar de outro aspecto
  virtual, acumulando as definições.
- Nunca pode ser atribuído: gravar um nó com um aspecto virtual em `aspects` é recusado, venha o
  pedido da API, do lightray, de uma feature, do agente ou do WebDAV. A pertença decorre só dos
  dados.
- `not-contains` e `contains-none` sobre aspectos virtuais são recusados (a negação obrigaria a
  negar cada condição e a multiplicar os grupos OR).
- A leitura de um nó não mostra os aspectos virtuais a que pertence.

**Utilização.** Em qualquer filtro, a condição sobre o aspecto é substituída pela definição:

```
aspects contains overdue-invoice
        ↓
aspects contains-any [invoice, …descendentes], invoice:dueDate < 2026-12-30, invoice:paid == false
```

Nos filtros avaliados em memória contra um nó, a definição é avaliada directamente contra esse nó.

**UI e agente.** O lightray não mostra os aspectos virtuais na lista de aspectos que se podem
acrescentar a um nó; mostra-os onde se escrevem filtros e nas smart folders. O catálogo do agente
marca-os como virtuais, para serem usados em pesquisas e nunca atribuídos.

**Diferença em relação a uma smart folder.** O resultado é o mesmo, mas o aspecto virtual é um tipo
com significado: entra no catálogo com descrição e aliases, combina-se com outros filtros, herda e é
herdado, e várias smart folders podem usá-lo sem repetir a definição.

### Exportação do modelo em RDFS e SHACL

**O que é.** Um endpoint que exporta o modelo de aspectos do tenant em Turtle, a notação textual do
RDF. O vocabulário vai em RDFS/SKOS (o que cada tipo e campo significa) e as regras em SHACL (como
os dados devem estar). Serve para abrir e rever o modelo em ferramentas de ontologias (Protégé),
documentá-lo num formato independente do Antbox, validar dados exportados com um validador SHACL
externo e dar a outros sistemas uma descrição formal dos tipos de documento.

**Vocabulário:**

| Antbox                        | RDF                                         |
| ----------------------------- | ------------------------------------------- |
| aspecto                       | `rdfs:Class`                                |
| `extends`                     | `rdfs:subClassOf`                           |
| propriedade                   | `rdf:Property` com `rdfs:domain`            |
| tipo da propriedade, `target` | `rdfs:range` (`xsd:date`, `xsd:decimal`, …) |
| `title`, `labels`             | `rdfs:label` com etiqueta de língua         |
| `description`                 | `rdfs:comment`                              |
| `aliases`                     | `skos:altLabel`                             |
| `scopeNote`                   | `skos:scopeNote`                            |
| `disjointWith`                | `owl:disjointWith`                          |

**Regras:**

| Antbox                    | SHACL                              |
| ------------------------- | ---------------------------------- |
| aspecto                   | `sh:NodeShape`                     |
| `required`, `minItems`    | `sh:minCount`                      |
| `maxItems`; valor simples | `sh:maxCount` (1 no valor simples) |
| `validationRegex`         | `sh:pattern`                       |
| `validationList`          | `sh:in`                            |
| `target`                  | `sh:class`                         |
| `validationFilters`       | `sh:node` com uma shape anónima    |

Exemplo do resultado:

```turtle
ab:invoice a rdfs:Class, sh:NodeShape ;
  rdfs:subClassOf ab:document ;
  rdfs:label "Factura"@pt, "Invoice"@en ;
  skos:altLabel "FT", "fatura" ;
  sh:property [ sh:path ab:invoice-amount ; sh:datatype xsd:decimal ; sh:minCount 1 ; sh:maxCount 1 ] .
```

As regras próprias do Antbox sem equivalente em SHACL Core (`${campo}`, `@campo`, `locations`)
ficam de fora ou como comentário.

## Deixado de fora

### Hierarquia de propriedades (`subPropertyOf`)

**O que é.** Declarar que uma propriedade é um caso particular de outra: o cliente de uma factura, o
pagador de um recibo e a contraparte de um contrato são todos "partes" do documento. Pesquisar por
`fiscal-document:party` encontraria os três. Ao contrário da herança, liga propriedades diferentes,
com nomes e significados próprios, mesmo entre aspectos sem relação. **Porque ficou de fora:** cada
condição expandida multiplica os grupos OR das pesquisas, os valores ficam ambíguos em
`${campo}` e `locations` quando um nó tem várias subpropriedades, e a herança já resolve a maioria
dos casos. Retomar se aparecerem modelos grandes com papéis repetidos (retenção por "data
relevante", pesquisas por entidade em todos os papéis).

### Aspectos definidos materializados

**O que é.** A variante gravada dos aspectos virtuais: o aspecto é acrescentado ou retirado do nó
quando a condição muda, o que permite efeitos (arquivar facturas vencidas noutra pasta, disparar uma
feature de lembrete). **Porque ficou de fora:** condições que dependem do tempo obrigam a uma tarefa
periódica de reavaliação, e com "um aspecto por ramo" o nó trocaria `invoice` por `overdue-invoice` e
de volta. Retomar só com casos reais que precisem de efeitos.

### Relações inversas

**O que é.** Navegar uma relação ao contrário: a partir do processo, ver as facturas que o referem
pela propriedade `invoice:process`. Em OWL é `owl:inverseOf`. Seria calculada (uma pesquisa), não
gravada nos dois lados. **Porque ficou de fora:** decisão de produto, para mais tarde. Quando for
retomada: um campo `inverse` com nome e título na propriedade, um endpoint `related` com as relações
de saída e de entrada agrupadas, filtradas pelas permissões de leitura, e uma ferramenta para o
agente.

### Características das relações (transitiva, simétrica)

**O que é.** Uma relação transitiva propaga-se (se A é parte de B e B é parte de C, A é parte de C);
uma simétrica vale nos dois sentidos (se A está relacionado com B, B está relacionado com A).
**Porque ficou de fora:** já é inferência, com custo de pesquisa recursiva, e não há casos reais.

### Fuso horário do tenant

**O que é.** Uma configuração `timezone` por tenant, usada para formatar datas com hora
(`createdTime`, `modifiedTime`) nas `locations` e nos valores `${today}`/`${now}`. Sem ela, um
documento criado às 00:30 em Luanda conta como do dia anterior. **Porque ficou de fora:** por
enquanto as datas com hora são formatadas em UTC; as propriedades `date` sem hora não são afectadas.

### Exportar os nós como RDF ou consultá-los com SPARQL

**O que é.** Além do modelo, exportar os próprios documentos e metadados como RDF (por exemplo,
JSON-LD), ou oferecer um endpoint SPARQL para consultas em grafo. **Porque ficou de fora:** só faz
sentido com uma necessidade real de integração com outros sistemas semânticos.

### Importar o modelo a partir de RDF

**O que é.** O caminho inverso da exportação: criar aspectos a partir de uma ontologia RDFS/OWL ou
de shapes SHACL feitas noutra ferramenta. **Porque ficou de fora:** a tradução não é completa nos
dois sentidos (OWL tem construções sem equivalente no Antbox) e não há procura.

### Equivalência com vocabulários externos (`equivalentTo`)

**O que é.** Declarar que um aspecto ou propriedade corresponde a um termo de um vocabulário público,
por exemplo `invoice` ≡ `https://schema.org/Invoice`. **Porque ficou de fora:** não é necessário;
seria útil só para integração ou exportação para terceiros.

### Expansão da pesquisa pelos aliases

**O que é.** Reconhecer um alias numa pesquisa de texto e transformá-lo num filtro: quem procura
"fatura" encontraria os nós com o aspecto `invoice`. **Porque ficou de fora:** é uma funcionalidade
de pesquisa à parte, com risco de falsos positivos em palavras comuns. Os aliases servem, para já, o
catálogo do agente, o classificador e o UI.

### Tradução da `scopeNote`

**O que é.** Notas de âmbito em várias línguas, como os `labels`. **Porque ficou de fora:** uma só
nota, na língua do tenant, chega por agora.

### Herança de `defaultValue` refinado

**O que é.** Permitir que um aspecto filho mude o valor por omissão de uma propriedade herdada (por
exemplo, `document:currency` com omissão `AOA` no pai e `USD` numa factura de importação).
**Porque ficou de fora:** dois pais podiam dar valores diferentes à mesma propriedade, e o
refinamento deixaria de ser só "apertar regras".

### Mundo aberto

**O que é.** O pressuposto da OWL: o que não está dito é desconhecido, não falso. Uma factura sem
cliente não é inválida, apenas tem um cliente que ninguém registou. **Porque ficou de fora:** num
sistema documental, recusar dados que não cumprem as regras é uma vantagem. O Antbox continua em
mundo fechado.

### Raciocinador OWL completo

**O que é.** Um motor que deduz automaticamente classes, relações e inconsistências a partir dos
axiomas da ontologia. **Porque ficou de fora:** é caro e difícil de prever. A expansão de subtipos
nas pesquisas, os aspectos virtuais e as regras explícitas dão quase todo o benefício.
