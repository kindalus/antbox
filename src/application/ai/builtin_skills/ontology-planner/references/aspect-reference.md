# Antbox Aspect Upload JSON Reference

This reference mirrors `src/domain/configuration/aspect_schema.ts`. Drafts passed to
`aspects.validate`, `aspects.upload`, `aspects.export`, and `POST /v2/aspects/-/upload` omit
`createdTime` and `modifiedTime` (the server sets both fields). The server drops undeclared keys on
save.

`POST /v2/aspects/-/upload` accepts either a single aspect JSON object or a JSON array of 1 to 200
aspect objects in the multipart `file` field. For a JSON array, every aspect must include `uuid`;
the server validates the complete set and saves parents before children in topological order.

## Aspect Fields

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `uuid` | `string` | yes | Kebab-case, min 4 chars: `/^([a-z][a-z0-9-]{3,}\|--[a-z][a-z0-9-]+--)$/` (never use `--name--`) |
| `title` | `string` | yes | Min 3 characters |
| `description` | `string` | no | Trimmed; omitting produces an upload warning |
| `labels` | `Record<string, string>` | no | BCP 47 keys (`/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/`); trimmed non-empty values |
| `aliases` | `string[]` | no | Trimmed non-empty strings; unique ignoring case and whitespace |
| `scopeNote` | `string` | no | Trimmed non-empty string describing inclusions and exclusions |
| `extends` | `string[]` | no | Existing or in-draft aspect UUIDs; unique; no cycles |
| `refinements` | `Record<string, AspectPropertyRefinement>` | no | Keys must be `<definingAspect>:<propertyName>` of inherited properties |
| `locations` | `string[]` | no | Non-empty array of auto-filing path templates starting with `/` or `$uuid=` |
| `locationPolicy` | `"existing" \| "create-if-missing"` | no | Defaults to `"existing"`; requires `locations` |
| `filters` | `NodeFilters` | no | 1D (AND) or 2D (OR) filter tuples; defaults to `[]`; no `fulltext`; no contradictions |
| `properties` | `AspectProperty[]` | no | Defaults to `[]`; unique `name` within the aspect |

## Property Fields (`AspectProperty`)

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `name` | `string` | yes | Kebab-case, min 3 chars: `/^[a-z][a-z0-9-]{2,}$/` |
| `title` | `string` | yes | Min 1 character |
| `description` | `string` | no | Trimmed non-empty string |
| `labels` | `Record<string, string>` | no | BCP 47 keys; trimmed non-empty values |
| `aliases` | `string[]` | no | Trimmed non-empty unique strings |
| `type` | `"uuid" \| "string" \| "number" \| "boolean" \| "object" \| "array" \| "date"` | yes | Scalar, ISO date/datetime, object, array, or node reference (`uuid`) |
| `arrayType` | `"string" \| "number" \| "uuid"` | no | Required whenever `type` is `"array"` |
| `contentType` | `string` | no | Optional MIME hint for string or content fields |
| `required` | `boolean` | no | Value must be present and non-empty |
| `readonly` | `boolean` | no | Write-once (can be set while empty; later updates keep the stored value) |
| `searchable` | `boolean` | no | Indexed into full-text search metadata |
| `validationRegex` | `string` | no | Valid JS RegExp (`string` and `array<string>`) |
| `validationList` | `Array<string \| number>` | no | Allowed values; must match `validationRegex` when both are set |
| `validationFilters` | `NodeFilters` | no | Checked against referenced nodes (`uuid` / `array<uuid>`); supports `@field` and `${field}` |
| `defaultValue` | `string \| number \| boolean` | no | Must satisfy the property rules; forbidden on `array` and `object` |
| `target` | `string \| string[]` | no | `uuid` / `array<uuid>` only; valid unique aspect UUID(s); unknown targets warn only |
| `minItems` | `number` | no | `array` only; integer >= 1 and `<= maxItems` |
| `maxItems` | `number` | no | `array` only; integer >= 2 and `>= minItems` |
| `onDelete` | `"restrict" \| "unset"` | no | `uuid` / `array<uuid>` only; defaults to `"restrict"` |

## Refinement Fields (`AspectPropertyRefinement`)

Only these keys are valid (the server rejects extra keys):

- `required`: `true`
- `readonly`: `true`
- `validationList`: `Array<string | number>` (non-empty subset of the inherited list)
- `validationRegex`: `string` (valid JS RegExp intersected with inherited regexes)
- `validationFilters`: `NodeFilters` (intersected with inherited filters)
- `minItems`: integer >= 1 (may only increase)
- `maxItems`: integer >= 2 (may only decrease; `minItems <= maxItems`)

## Filter Tuples (`NodeFilters`)

