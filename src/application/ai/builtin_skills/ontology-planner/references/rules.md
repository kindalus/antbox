# Antbox Ontology Modeling Rules

Apply every rule below while negotiating and drafting aspects/classes. Antbox rejects definitions
that violate these rules.

## Hierarchy and Classification

- **One aspect per branch:** a node may carry at most one aspect from any inheritance branch. Keep
  only the most specific aspect (for example, `invoice`, never both `document` and `invoice`).
- **Inheritance (`extends`):** multiple inheritance is allowed. Direct or indirect cycles are
  rejected. Deleting an aspect that another aspect extends is blocked.
- **Refinements (`refinements`):** use the inherited property's qualified key
  (`<definingAspect>:<propertyName>`). Refinements only tighten constraints:
  - Add `required: true` or `readonly: true` only (`false` is rejected).
  - Set `validationList` to a non-empty subset of the inherited list, or add a list when none
    existed.
  - Intersect `validationRegex` and `validationFilters` with inherited rules (all must match).
  - Increase `minItems` only; decrease `maxItems` only; keep `minItems <= maxItems`.
  - Do not refine `type`, `arrayType`, `defaultValue`, `target`, or `onDelete`.
  - Apply refinement `validationRegex` only to `string` or `array<string>`, `validationFilters` only
    to `uuid`, and `minItems`/`maxItems` only to arrays.

## Properties and Relations

- **Qualified property keys:** nodes store properties as `<definingAspectUuid>:<propertyName>`.
  Inherited properties always keep the UUID of the defining aspect. Use that qualified key in node
  properties, `refinements`, `filters`, and `locations`.
- **Relation constraints:** allow `target` and `onDelete` only on `type: "uuid"` or `type: "array"`
  with `arrayType: "uuid"`.
- **Array bounds:** allow `minItems` (integer >= 1) and `maxItems` (integer >= 2, `>= minItems`)
  only on `type: "array"`.
- **Referential integrity (`onDelete`):** defaults to `"restrict"`, which blocks deleting a
  referenced node. Use `"unset"` to clear references on delete only when the relation is optional
  and has no `minItems`; otherwise deletion stays blocked with HTTP 400.
- **Empty values:** in non-`string` properties, `""` means empty (like `null`). In `array`
  properties, `[]` also means empty. Do not set `defaultValue` on `array` or `object` properties.
- **Cross-field filters (`${field}`):** write the value as `"${field}"` only (no surrounding text,
  not inside a list). It keeps its type and fails when the field is empty. Search `find` and smart
  folders reject `${field}`.

## Constructs Not Supported in Antbox Aspects

Do not encode these constructs in aspect definitions:

- Class disjointness (`owl:disjointWith`)
- Inverse object properties (`owl:inverseOf`)
- Property hierarchies (`rdfs:subPropertyOf`)
- Defined or equivalent classes (`owl:equivalentClass`)
- Conditional required fields (for example, requiring `cost-type` only when `kind == expense`)
- Cross-field comparisons between non-`uuid` properties (for example, `expiry-date > document-date`)

When a user needs conditional or cross-field business rules, explain that they belong in an Antbox
feature or external validation.

## Auto-filing Locations (`locations`)

- **Applicable node types:** `locations` apply to **all node types** — files, folders
  (`FolderNode`), and metanodes. When moving folders, Antbox automatically blocks cycles.
- **Folder UUID anchors (`$uuid=`):** a template may start with `/` (absolute from root) or with
  `$uuid=<folderUuid>/...` (literal folder UUID matching `/^[\w-]{4,}$/`) or
  `$uuid={aspect:prop}/...` (single `uuid` property on the aspect or an ancestor; arrays are
  rejected). Use `$uuid=` only as the first segment followed by `/` (no formats, `.field`, `@`, or
  system `--name--` UUIDs).
  - Antbox never creates the anchor folder, even under `"create-if-missing"`. Relative subfolders
    after the anchor follow `locationPolicy`.
  - Literal anchors read as system and fall through to the next location when missing.
  - On create, copy, anchor property change, or when the node is not yet inside the anchor, a
    dynamic anchor requires caller `Read` and `Write` and fails immediately (400/403) without
    falling through. When the anchor property is empty, evaluation falls through. When an update
    keeps the same anchor value and the node is already inside the anchor, Antbox reads the anchor
    as system and does not require `Write` on it. Admin `refile` runs as system.
  - After adding or changing an anchored location on an aspect that already has nodes, run
    `POST /v2/aspects/{uuid}/-/refile` (first with `dryRun: true`) so existing nodes move inside
    their anchors.
  - Prefer `$uuid={aspect:prop}/` when an aspect/class has a required `uuid` relation to a
    container folder (such as a process, project, or client folder), and end with a literal
    fallback (for example, `["$uuid={import-document:process}/", "/Importações/Por classificar/"]`).
  - Moving or renaming the anchor folder does not require a refile. Updating the anchor property
    moves the node to the new folder.
