# Antbox Ontology Modeling Rules

Apply every rule below while negotiating and drafting aspects so you never propose structures Antbox
rejects.

## Hierarchy and Classification

- **One aspect per branch:** a node may carry at most one aspect from any inheritance branch. Keep
  only the most specific aspect (e.g. `invoice`, never both `document` and `invoice`).
- **Inheritance (`extends`):** multiple inheritance is allowed; direct or indirect cycles are
  rejected. Deleting an aspect that another aspect extends is blocked.
- **Refinements (`refinements`):** keyed by the inherited property's qualified key
  (`<definingAspect>:<propertyName>`). Refinements strictly tighten constraints:
  - `required: true` and `readonly: true` can only be added (`false` is rejected).
  - `validationList` must be a non-empty subset of the inherited list (or add a list when none
    existed).
  - `validationRegex` and `validationFilters` are intersected with inherited ones (all must match).
  - `minItems` may only increase; `maxItems` may only decrease; `minItems <= maxItems`.
  - `type`, `arrayType`, `defaultValue`, `target` and `onDelete` cannot be refined; refinement
    `validationRegex` only on `string`/`array<string>`, `validationFilters` only on `uuid`,
    `min`/`maxItems` only on arrays.

## Properties and Relations

- **Qualified property keys:** stored on nodes as `<definingAspectUuid>:<propertyName>`. Inherited
  properties always keep the UUID of the aspect that originally defined them — use that key in
  node properties, `refinements`, `filters`, and `locations`.
- **Relation constraints:** `target` and `onDelete` are allowed only on `type: "uuid"` or
  `type: "array"` with `arrayType: "uuid"`.
- **Array bounds:** `minItems` (integer >= 1) and `maxItems` (integer >= 2, `>= minItems`) are
  allowed only on `type: "array"`.
- **Referential integrity (`onDelete`):** defaults to `"restrict"` (blocks deleting a referenced
  node). Setting `onDelete: "unset"` clears the reference on delete, except when clearing would
  violate `required: true` or `minItems`, in which case deletion is still blocked with 400.
- **Empty values:** in non-`string` properties, `""` means no value (like `null`). In `array`
  properties, `[]` also means no value. `defaultValue` is not allowed on `array` or `object`.
- **Cross-field filters (`${field}`):** the value must be exactly `"${field}"` (no surrounding text,
  not inside a list); it keeps its type; the condition fails when the field is empty; `find`/smart
  folders reject it.

## Constructs Not Supported in Antbox

Do not propose or attempt to encode:

- Class disjointness (`owl:disjointWith`)
- Inverse object properties (`owl:inverseOf`)
- Property hierarchies (`rdfs:subPropertyOf`)
- Defined / equivalent classes (`owl:equivalentClass`)

## Auto-filing Locations (`locations`)

- **Evaluation order:** templates are tried in order; the first whose required fields are present
  and whose destination folder exists (or can be created under `locationPolicy: "create-if-missing"`)
  and accepts the node wins.
- **No match = save rejected:** if no template applies (missing field value, missing folder under
  `"existing"`, locked/unwritable folder, folder filters reject, segment < 3 chars),
  creating/updating the node fails with 400. Always end the list with a literal folder-only fallback
  such as `"/Facturas/Por classificar/"`, and use only required properties in the first template.
- **Folder vs title:** a trailing `/` sets only the destination folder (keeping the node's current
  title). Without a trailing `/`, the last segment sets the node's title (preserving a coherent
  file extension).
- **Inheritance and conflicts:** a child inherits `locations` from its nearest ancestor that defines
  them; when two parents define different effective `locations`, the child must define its own.
- **One location-bearing aspect per node:** a node cannot carry two aspects from different branches
  that both define effective `locations`.
- **Segment length:** literal path/title segments must be at least 3 characters (matching Antbox's
  minimum node title length). Treat the `"<3 characters"` warning as an error: use `yyyy-MM`, not
  `MM`, as a folder segment.
- **Interpolation and formatting rules:**
  - Date formats (`yyyy`, `MM`, `dd`, `MMM`, `MMMM`, etc.) are allowed only on `date` fields;
    `MMM`/`MMMM` are rendered in Portuguese and dates are formatted in UTC.
  - `%d`/`%f` formats are allowed only on `number` fields; `array` and `object` properties cannot be
    interpolated.
  - `{aspect:prop.field}` dot-navigation works only on a single `uuid` property and only one level
    deep.
  - `{{` and `}}` produce literal braces.
  - System folders (`--name--`) cannot be targeted.
- **Parent references (`@`):** `@` fields (such as `{@title}`) are allowed only in the title
  segment and read the destination folder.
- **Path sanitization:** `/`, `\`, `:`, `*`, `?`, `"`, `<`, `>`, `|` and control characters inside
  interpolated field values are replaced with `-`.
- **Forbidden self-mutating fields:** `title`, `fid`, `parent`, and `modifiedTime` without `@` are
  rejected in templates (they break idempotency).

## Inbox folders (`extractProperties`)

- Accepts an ordered list of up to **10** aspect UUIDs (most specific first); unknown aspect UUIDs
  fail with 400 on folder create/update, so the folder can only be created **after** uploading the
  aspects.
- Runs only on direct child files of the folder, on their first indexing (requires embeddings
  enabled), and never on anonymous uploads.
- Consumes one AI model call per newly indexed document.
- `readonly` and already-filled properties are skipped (never overwritten).
- There is no MCP tool to create folders — suggest the folder JSON for the user to create via the
  HTTP API or UI.

## Skill Session Bounds

- **Sample documents:** read at most 20 documents per planning session.
- **Class count:** aim for around 5 classes, and stay at or below 10 classes.
