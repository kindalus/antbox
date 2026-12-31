# Antbox Ontology Modeling Rules

Apply every rule below while negotiating and drafting aspects so the model never proposes
structures Antbox rejects.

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
- **Folder vs title:** a trailing `/` sets only the destination folder (keeping the node's current
  title). Without a trailing `/`, the last segment sets the node's title (preserving a coherent
  file extension).
- **One location-bearing aspect per node:** a node cannot carry two aspects from different branches
  that both define effective `locations`.
- **Segment length:** literal path/title segments must be at least 3 characters (matching Antbox's
  minimum node title length).
- **Parent references (`@`):** `@` fields (such as `{@title}`) are allowed only in the title
  segment and read the destination folder.
- **Path sanitization:** `/` characters inside interpolated field values are automatically replaced
  with `-`.
- **Forbidden self-mutating fields:** `title`, `fid`, `parent`, and `modifiedTime` without `@` are
  rejected in templates (they break idempotency).

## Skill Session Bounds

- **Sample documents:** read at most 20 documents per planning session.
- **Class count:** aim for around 5 classes, and stay at or below 10 classes.
