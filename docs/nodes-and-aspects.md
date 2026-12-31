---
name: nodes-and-aspects
description: Reference for node types and fields, aspect JSON schema, property validation, inheritance, auto-filing locations, AI property extraction, and OWL/SHACL export
---

# Nodes and Aspects

## Nodes

A node is the primary content object in Antbox. Nodes live in the NodeRepository and can represent
files, folders, smart folders, meta nodes, or articles.

### Node Types and Mimetypes

- **File nodes**: any mimetype not starting with `application/vnd.antbox`
- **Folder**: `application/vnd.antbox.folder`
- **Smart folder**: `application/vnd.antbox.smartfolder`
- **Meta node**: `application/vnd.antbox.metanode`
- **Article**: `application/vnd.antbox.article`

### Common Metadata Fields

All node types share these fields:

- `uuid`, `fid`, `title`, `description`
- `mimetype`, `parent`, `owner`
- `createdTime`, `modifiedTime`
- `tags`
- `locked`, `lockedBy`, `unlockAuthorizedGroups`
- `workflowInstanceUuid`, `workflowState`
- `propertiesExtraction` (output-only system summary of the last property extraction attempt)

Files, folders, meta nodes, and articles also have `aspects`, `properties`, and `related`. Smart
folders do not: they cannot carry aspects.

`locked`, `lockedBy`, and `unlockAuthorizedGroups` are output-only metadata. Use the lock and unlock
operations to change lock state; creation and metadata updates ignore those fields. Copies start
unlocked.

Descriptions and friendly identifiers must be strings; tags, aspects, and related identifiers must
be arrays of strings, and properties must be an object. Malformed shapes are rejected before
metadata or file content changes. An empty `fid` regenerates it from the title. Null optional
collections use their defaults during creation and leave existing values unchanged during updates;
use empty arrays to clear them. Null descriptions leave existing descriptions unchanged during
updates, while an empty string clears the description.

### File Node Fields

- `size` (bytes, measured from uploaded content; read-only in metadata requests)

Metadata-only file creation starts with a size of zero. File replacement checks permissions, locks,
workflow restrictions, and validation before writing content. Copying or duplicating a file requires
Read and Export on the source parent and Write on the destination parent. File uploads reject
reserved `application/vnd.antbox` MIME types; create those node types through metadata operations
instead.

