# Localizações dos aspectos (plano de arquivo)

## Problema

Nada liga o tipo de um documento ao sítio onde ele deve viver. Uma factura pode ser carregada em
qualquer pasta, com qualquer nome, e quem arquiva tem de criar à mão a estrutura de pastas por ano,
mês ou cliente.

## Decisão

### `locations` e `locationPolicy`

```ts
{
	uuid: "invoice",
	locationPolicy: "create-if-missing",
	locations: [
		"/Facturas/{invoice:date, yyyy}/{invoice:date, yyyy-MM}/{invoice:date, yyyy-MM-dd} - {invoice:customer.title, %.10s}",
		"/Invalidos/",
	],
}
```

- `locations?: string[]`: modelos de caminho, por ordem de preferência. Servem para validar e para
  arquivar automaticamente.
- `locationPolicy?: "existing" | "create-if-missing"`, por aspecto. Por omissão: `existing`.
  - `existing`: só se arquiva em pastas que já existem.
  - `create-if-missing`: as pastas em falta são criadas pelo sistema e herdam as permissões da
    pasta-mãe.

### Sintaxe dos modelos

- Texto livre, com campos entre chavetas: `{campo}` ou `{campo, formato}`. A vírgula separa o
  formato porque os dois pontos já fazem parte das chaves (`invoice:amount`).
- Campos:
  - sem prefixo: campos do próprio nó (`title`, `createdTime`, …);
  - `aspecto:propriedade`: propriedades do nó (`invoice:amount`);
  - `aspecto:propriedade.campo`: um campo do nó referido por uma propriedade `uuid`
    (`{invoice:customer.title}`). Só um nível; lido como sistema;
  - `@campo`: campo da pasta de destino. Só é permitido no segmento do título; nos segmentos de
    pasta é recusado no upload do aspecto, porque seria circular.
- Formatos:
  - datas: padrões Unicode LDML (`yyyy`, `MM`, `dd`, `MMMM`). `mm` são minutos;
  - texto e números: printf (`%.10s` trunca a 10 caracteres, `%05d`, `%.2f`).
- Um `/` dentro de um valor é substituído por `-`.

### Pasta ou título

- Um caminho que acaba em `/` indica só a pasta: o nó fica dentro dela e o título é livre
  (`/Invalidos/`).
- Um caminho que não acaba em `/` define também o título do nó no último segmento. O título enviado
  pelo utilizador é substituído; nos ficheiros, a extensão original mantém-se, a menos que o modelo a
  inclua. Se já existir um nó com o mesmo título nessa pasta, acrescenta-se ` (2)`, ` (3)`, ….

### Ordem e arquivo

- Em cada criação e actualização, o Antbox percorre a lista por ordem e o nó fica na primeira
  localização que dá.
- Uma localização não dá quando um campo não tem valor, quando o caminho não existe (com
  `existing`) ou quando os filtros da pasta de destino recusam o nó.
- Se nenhuma der, a gravação é recusada com a lista do que falhou. Convém terminar a lista com uma
  rede de segurança, como `/Invalidos/`.
- A ordem é estrita: um movimento manual para outra localização é recusado. Uma factura em
  `/Invalidos/` cuja data seja corrigida sai sozinha para a localização certa.

### Herança e vários aspectos com `locations`

- Um filho sem `locations` próprias usa as do pai mais próximo que as tenha.
- Um filho com `locations` próprias substitui as do pai.
- Um nó com dois aspectos de ramos diferentes (por exemplo, irmãos) que tenham ambos `locations`,
  próprias ou herdadas, é recusado.

### Limitações

- A localização só é recalculada quando o próprio nó é gravado. Mudar o nome de uma pasta, de um
  cliente referido ou a lista de `locations` não re-arquiva os nós existentes.

## Decisões complementares

1. **Criação concorrente.** Duas facturas do mesmo dia gravadas ao mesmo tempo podem criar duas
   pastas `2026-08-12`, ou dois nós com o mesmo título. A criação de pastas e o cálculo do sufixo
   ` (2)` são serializados por tenant e caminho, com nova pesquisa depois de obter a vez. Um bloqueio
   em memória chega enquanto houver um só processo de backend.
2. **Nós existentes.** Uma acção no aspecto (no lightray, um botão "Re-arquivar") para re-arquivar todos os nós de um aspecto, com modo de
   simulação que mostra para onde iria cada nó sem mexer em nada. O modo de simulação serve também
   para testar modelos novos.
3. **Validação dos modelos no upload do aspecto:** sintaxe; caminho absoluto; formato compatível com
   o tipo da propriedade (LDML só em datas, `%d` só em números); `.campo` só em propriedades `uuid`
   simples; arrays recusados; `@` só no segmento do título; nenhum caminho dentro das pastas de
   sistema. Uma chave de outro aspecto é aceite: se o nó não a tiver, a localização não dá.
4. **Caracteres e espaços.** Além de `/`, os caracteres que o Windows recusa (`\ : * ? " < > |`) e
   os de controlo passam a `-`, porque estes nomes chegam ao WebDAV. Os valores são aparados; um
   valor só com espaços conta como vazio. Os títulos comparam-se exactamente (maiúsculas contam),
   depois de normalização Unicode NFC.
5. **Chavetas literais:** `{{` e `}}`, como no ICU e no Python.
6. **Arquivo como sistema.** Quem grava não precisa de permissão de escrita na pasta de destino: o
   plano de arquivo foi definido por quem administra os aspectos. As pastas que ficam vazias depois
   de um re-arquivo não são apagadas.
7. **Quando o aspecto é acrescentado depois.** Um nó carregado sem aspecto (no WebDAV, por exemplo)
   e classificado mais tarde, à mão, por uma feature ou pelo agente, é arquivado nesse momento. O
   movimento gera um `NodeUpdatedEvent` como qualquer outro.

## Fora de âmbito

Ver `aspect-future.md`.