- **Evaluation order:** Antbox tries templates in order. The first template whose referenced fields
  are non-empty and whose destination folder exists (or can be created under `"create-if-missing"`)
  and accepts the node wins.
- **Template ordering:** list templates from **most specific (with optional fields) to most
  general**, and end with a literal folder-only fallback.

  **Example progressive templates for a folder aspect (`import-case`):**

  1. `/Importações/{import-case:start-date, yyyy}/{import-case:start-date, yyyy-MM-dd} - {import-case:supplier} - {import-case:invoice-number} - {import-case:transport-number}`
  2. `/Importações/{import-case:start-date, yyyy}/{import-case:start-date, yyyy-MM-dd} - {import-case:supplier} - {import-case:invoice-number}`
  3. `/Importações/{import-case:start-date, yyyy}/{import-case:start-date, yyyy-MM-dd} - {import-case:supplier}`
  4. `/Importações/Em Revisão/`

- **No match rejects save:** if no template applies (missing field, missing folder under
  `"existing"`, locked or unwritable folder, rejected folder filters, or segment < 3 characters),
  create and update fail with HTTP 400. Always end with a literal folder-only fallback.
- **Folder vs. title:** a trailing `/` sets only the destination folder and keeps the node title.
  Without a trailing `/`, the last segment sets the node title and preserves a valid file extension.
- **Inheritance and conflicts:** a child inherits `locations` from its nearest ancestor that defines
  them. When two parents define different effective `locations`, the child must define its own. A
  node cannot carry two aspects from different branches that both define effective `locations`.
- **Segment length:** every literal path or title segment must contain at least 3 characters. Treat
  the `"<3 characters"` warning as an error (for example, use `yyyy-MM`, not `MM`).
- **Interpolation and formatting:**
  - Use date patterns (`yyyy`, `MM`, `dd`, `MMM`, `MMMM`) only on `date` fields (`MMM`/`MMMM` render
    in Portuguese; dates format in UTC).
  - Use `%d` or `%f` formats only on `number` fields. Do not interpolate `array` or `object` fields.
  - Use `{aspect:prop.field}` dot-navigation only on a single `uuid` property, one level deep.
  - Use `{{` and `}}` for literal braces. Do not target system folders (`--name--`).
- **Parent references (`@`):** use `@` fields (such as `{@title}`) in the title segment only; they
  read the destination folder.
- **Path sanitization:** Antbox replaces `/`, `\`, `:`, `*`, `?`, `"`, `<`, `>`, `|`, and control
  characters inside interpolated values with `-`.
- **Forbidden self-mutating fields:** do not use `title`, `fid`, `parent`, or `modifiedTime` without
  `@` in templates; Antbox rejects them because they break idempotency.

## Inbox Folders (`extractProperties`)

- `extractProperties` accepts an ordered list of at most **10** aspect UUIDs, most specific first.
- Unknown aspect UUIDs fail with HTTP 400 on folder create or update. Create the inbox folder only
  after uploading the aspects.
- Extraction runs only on direct child files on first indexing, requires enabled embeddings, skips
  anonymous uploads, and consumes one AI call per newly indexed file.
- Extraction skips `readonly` properties and already-filled properties.
- No MCP tool creates folders. Suggest the folder JSON for the user to create via HTTP API or UI.

## Skill Session Bounds

- **Sample documents:** default limit is 20 documents per session. Exceed 20 only when the user
  explicitly approves.
- **Aspect/class count:** target ~5 aspects/classes, and keep the default ceiling at 10.