Raw file exports keep their content and MIME type. Browser responses use `nosniff`, `no-store`, and
a [CSP sandbox](https://www.w3.org/TR/CSP3/#directive-sandbox) that disables scripts, forms, and
external resources in uploaded documents. These URLs are for reading files, not hosting web apps.

### Folder Fields

- `group`
- `permissions` (group/authenticated/anonymous/advanced)
- `onCreate`, `onUpdate`, `onDelete` (feature action strings)
- `onEmbeddingsCreated`, `onEmbeddingsUpdated` (feature action strings, after a child's embeddings
  are stored; resolved against its current parent)
- `extractProperties` (ordered list of up to 10 candidate aspect UUIDs for automatic property
  extraction on first embedding; `[]` or omitted disables it)

Embedding hooks also accept built-in actions such as
`call_agent agentUuid=classifier runSync=true prompt='Classify'`. Configure classification on
ingestion folders, not review folders, to avoid reclassifying saved results. Runnable recursion is
limited per feature within its asynchronous causal chain (including queued events), not across
independent concurrent executions. Each tenant's engine keeps its own context.

- `filters` (NodeFilters)

Changing a folder's `permissions` requires existing Write permission on both that folder and its
parent. Owner, admin, and root access follow the usual authorization rules. Clients that previously
changed a restricted child folder's permissions using only parent Write must use an authorized
folder writer. Ordinary metadata updates retain the parent Write requirement.

Locking a folder also locks its unlocked descendants, preserving independently locked and
workflow-bound nodes. Unlock the destination folder before creating, uploading, copying, or moving
children into it, including when you own the lock. This prevents new, unlocked children from
bypassing the folder lock. Authorized metadata edits that keep the same parent remain allowed.
Workflow-bound nodes require cancellation or completion before direct lock or unlock operations,
including for administrators.

### Smart Folder Fields

- `filters` (required). Validated strictly on create and update (unknown or ambiguous filter fields
  are rejected with `400`). Already-stored smart folders whose referenced aspect or property was
  later removed or renamed still open cleanly: those conditions match nothing and a warning is
  logged.

### Article Fields

- `articleProperties` (localized properties)
- `articleAuthor`
- `articleBodyContentType` (`markdown`, `html`, or `text`; defaults to `text`)
- `aspects` and namespaced `properties`, with the same rules as other aspectable nodes

Generic article creation requires a non-empty `articleProperties` map, `articleAuthor`, and a node
`title`. Unlike `POST /v2/articles`, `POST /v2/nodes` does not generate `articleFid` values or
derive `title` from `articleTitle`.

### Reading Stored Markdown Content

`GET /v2/nodes/{uuid}/-/content-md` returns the text stored for semantic search as
`text/markdown; charset=utf-8`, with `X-Content-Type-Options: nosniff` and
`Cache-Control: no-store`. The body excludes the YAML frontmatter. UUIDs and FID-form identifiers
are accepted.

`HEAD` on the same path returns the same status and headers without a body, so it can check whether
a node has content. Neither method reads the file from storage.

The stored text is extracted from the file, so both methods follow the export rules: they require
**Read** and **Export** permissions on the parent folder. Without **Export**, the response is `403`
whether or not content exists, so it does not reveal which files have content.

The response is `404` when the node does not exist, is not a file, has no stored content, or only
has frontmatter stored. Folders, smart folders, articles, and meta nodes are not files, so they
return `404` regardless of **Export**.

### Downloading Multiple Files

`POST /v2/nodes/-/export-all` accepts JSON `{"uuids":["file-1","file-2"]}` and returns an
`application/zip` attachment named `antbox-export.zip` with `Cache-Control: no-store`. The
corresponding service/proxy method is `exportAll(uuids)` (with an authentication context for
`NodeService`). UUIDs and FID-form identifiers are accepted. Duplicate files are exported once, with
first-occurrence order preserved.

```bash
curl --fail-with-body "$BASE_URL/v2/nodes/-/export-all" \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Tenant: $TENANT" \
  -H "Content-Type: application/json" \
  -d '{"uuids":["file-1","file-2"]}' \
  -o antbox-export.zip
```

- Limits: **100 distinct identifiers** and **100 MiB** of total file content. Metadata is checked
  before reading; actual exported sizes are also checked, including native Google Drive exports.
- Only file nodes are accepted; folders, smart folders, articles, and meta nodes are rejected.
- Each file requires **Read** and **Export** permissions on its parent. All files are checked before
  storage reads, and permissions are rechecked when reading. Anonymous access works only if both
  permissions are explicitly allowed.
- The ZIP is flat. Filenames come from node titles, with path separators, control characters,
  traversal prefixes, and unsafe platform characters sanitized. Collisions are case-insensitive and
  resolved with suffixes such as `report (2).pdf`.
- Downloads are all-or-nothing: invalid input/non-file/size limits return `400`; missing nodes
  return `404`; permission failures return `401` (anonymous) or `403`; unexpected storage/ZIP
  failures return `500`. No partial ZIP is returned.
- The ZIP is built in memory using uncompressed entries. The memory peak is higher than the content
  limit because buffers and the response coexist. Nothing is written to disk or persisted as a node,
  and originals are never deleted. Memory can be reclaimed after the response is sent or cancelled;
  the server cannot confirm that a browser saved the download.

## Aspects

Aspects are **configuration records**, not nodes. They define reusable metadata schemas that can be
applied to nodes. They have no node mimetype and are not returned by node searches.

### Aspect Endpoints

| Method and path                   | Access | Description                                       |
| --------------------------------- | ------ | ------------------------------------------------- |
| `GET /v2/aspects`                 | all    | List built-in and custom aspects, sorted by title |
| `GET /v2/aspects/{uuid}`          | all    | Get one aspect                                    |
| `POST /v2/aspects/-/upload`       | admin  | Create or replace one aspect (JSON object) or a batch (JSON array) |
| `DELETE /v2/aspects/{uuid}`       | admin  | Delete an aspect                                  |
| `GET /v2/aspects/{uuid}/-/export` | all    | Download the aspect as `<uuid>.json`              |
| `GET /v2/aspects/-/export`        | all    | Export stored aspects as OWL or SHACL (Turtle)    |
| `POST /v2/aspects/-/export`       | all    | Validate and export draft aspects as OWL or SHACL |
| `POST /v2/aspects/{uuid}/-/refile`| admin  | Re-file (or dry-run) all nodes with this aspect   |

There is no update endpoint. Upload the full aspect again with the same `uuid` to change it: the
upload replaces the stored aspect (no merge) and resets both `createdTime` and `modifiedTime`.

The upload is `multipart/form-data` with the JSON file in the `file` field:

```bash
curl --fail-with-body "$BASE_URL/v2/aspects/-/upload" \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Tenant: $TENANT" \
  -F "file=@./book.json;type=application/json"
```

The `uuid` comes from the JSON `uuid` field. When it is missing, Antbox uses the uploaded file name
without its last extension, with spaces replaced by `-` (`book.json` becomes `book`). The result
must match `^([a-z][a-z0-9-]{3,}|--[a-z][a-z0-9-]+--)$`: kebab-case with at least 4 characters.
The `--name--` form is the convention for built-in aspects; upload does not block it, but do not use
it for your own aspects.

### AspectData

```ts
interface AspectData {
	uuid: string; // from the JSON "uuid" or the uploaded file name, see above
	title: string; // at least 3 characters
	description?: string; // optional; omitting it produces an upload warning
	labels?: Record<string, string>; // BCP 47 language tag keys; trimmed, non-empty values
	aliases?: string[]; // trimmed, non-empty; no duplicates ignoring case and spaces
	scopeNote?: string; // trimmed, non-empty; clarifies what the aspect includes/excludes
	extends?: string[]; // existing parent aspect UUIDs (multiple inheritance allowed; no cycles)
	refinements?: Record<string, AspectPropertyRefinement>; // tightening-only rules on inherited keys
	locations?: string[]; // ordered auto-filing path templates (non-empty when present)
	locationPolicy?: "existing" | "create-if-missing"; // defaults to "existing"; requires locations
	filters: NodeFilters; // required; [] when omitted on upload
	properties: AspectProperty[]; // [] when omitted on upload
	createdTime: string;
	modifiedTime: string;
}
```

`filters` and `validationFilters` accept only filter arrays (1D for AND, 2D for OR), not filter
strings. They are checked against one node at a time, so `fulltext` filters are rejected in both.
`@field` conditions are checked against that node's parent folder, for example
`["@aspects", "contains", "reseller"]` limits an aspect to nodes in folders with the `reseller`
aspect (see `antbox://docs/node-querying`, section *Parent-folder filters*). `${field}`
values read the node itself in `filters` and the node holding the property in `validationFilters`
(see `antbox://docs/node-querying`, section *Values from the node being evaluated*).

### AspectProperty

```ts
interface AspectProperty {
	name: string; // kebab-case, /^[a-z][a-z0-9-]{2,}$/
	title: string;
	description?: string; // trimmed, non-empty; defines the property and its scope
	labels?: Record<string, string>; // BCP 47 language tag keys; trimmed, non-empty values
	aliases?: string[]; // trimmed, non-empty; no duplicates ignoring case and spaces
	type: "uuid" | "string" | "number" | "boolean" | "object" | "array" | "date";
	arrayType?: "string" | "number" | "uuid";
	contentType?: string;
	readonly?: boolean;
	searchable?: boolean;
	validationRegex?: string;
	validationList?: Array<string | number>;
	validationFilters?: NodeFilters;
	target?: string | string[]; // uuid and array<uuid> only; referenced node must have one of these aspects
	minItems?: number; // array only; integer >= 1
	maxItems?: number; // array only; integer >= 2 and >= minItems
	onDelete?: "restrict" | "unset"; // uuid and array<uuid> only; defaults to "restrict"
	required?: boolean;
	defaultValue?: string | number | boolean;
}
```

Array properties require arrays. When `arrayType` is present, every element must have that type;
UUID values use Antbox identifiers and must reference existing nodes. Invalid UUID shapes are
rejected before reference lookups. Optional properties may be absent, `null`, or an empty string.
In a property of any type other than `string` (`number`, `boolean`, `date`, `uuid`, `array`,
`object`), an empty string means "no value", exactly like `null`: on create and update it is
removed, or replaced by `defaultValue` when there is one, and a `required` property then fails.
For any `array` property, an empty array `[]` also means "no value": it fails `required`, is
omitted rather than stored when optional, and counts as unset for `readonly`. A node that already
stores `""` (in a non-`string` property) or `[]` (in an `array` property) is cleaned the same way
on its next update. In a `string` property, `""` is kept as a value. Date properties accept ISO dates (`2026-10-22`) and ISO timestamps, including UTC, explicit offsets,
or local time (`2026-10-22T12:30`). Invalid calendar dates and ambiguous numeric strings are
rejected. Object properties require JSON objects rather than arrays or scalar values. `string`,
`number`, and `boolean` values must already have that JSON type; they are not coerced.

Validation fields:

- `required`: the value cannot be absent, `null`, an empty string, or (for `array`) `[]`.
- `minItems` / `maxItems`: checked only for `array` properties (`minItems >= 1`, `maxItems >= 2`,
  `maxItems >= minItems`, integers). When an array is non-empty, its length must fall within the
  bounds. An optional array with `minItems` may still be absent or `[]`, but once present must have
  at least `minItems` elements.
- `target`: checked only for `uuid` and `array` with `arrayType: "uuid"`. Accepts a single aspect
  UUID or a non-empty list of unique aspect UUIDs. Every referenced node must carry at least one of
  those aspects or any of their descendants. Targeting an aspect that does not exist yet is allowed
  on upload with a warning.
- `onDelete`: allowed only for `uuid` and `array` with `arrayType: "uuid"`. Defaults to
  `"restrict"`. Before deleting a node (or a folder and all its descendants), Antbox checks all
  external references: `"restrict"` rejects the delete with `400`; `"unset"` clears the reference
  (removing the property or only the deleted UUID from an array) as system after deletion and emits
  a `NodeUpdatedEvent` as root, bypassing permissions, locks, workflows, and aspect rules. If
  clearing an `"unset"` reference would violate `required` or `minItems`, the delete is rejected
  with `400`. References internal to a deleted folder are ignored.
- `validationList`: checked only for `string`, `number`, and `array` with `arrayType: "string"`;
  ignored for other types, including `array` of numbers. Matching is strict: `100` does not match
  `"100"`. Each element of an array must be in the list.
- `validationRegex`: checked only for `string` and `array` with `arrayType: "string"` (each
  element). It must be a valid JavaScript regular expression: upload rejects one that does not
  compile. An aspect stored with an invalid pattern before this check makes every create or update
  that gives the property a value fail with a validation error until the aspect is fixed.
- `validationFilters`: checked only for `uuid` and `array` with `arrayType: "uuid"`. Every
  referenced node must satisfy the filters. `@` (parent folder) conditions are checked against the
  parent folder of each referenced node. A `${field}` value reads the node that holds the property,
  so `[["process:date", "<=", "${invoice:date}"]]` accepts only processes dated on or before the
  node's `invoice:date`; when that field has no value, the condition fails.
- `readonly`: write-once. The value can be set on create, and on any update while the node has no
  stored value for it (absent, `null`, `""` in a non-`string` property, or `[]` in an `array`
  property). Once a value is stored, later updates keep it: the supplied value, including `null`, is
  replaced by the stored one. The update still succeeds, so that write is silently discarded.
- `defaultValue`: applied when the value is absent, `null`, or `""` in a non-`string` property.
  Upload rejects a default that breaks the property's own rules: its `type` (and `arrayType`, so
  `array` and `object` properties cannot have a default), `validationList` and `validationRegex`.
  An empty string is not a valid default for non-`string` types. A `uuid` default is checked for
  shape only, not for an existing node.

