# Detecção de modelos impossíveis

## Problema

Um aspecto com regras que nenhum nó consegue cumprir é aceite no upload. O erro só aparece quando
alguém tenta gravar um nó, longe de quem escreveu o aspecto, e muitas vezes com uma mensagem que não
aponta para a causa.

## Decisão

O upload do aspecto passa a recusar as contradições que se detectam sem olhar para dados.

Já existe: o `defaultValue` é validado contra o tipo, a `validationList` e o `validationRegex` da
própria propriedade.

A acrescentar:

| Contradição                                                  | Exemplo                                                    |
| ------------------------------------------------------------ | ---------------------------------------------------------- |
| Valores de `validationList` que falham o `validationRegex`   | lista `["2026"]` com regex `^[A-Z]+$`                      |
| `filters` do aspecto que se contradizem                      | `mimetype == application/pdf` e `mimetype == image/png`    |
| `minItems` maior do que `maxItems`                           | `minItems: 3`, `maxItems: 2`                               |
| Refinamentos de pais diferentes sem valores em comum         | pai 1 limita a `["A", "B"]`, pai 2 limita a `["C"]`        |
| Filtros dos pais incompatíveis com os do filho               | pai só para pastas, filho só para PDFs                     |
| Modelos de `locations` inválidos                             | ver `aspect-locations.md`                                  |

- As contradições certas dão erro; as prováveis (por exemplo, um `target` que não existe, ou um
  aspecto sem `description`) dão aviso.
- Só os casos simples: listas, regex sobre listas finitas, igualdades e intervalos nos filtros. Não
  é um verificador lógico completo.

## Entrega

Cada verificação entra com a funcionalidade a que pertence: as de listas, regex e filtros com as
relações (que já trazem `minItems` e `maxItems`), as de refinamentos e filtros dos pais com a
herança, e as de modelos com as localizações.