- 1D array = AND (`[["mimetype", "==", "application/pdf"], ["invoice:total", ">", 0]]`); 2D array =
  OR of AND groups.
- Operators: `"=="`, `"!="`, `"<"`, `"<="`, `">"`, `">="`, `"match"`, `"in"`, `"not-in"`,
  `"contains"`, `"contains-all"`, `"contains-any"`, `"not-contains"`, `"contains-none"`.
- `@field` reads the node's parent folder.
- `${field}` reads another field on the node (or on the holder node in `validationFilters`). Write
  `"${field}"` as the exact filter value. Search `find` and smart folders reject `${field}`.
  `${@field}` and `fulltext` are rejected.

## Location Template Formatting

- Anchors: start with `/` (from root), `$uuid=<folderUuid>/...`, or `$uuid={aspect:prop}/...`
  (single `uuid` property; never auto-created; `$uuid=` allowed only as the first segment).
- Interpolations: `{field}` or `{field, format}` (one-level dot-navigation allowed on `uuid`
  properties, for example `{invoice:customer.title, %.10s}`).
- Dates (LDML): `yyyy`, `MM`, `dd`, `yyyy-MM`, `yyyy-MM-dd`.
- Text and numbers (printf): `%.10s`, `%04d`, `%.2f`.

## Complete Validated Example

```json
[
  {
    "uuid": "client",
    "title": "Cliente",
    "description": "Customer entity linked to commercial documents.",
    "labels": {
      "en": "Client",
      "pt": "Cliente"
    },
    "aliases": ["customer", "entidade cliente"],
    "filters": [
      ["mimetype", "==", "application/vnd.antbox.metanode"]
    ],
    "properties": [
      {
        "name": "tax-id",
        "title": "NIF",
        "description": "Tax identification number.",
        "type": "string",
        "required": true,
        "searchable": true,
        "validationRegex": "^[0-9]{9,14}$"
      }
    ]
  },
  {
    "uuid": "document",
    "title": "Documento",
    "description": "Base classification for dated business documents.",
    "labels": {
      "en": "Document",
      "pt": "Documento"
    },
    "filters": [
      ["mimetype", "==", "application/pdf"]
    ],
    "properties": [
      {
        "name": "date",
        "title": "Data",
        "description": "Issue date on the document.",
        "type": "date",
        "required": true
      },
      {
        "name": "status",
        "title": "Estado",
        "description": "Lifecycle status of the document.",
        "type": "string",
        "validationList": ["draft", "issued", "paid", "cancelled"],
        "defaultValue": "issued"
      }
    ]
  },
  {
    "uuid": "invoice",
    "title": "Factura",
    "description": "Fiscal invoice issued to a customer.",
    "scopeNote": "Includes fiscal invoices and credit notes; excludes quotes and proformas.",
    "labels": {
      "en": "Invoice",
      "pt": "Factura"
    },
    "aliases": ["fatura", "factura comercial"],
    "extends": ["document"],
    "refinements": {
      "document:status": {
        "required": true,
        "validationList": ["issued", "paid", "cancelled"]
      }
    },
    "locations": [
      "/Facturas/{document:date, yyyy}/{document:date, yyyy-MM-dd} - {invoice:customer.title, %.20s}",
      "/Facturas/Por classificar/"
    ],
    "locationPolicy": "create-if-missing",
    "filters": [],
    "properties": [
      {
        "name": "number",
        "title": "Número",
        "description": "Invoice serial number.",
        "type": "string",
        "required": true,
        "searchable": true
      },
      {
        "name": "amount",
        "title": "Valor",
        "description": "Total invoice amount.",
        "type": "number",
        "required": true
      },
      {
        "name": "customer",
        "title": "Cliente",
        "description": "Customer to whom the invoice was issued.",
        "type": "uuid",
        "target": "client",
        "onDelete": "restrict",
        "required": true
      }
    ]
  },
  {
    "uuid": "project",
    "title": "Projeto",
    "description": "Project container folder holding related documents.",
    "filters": [
      ["mimetype", "==", "application/vnd.antbox.folder"]
    ],
    "properties": [
      {
        "name": "code",
        "title": "Código",
        "description": "Unique project code.",
        "type": "string",
        "required": true,
        "searchable": true
      }
    ]
  },
  {
    "uuid": "project-note",
    "title": "Nota de Projeto",
    "description": "Document filed inside its referenced project folder.",
    "extends": ["document"],
    "locations": [
      "$uuid={project-note:project}/Notas/",
      "/Projetos/Por classificar/"
    ],
    "locationPolicy": "create-if-missing",
    "filters": [],
    "properties": [
      {
        "name": "project",
        "title": "Projeto",
        "description": "Target project folder.",
        "type": "uuid",
        "target": "project",
        "onDelete": "restrict",
        "required": true
      }
    ]
  }
]
```