Upload also rejects an aspect with two properties of the same `name`, `validationList` values that
fail `validationRegex`, `minItems > maxItems`, contradictory `filters` (when every OR group in the
aspect's `filters` has incompatible literal conditions on the same field), invalid BCP 47 keys in
`labels` (`/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/`), empty values in `labels`, `aliases`, `scopeNote`,
or property `description`, and duplicate `aliases` (ignoring case and spaces, e.g. `"FT"` and
`" ft "`). Values in `labels`, `aliases`, `scopeNote`, and property `description` are trimmed when
stored. Upload stores only the fields listed in `AspectData` and `AspectProperty` above: other keys
are dropped.

Non-blocking issues (such as uploading an aspect without a `description`, which the RAG agent relies
on, or a `target` pointing to an unknown aspect) are logged and returned in an optional `warnings`
array on the upload response. `warnings` is never stored on the aspect record.

Existing records are not repaired automatically. Stored metadata with malformed collection shapes,
invalid aspect UUIDs or objects, or non-ISO dates may need correction before the next edit passes
validation. Back up affected records before repairing them.

`searchable` is an optional boolean. When enabled, the property's value is part of the node's
full-text search metadata when that node is created or updated. Changing an aspect does not reindex
existing nodes. Searchable object and array values are indexed as JSON text. See
`antbox://docs/node-querying` (section *Full-text search*).

### Example Aspect

Save as `book.json` and upload it with `POST /v2/aspects/-/upload`:

```json
{
	"uuid": "book",
	"title": "Book",
	"description": "Metadata for books",
	"filters": [],
	"properties": [
		{ "name": "author", "title": "Author", "type": "string", "required": true },
		{ "name": "isbn", "title": "ISBN", "type": "string", "validationRegex": "^[0-9-]+$" }
	]
}
```

### Applying Aspects to a Node

Set `aspects` and `properties` using the key format `aspectUuid:propertyName`. The node must satisfy
`AspectData.filters`; creation or update returns a validation error otherwise. Empty filters accept
all nodes.

```json
{
	"aspects": ["book"],
	"properties": {
		"book:author": "Jane Doe",
		"book:isbn": "978-1-2345-6789-0"
	}
}
```

On every create and update, `properties` is reduced to the keys declared by the node's current
aspects; other keys are dropped. A node without aspects always has `properties: {}`.

On update, the supplied `properties` are merged into the stored ones, so omitted keys keep their
values. Setting a key to `null` (or to `""` in a non-`string` property) removes it, or resets it to
the property's `defaultValue` when there is one; a `readonly` property that has a stored value keeps
it. Removing an aspect from `aspects` drops its properties.

### Aspect Inheritance (`extends` and `refinements`)

An aspect can extend one or more existing aspects (`extends: ["document"]`). Multiple inheritance
and diamond hierarchies are supported; direct or indirect cycles are rejected on upload.

- **Inherited property keys keep their defining aspect's prefix.** If `invoice` extends `document`
  (which defines `date`), nodes with `invoice` store `document:date`, not `invoice:date`. Sending
  `invoice:date` on write is treated as an undeclared property and dropped.
- **Ancestor `filters` apply to children.** Every ancestor's `filters` must be satisfied by a node
  carrying the child aspect. Upload rejects ancestor + child `filters` that contradict across all
  OR groups.
- **One aspect per branch.** Ancestors are not materialized into `node.aspects`, and a node cannot
  declare both an aspect and one of its ancestors (e.g. `["invoice", "document"]` fails validation;
  keep only `"invoice"`). Sibling aspects from different branches are allowed.
- **`refinements`** tighten inherited properties keyed by their defining key (`"document:status"`).
  Allowed fields: `required: true`, `readonly: true`, `validationList` (subset of parent's list),
  `validationRegex` (accumulated — all patterns must match), `validationFilters` (accumulated),
  `minItems` (`>=` parent), and `maxItems` (`<=` parent). `type`, `arrayType`, `defaultValue`,
  `target`, and `onDelete` cannot be refined. Incompatible refinements from multiple parents (empty
  `validationList` intersection or `minItems > maxItems`) are rejected on upload; an inherited
  `defaultValue` that fails a refinement emits a warning.
- **Changing `extends` on an aspect in use** checks existing nodes carrying the aspect or its
  descendants: upload fails if any node would carry an aspect and an ancestor, or would regress from
  valid under the current hierarchy to invalid under the candidate hierarchy (reporting up to 10
  node UUIDs).
- **Updating an aspect with descendants** re-checks descendant `refinements` and emits upload
  warnings if any descendant refinement now points to a removed, renamed, or incompatible property.
- **Deleting an extended aspect** is rejected with `400` while any aspect lists it in `extends`.
- **Hierarchy cache.** Each tenant's aspect hierarchy snapshot is cached per process and invalidated
  on aspect create/replace and delete. In multi-replica deployments, updating or deleting an aspect
  on one replica does not invalidate the in-memory hierarchy cache on other replicas.
- Defining an own property with the same `name` as an inherited property is allowed with a warning.

### Aspect Locations (Auto-Filing)

An aspect can declare `locations` (a non-empty list of path templates tried in strict order) and
optional `locationPolicy` (`"existing"`, default, or `"create-if-missing"`):

```json
{
	"uuid": "invoice",
	"title": "Factura",
	"locationPolicy": "create-if-missing",
	"locations": [
		"/Facturas/{document:date, yyyy}/{document:date, yyyy-MM}/{document:date, yyyy-MM-dd} - {invoice:customer.title, %.10s}",
		"/Invalidos/"
	]
}
```

- **Folder vs title:** a template ending in `/` sets only the folder (the node keeps its title);
  otherwise the last segment sets the node's title (preserving a validated file extension matching
  `/^\.[A-Za-z0-9]{1,8}$/` and coherent with the file's MIME type when not already present, and
  resolving collisions with ` (2)`, ` (3)`, … before that extension).
- **Minimum segment length (3 characters):** every folder and node title in Antbox requires at
  least 3 characters. Upload rejects literal-only segments shorter than 3 characters and warns on
  dynamic segments whose format can evaluate to fewer than 3 characters (such as `{date, MM}`).
- **Placeholders:** `{nodeField}` (excluding `title`, `fid`, `parent`, and `modifiedTime`, which
  change during filing and are rejected on upload to preserve idempotency), `{aspect:prop}`
  (resolves inherited keys), `{aspect:prop.field}` (reads a field or `otherAspect:prop` from a
  single `uuid` reference, one level only — enforced with the caller's `Read` permission on
  user-initiated create/update so unreadable targets count as missing, and read as system only
  during admin `refile`), and `{@field}` / `{@aspect:prop}` (reads the destination folder, allowed
  only in the title segment). Use `{{` and `}}` for literal braces. Upload warns when the first
  path segment is not a literal folder name.
- **Formats:** LDML date patterns in UTC (`yyyy`, `yy`, `MM`, `M`, `MMM`, `MMMM` in Portuguese,
  `dd`, `d`, `HH`, `H`, `mm`, `ss`, `'literal'`) for date fields only; printf subset (`%s`, `%Ns`,
  `%-Ns`, `%.Ns`, `%d`, `%0Nd`, `%.Nf`, `%%`) with `%d`/`%f` for number fields only. Values have
  `/ \ : * ? " < > |` and control characters replaced by `-`, are trimmed, and NFC-normalized.
- **Folder UUID anchors (`$uuid=`):** instead of starting at `/` (root), a template can start with
  `$uuid=<folderUuid>/...` (literal folder UUID matching the node UUID format `/^[\w-]{4,}$/`,
  excluding system `--...--` UUIDs) or `$uuid={aspect:prop}/...` (single `uuid` property of the
  aspect, including inherited ones — arrays are rejected). `$uuid=` is allowed only as the first
  segment and must be followed by `/` (never used as a title segment or with formats, `.field`,
  `@`, or system UUIDs such as `--root--`). Examples:

  ```json
  { "uuid": "import-document", "locations": ["$uuid={import-document:process}/", "/Importações/Por classificar/"], "locationPolicy": "existing" }
  { "uuid": "import-batch", "locations": ["$uuid={import-batch:process}/Lotes/", "/Importações/Por classificar/"], "locationPolicy": "create-if-missing" }
  ```

  - **Anchor is never created:** even under `create-if-missing`, only relative subfolders after the
    anchor are created.
  - **Literal anchors (`$uuid=<uuid>/`):** defined by an admin on the aspect and read as system
    (like absolute `/` paths; only anonymous callers require `Write` on the destination). If the
    literal anchor does not exist or is not a normal `FolderNode`, the template is skipped and
    evaluation continues to the next location.
  - **Dynamic anchors (`$uuid={aspect:prop}/`):**
    - When the anchor property is empty, the template is skipped and evaluation continues to the
      next location (always add a literal fallback at the end of `locations`).
    - **Already-authorized update:** on an update where the same effective anchored location
      already applied to the node, the anchor property value did not change, **and** the node
      already resides at the folder resolved by that location under the anchor, the anchor is read
      as system and `Write` on the anchor is not required (so editing descriptions or changing
      relative segments/titles inside the same anchor continues to work).
    - **Real anchor change:** on create, copy/duplicate, when the anchor property value changes,
      when an anchored location did not previously apply to the node, or when the node does not yet
      reside at the location's folder under the anchor (such as adding the aspect to an existing
      node or editing an existing node before a refile), the caller must have both `Read` and
      `Write` on the anchor folder. If the anchor is missing or unreadable (identical
      `anchor '<uuid>' not found` error), not a normal `FolderNode`, or not writable (`403
      Forbidden`), the request fails immediately without falling through to later locations.
    - **Readability pre-check across all anchored templates:** on create and real-change updates,
      an unreadable value in any dynamic anchor property rejects the request with
      `anchor '<uuid>' not found`, even if an earlier location in `locations` would have applied
      (this prevents existence-oracle probing across anchor properties).
    - Admin `refile` always reads as system without checking `Write`.
  - **Re-filing existing nodes after publishing an anchored location:** existing nodes that live
    outside the anchor count as a real anchor change until moved, so users without `Write` on the
    anchor receive `403` when editing them. Always run `POST /v2/aspects/{uuid}/-/refile` (first
    with `{ "dryRun": true }`, then `{ "dryRun": false }`) immediately after adding or changing an
    anchored location on an aspect that already has nodes.
  - **Moving, renaming, and deleting the anchor:** moving or renaming the anchor folder does not
    invalidate anchored templates or require a refile — nodes already live inside that folder and
    later updates keep them there. Updating the anchor property on a node moves it to the new
    folder. With `onDelete: "restrict"` (default), deleting the anchor folder is blocked while
    referenced; with `onDelete: "unset"`, clearing the property causes the anchored template to
    stop matching on later updates so the fallback location applies.
  - **Upload and draft warnings:** upload and `validateDraft` warn when a dynamic anchor property
    is optional (`required` not set), when a literal anchor UUID does not exist or is not a folder
    at upload time, or when adding/changing an anchored location affects existing nodes (reporting
    the readable node count and advising to run `POST /v2/aspects/{uuid}/-/refile`). The "first
    path segment is not a literal folder name" warning does not apply to anchored templates.
- **Inheritance & conflicts:** a child without own `locations` inherits from its nearest ancestor
  (conflicting locations from two parents fail upload). A node carrying two declared aspects that
  both have effective locations fails validation; adding `locations` to an existing aspect checks
  existing nodes (reporting up to 10 conflicts) before saving.
- **Strict order & permissions:** filing runs on create, update, and copy/duplicate. On create,
  `parent` is optional for authenticated principals when the node's aspects have locations (if
  provided, Write permission is checked on it, while lock checks apply to the destination folder).
  Anonymous principals must supply `parent`, and a location only applies for an anonymous principal
  when anonymous has `Write` permission on the destination folder. On update, changing fields used
  by the template moves/renames the node automatically; explicitly requesting a different `parent`
  is rejected with `400`. Folder creation and collision suffixing are serialized per path with an
  in-memory keyed mutex.
- **Re-filing existing nodes:** `POST /v2/aspects/{uuid}/-/refile` (admin only; `dryRun` defaults
  to `true`, pass `{ "dryRun": false }` to execute moves) evaluates all nodes carrying the aspect
  or its descendants and returns `total`, `moved`, `unchanged`, `failed`, and per-node `items`
  (`from`, `to`, `status`, `reason`). Returns `404` when the aspect does not exist.

### Changing or Deleting an Aspect

- Re-uploading an aspect does not re-validate or reindex the nodes that use it, except when
  `extends` changes (see above). Property rule changes apply on each node's next update.
- Deleting an aspect that is extended by another aspect is rejected with `400`. Deleting an
  unextended aspect does not change the nodes that use it; their next update fails with
  `Aspect(s) not found: <uuid>` unless that update also removes the uuid from `aspects`. Creating a
  node with a missing aspect fails the same way.

### Property Extraction (`extract_properties`)

`extract_properties` is a built-in action, run manually, that classifies each node with at most one
candidate aspect from an ordered `targets` list and fills its missing properties from the node's
indexed content using AI. It replaces `auto_tag` and requires AI to be configured for the tenant.

```bash
curl --fail-with-body "$BASE_URL/v2/actions/extract_properties/-/run" \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Tenant: $TENANT" \
  -H "Content-Type: application/json" \
  -d '{"uuids":["n1","n2"],"parameters":{"targets":["receipt","invoice","document"]}}'
```

Request validation runs before any model call:

- `uuids` must contain between 1 and 10 node UUIDs (`400` otherwise);
- `parameters.targets` must contain between 1 and 10 existing aspect UUIDs (`400` on empty, `> 10`,
  or `Unknown aspect(s): ...`; duplicates are removed keeping first occurrence);
- anonymous callers are rejected with `403`.

Nodes are processed with concurrency 2 and the action returns synchronously with a per-node report.
For each node:

1. **Prepare:** reads the node and its indexed content (`getContents`). Nodes without extracted body
   content return `status: "no_content"`. Candidate aspects whose effective `filters` (own +
   ancestors) the node does not satisfy are rejected (`reason: "filters"`); if none remain, returns
   `status: "no_candidates"`.
2. **Single extraction & classification call:** builds the union of effective properties (own +
   inherited, qualified `aspect:property` keys) across all remaining candidates, skipping `readonly`
   properties and properties already filled on the node (existing values are never overwritten). The
   document text is truncated to 60 000 Unicode code points (`truncated: true` + warning). Calls
   `--aspect-field-extractor--` once (enforcing tenant token limits; `limit_exceeded` when reached),
   even with a single candidate or no properties to extract, expecting
   `{ "aspect": "<uuid>" | null, "properties": { ... } }`. If `aspect` is `null`, returns
   `status: "no_match"`, `reason: "model_no_match"`; if `aspect` is outside the remaining candidates
   or the JSON is invalid, returns `status: "failed"`, `reason: "invalid_response"`. Otherwise only
   the chosen aspect and its ancestors in `targets` stay in the list (others exit with
   `reason: "not_chosen"`), and only properties effective on the chosen aspect are considered.
3. **Per-property validation and reference resolution:** applies safe conversions (`"125000"` →
   `125000`, rejecting formatted numbers like `"125 000,50"`; `"true"`/`"false"` → boolean; ISO
   dates; single value → 1-element array), checks `validationList`, `validationRegex`, `minItems`,
   and `maxItems`, and resolves `uuid`/`array<uuid>` references against readable nodes matching the
   property's `target` (exact UUID/FID, exact title, then accent-insensitive normalized title; 0
   matches → `reference_not_found`, > 1 → `reference_ambiguous`, wrong target aspect →
   `reference_invalid`; non-existent UUIDs are never accepted). Invalid values are discarded with
   their reason code.
4. **Candidate validation (dry-run):** tests each remaining candidate `T` (the model's choice and
   its ancestors in `targets`) in preference order on a detached clone with
   `NodeAspectRules.validateWithHierarchy`: an existing ancestor is replaced by `T`, an existing `T`
   or descendant keeps its aspects and only fills missing properties of `T`, and another branch adds
   `T`. Failed candidates exit with `reason: "invalid"` and `detail`.
5. **Most specific & save:** removes any valid candidate that has a valid descendant
   (`reason: "superseded"`, `detail: "<descendant>"`), chooses the first remaining candidate (or
   `status: "no_match"`, `reason: "validation_failed"`), and saves via `NodeService.update`
   (enforcing permissions, locks, workflows, validation, and auto-filing).

Example report:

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
		{
			"uuid": "n3",
			"title": "carta.pdf",
			"status": "no_match",
			"modelChoice": null,
			"reason": "model_no_match"
		}
	]
}
```

Possible per-node statuses and their closed `reason` codes (`applied`, `no_candidates`, and
`no_content` do not carry a `reason` field):

| Field / Status | Closed codes | Notes |
| --- | --- | --- |
| `status` | `applied`, `no_match`, `no_candidates`, `no_content`, `failed` | One per node in `results` |
| `reason` when `no_match` | `model_no_match`, `validation_failed` | `model_no_match` when model returns `aspect: null`; `validation_failed` when no candidate survives validation |
| `reason` when `failed` | `read_failed`, `invalid_response`, `limit_exceeded`, `model_error`, `update_failed` | `read_failed` before the model call (missing/unreadable node, `getContents` or clone error); `update_failed` on write/permission/lock/concurrent-change error; human-readable message in `error` |
| `rejectedTargets[].reason` | `filters`, `not_chosen`, `superseded`, `invalid` | Optional `detail` (e.g. superseding aspect UUID or validation error) |
| `discarded[].reason` | `type`, `validationList`, `validationRegex`, `minItems`, `maxItems`, `refinement`, `reference_not_found`, `reference_ambiguous`, `reference_invalid` | Optional `detail` |

A failure on one node does not abort the remaining nodes in the batch.

#### Last Extraction Summary (`propertiesExtraction`)

Every node records a system-managed `propertiesExtraction` summary of the most recent manual or
automatic extraction attempt:

```json
{
	"status": "no_match",
	"reason": "model_no_match",
	"aspect": null,
	"time": "2026-12-31T01:20:00.000Z"
}
```

Users cannot set `propertiesExtraction` on create or update (it is stripped like other system
fields). When `status` is `applied`, it is stored in the same update as the extracted `aspects` and
`properties`. For all other statuses, it is written directly to the repository as system without
changing `modifiedTime` and without publishing a `NodeUpdatedEvent` (so the node is not reindexed,
re-filed, or marked modified).

#### Automatic Folder Extraction (`extractProperties`)

A folder can declare `extractProperties`: an ordered list of up to 10 candidate aspect UUIDs
(duplicates are removed preserving order; unknown aspects are rejected with `400` on folder create
or update; `[]` or omitted disables it).

```json
{
	"uuid": "entrada",
	"title": "Entrada",
	"mimetype": "application/vnd.antbox.folder",
	"parent": "--root--",
	"extractProperties": ["invoice", "receipt", "document"]
}
```

- **When it runs:** when `EmbeddingCreatedEvent` is published (a node's first indexing) and the
  node's **direct parent folder** has a non-empty `extractProperties` list. Requires embeddings to
  be enabled for the tenant.
- **When it does not run:** on `EmbeddingUpdatedEvent` (preventing reindex loops), during
  reindexing (which publishes no events), for folders or smart folders, for nodes in subfolders,
  for anonymous uploads, or for unknown/inactive users (skipped with an info log; privileges are
  never elevated to the folder owner). It also does not re-run automatically if the first indexing
  fails or produces no extracted text (for example, an OCR failure yielding `no_content`); in those
  cases, run the manual `extract_properties` action.
- **Deleted aspects & errors:** deleting an aspect referenced by a folder is allowed; unknown
  targets are skipped with a warning during automatic extraction. Model or runtime failures are
  logged without affecting the upload.
- **Inbox pattern with auto-filing:** uploading a PDF to `/Entrada` (configured with
  `extractProperties: ["invoice", "receipt", "document"]`) indexes it, classifies it as `invoice`,
  fills its properties, and moves it automatically to `/Facturas/2026/...` via `invoice`'s
  `locations`. Documents that match no candidate stay in `/Entrada` with their
  `propertiesExtraction` summary explaining why.
- **Cost:** each newly indexed document in a configured folder consumes one AI model call against
  the tenant's token limit.

### Export (OWL and SHACL)

Any authenticated user can export the tenant's stored aspects — or a draft set of aspects — in
Turtle (`text/turtle; charset=utf-8`):

- `GET /v2/aspects/-/export?format=owl|shacl[&baseIri=<iri>]` exports all stored aspects.
- `POST /v2/aspects/-/export` with `{ "format": "owl" | "shacl", "aspects": [ ... ], "baseIri"?: "<iri>" }`
  validates the draft against the current hierarchy overlaid with the draft (returning `400` on
  validation errors) and exports the draft aspects.

By default, class IRIs use `urn:antbox:aspect:<uuid>`, property IRIs use
`urn:antbox:property:<definingAspect>/<propertyName>`, SHACL shapes use
`urn:antbox:shape:<uuid>`, and referenced nodes use `urn:antbox:node:<uuid>` (with `<urn:antbox:ontology>`
as the OWL ontology IRI). Supplying `baseIri` replaces those prefixes with `<baseIri>aspect/`,
`<baseIri>property/`, `<baseIri>shape/`, `<baseIri>node/`, and uses `<baseIri>` as the OWL ontology
IRI.

- **OWL (`format=owl`):** emits an `owl:Ontology` header, `owl:AnnotationProperty` declarations for
  `skos:prefLabel`, `skos:altLabel`, and `skos:scopeNote`, and lightweight RDFS + OWL (`owl:Class`,
  `rdfs:label`, `skos:prefLabel`, `rdfs:comment`, `skos:scopeNote`, `skos:altLabel`,
  `rdfs:subClassOf`, `owl:DatatypeProperty`, `owl:ObjectProperty`, `rdfs:domain`, `rdfs:range`, and
  `owl:unionOf` for multi-target `uuid` properties). Draft exports also emit minimal `owl:Class`
  stubs (with `rdfs:label` from the stored hierarchy) for any referenced parent or target aspect not
  included in the draft.
- **SHACL (`format=shacl`):** emits one `sh:NodeShape` per aspect with `sh:targetClass` and one
  `sh:property` per **effective** property (including inherited properties and accumulated
  refinements), mapping `required`, scalar cardinality (`sh:maxCount 1`), `minItems`/`maxItems`,
  `sh:datatype` (or `sh:or` for multi-datatype types), `sh:nodeKind sh:IRI` and `sh:class` (or
  `sh:or` for multiple targets) on `uuid` object properties, `validationList` (`sh:in` on literal
  properties only — omitted on `uuid` object properties), `validationRegex` (`sh:pattern`, or
  `sh:and` for stacked regex refinements), `sh:name`, and `sh:description`.
- **Datatype mapping:**
  - `string → xsd:string`, `boolean → xsd:boolean`, `object → rdfs:Literal`, and `array` uses the
    mapping of its `arrayType`.
  - `number`: `xsd:decimal` in OWL; `sh:or ( [ sh:datatype xsd:decimal ] [ sh:datatype xsd:integer ] [ sh:datatype xsd:double ] )`
    in SHACL so integer literals (such as `42` in Turtle/JSON-LD) validate alongside decimals.
    Because `sh:in` compares RDF terms, numeric values in data graphs must use the same
    lexical/datatype form as `validationList` (integers written as integers).
  - `date`: `rdfs:range xsd:dateTime` in OWL (because `xsd:date` is not in the OWL 2 datatype map);
    `sh:or ( [ sh:datatype xsd:date ] [ sh:datatype xsd:dateTime ] )` in SHACL. Date-only values are
    valid in both Antbox and SHACL; note that Antbox also accepts `2026-08-15T10:00` without
    seconds, which is not a valid `xsd:dateTime`.
- **Regex portability:** `validationRegex` is exported verbatim as `sh:pattern`; JS-only syntax
  (lookaround, named groups, `\k<…>`, `\b`/`\B`, `\p{…}`) is not portable to XPath/SPARQL regex
  engines, and `\d`/`\w` semantics differ. When JS-only syntax is detected on a property, the SHACL
  exporter emits a `# warning: JS-only regex syntax in <aspect>:<prop>` Turtle comment before the
  shape.
- **Not exported:** Antbox-specific operational fields are intentionally omitted from OWL and SHACL
  exports: `filters`, `validationFilters`, `locations`, `locationPolicy`, `onDelete`, `readonly`,
  `searchable`, `defaultValue`, and `contentType`.
