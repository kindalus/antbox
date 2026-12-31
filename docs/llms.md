---
name: llms
description: "HTTP API playbook for agents: authentication, nodes, aspects, features, users, and agents, with cURL examples. Most operations are not available as MCP tools"
---

# Antbox LLM Playbook

> **Scope notice:** This playbook describes the Antbox **HTTP API** (cURL and server-side SDKs).
> Most write and administration operations shown here (creating nodes, features, users, groups,
> agents, workflows, or running `run_code`) are **not** available through MCP tools. Check
> `tools/list` for the operations exposed on the MCP endpoint.

This file is the practical runtime guide for LLM agents that need to operate Antbox safely and
effectively.

It is optimized for tasks such as:

- understanding architecture and tenant assembly
- authenticating and operating as root/admin
- creating and updating artifacts (folders/files/nodes)
- generating configuration entities (aspects, features, users, groups, API keys, agents)
- searching content, including semantic search
- loading focused documentation for specific jobs

## 1. System Model (High-Level)

Antbox is a multi-tenant ECM/DAM platform built with Bun + TypeScript.

Architecture layers:

- `domain/`: business models and contracts
- `application/`: services and engines
- `adapters/`: persistence, HTTP, storage, AI/OCR/embeddings

Each tenant is isolated with independent:

- node repository
- storage provider
- configuration repository
- event store
- crypto/auth keys

## 2. Tenant Configuration (What to Generate)

Server config is TOML with one or more tenants.

Core shape:

```toml
port = 7180

[[tenants]]
name = "default"
rootPasswd = "change-me"
storage = ["flat_file/flat_file_storage_provider.ts", "default/storage"]
database = ["sqlite", "default"]

[tenants.ai]
enabled = true
defaultModel = ["google/gemini-2.5-flash"]
sessionsPath = "default/ai-sessions"
embeddingProvider = ["embeddings/deterministic_embeddings_provider.ts", "768"]
ocrProvider = ["ocr/null_ocr_provider.ts"]
skillsPath = "./skills"
```

Module configuration format is always:

- `["module-path.ts", "arg1", "arg2", ...]`

Agent execution uses Pi `AgentSession`. `defaultModel` contains a Pi model name and an optional
thinking level. Omission means `off`; for example, `["google/gemini-2.5-flash", "medium"]`. Pi's
`ModelRuntime` owns provider catalogs, environment-based credentials, requests, and tool loops.

## 3. Authentication and Tenancy

### Root login

Endpoint:

- `POST /v2/login/root`

Request body must be the SHA-256 hex of tenant `rootPasswd` (not the raw password).

Example:

```bash
HASH=$(printf "%s" "change-me" | shasum -a 256 | cut -d' ' -f1)
curl -X POST http://localhost:7180/v2/login/root --data "$HASH"
```

### Auth resolution priority

1. `Authorization: ApiKey <secret>`
2. `?api_key=<secret>`
3. `Authorization: Bearer <jwt>`
4. `Cookie: token=<jwt>`
5. anonymous fallback

### Tenant resolution priority

1. `?x-tenant=<tenantName>`
2. `X-Tenant: <tenantName>`
3. first configured tenant

## 4. Core Content Artifacts (Folders, Files, Nodes)

### Create folder

`POST /v2/nodes`

```json
{
	"title": "Contracts",
	"mimetype": "application/vnd.antbox.folder",
	"parent": "--root--"
}
```

### Create file (recommended)

`POST /v2/nodes/-/upload` with multipart form-data:

- `file`: binary file
- `metadata`: JSON string (at minimum `parent` and optionally `title`, `mimetype`, etc.)

### Update node metadata

`PATCH /v2/nodes/{uuid}`

Use this for title/description/tags/aspects/properties/workflow-related metadata updates.

## 5. Aspects: Generation + Attribution to Nodes

### Create aspect

`POST /v2/aspects/-/upload`

Send `multipart/form-data` with a file in the `file` field. The file content is JSON.

UUID resolution rules:

- if the JSON payload contains `uuid`, that value is used (must be kebab-case, min 4 chars)
- otherwise Antbox uses the uploaded file name without the last extension, with spaces replaced by
  `-` (the derived name must be valid kebab-case)

Minimal aspect file:

```json
{
	"title": "Invoice Metadata",
	"description": "Structured fields for invoices",
	"filters": [["mimetype", "==", "application/pdf"]],
	"properties": [
		{
			"name": "status",
			"title": "Status",
			"type": "string",
			"required": true,
			"validationList": ["Pending", "Approved", "Rejected"],
			"defaultValue": "Pending"
		},
		{
			"name": "amount",
			"title": "Amount",
			"type": "number",
			"required": false
		}
	]
}
```

The create response contains the resolved aspect UUID (and an optional, non-persisted `warnings`
array when non-blocking issues exist, such as a missing aspect `description`). Use that UUID in node
`aspects` and `properties` keys. `title` needs at least 3 characters; `filters` is required (`[]`
when omitted) and, like `validationFilters`, accepts only filter arrays without `fulltext`. Aspects
and properties also accept optional vocabulary fields: `labels` (BCP 47 language tags to trimmed
non-empty strings), `aliases` (trimmed non-empty strings, unique ignoring case and spaces), aspect
`scopeNote`, and property `description` (trimmed non-empty strings). There is no update endpoint:
uploading the same `uuid` again replaces the aspect. `validationList` is checked only for `string`,
`number` and `array<string>` properties, with a strict type match (`100` is not `"100"`). See
`nodes-and-aspects` for every validation rule.

### Attribute an aspect to a node

`PATCH /v2/nodes/{uuid}`

```json
{
	"aspects": ["<aspect_uuid>"],
	"properties": {
		"<aspect_uuid>:status": "Pending",
		"<aspect_uuid>:amount": 1299.50
	}
}
```

Critical rules:

- property keys must be prefixed: `${aspectUuid}:${propertyName}`
- aspect property names must be kebab-case: `/^[a-z][a-z0-9-]{2,}$/`
- on every create and update, `properties` keeps only the keys declared by the node's current
  aspects; a node without aspects gets `properties: {}`
- on update, supplied properties are merged into the stored ones; `null` removes a key or resets
  it to its `defaultValue`
- in a non-string property (number, boolean, date, uuid, array, object), `""` means no value, like
  `null`; in an `array` property, `[]` also means no value (fails `required` and is omitted on
  write); in a string property `""` is kept
- readonly aspect properties are write-once: settable on create or on any update while nothing is
  stored; once a value is stored, later updates silently keep it
- aspect upload rejects an invalid `validationRegex`, `validationList` values failing
  `validationRegex`, a `defaultValue` that breaks the property's own rules, invalid
  `target`/`minItems`/`maxItems`/`onDelete` rules, missing or cyclic `extends`, invalid or
  loosening `refinements`, contradictory `filters` (including across ancestors), and duplicate
  property names; unknown keys are dropped; unknown `target` aspects, shadowed inherited names,
  inherited defaults failing refinements, and unknown filter keys emit warnings
- aspect inheritance (`extends`, `refinements`): inherited properties keep their defining aspect's
  key (e.g. `document:date`), nodes allow at most one aspect per branch (ancestors are not stored),
  `aspects` filters and `target` automatically match descendants, `invoice:date` resolves in
  filters and `${invoice:date}` (never on write), and searches reject unknown or ambiguous filter
  fields with 400
- aspect locations (`locations`, `locationPolicy`): ordered filing templates tried on create,
  update, and copy; templates start with `/` (from root) or `$uuid=<folderUuid>/` /
  `$uuid={aspect:prop}/` (anchored on a folder UUID, never auto-created; dynamic anchors require
  caller `Write` permission on user create/update). Trailing `/` sets folder only, otherwise the
  last segment sets the node title (preserving file extensions and suffixing collisions with ` (2)`).
  `parent` is optional on create for authenticated users when aspects define locations; manual
  parent changes on update are rejected. `POST /v2/aspects/{uuid}/-/refile` (admin,
  `{ "dryRun": true | false }`) re-files existing nodes
- uuid/uuid[] aspect properties are existence-validated against nodes, enforce `target` aspects
  (including descendants) when set, and enforce `onDelete` (`"restrict"` by default, or `"unset"`
  which clears references as system unless `required` or below `minItems`) when a referenced node
  is deleted

## 6. Features: Generation with Action/Extension/AI Tool Focus

### Create feature record

`POST /v2/features/-/upload`

Send `multipart/form-data` with a file in the `file` field. The file content is a JavaScript module.
Antbox extracts metadata from `export default` and persists only the metadata plus `run`. Legacy
records that still contain `module` are normalized on read.

UUID resolution rules:

- if `export default.uuid` exists, that value is used (must be camelCase, min 4 chars)
- otherwise Antbox derives the UUID from the uploaded file name: strips the extension then converts
  the basename to camelCase (spaces, hyphens, and underscores act as word separators)

Validation rules:

- at least one of `exposeAction`, `exposeExtension`, or `exposeAITool` must be `true`
- `runOnCreates`, `runOnUpdates`, `runOnDeletes`, `runOnEmbeddingsCreated`, and
  `runOnEmbeddingsUpdated` are only allowed when `exposeAction` is `true`

Minimal valid module:

```javascript
export default {
	uuid: "tagPendingInvoices",
	title: "Tag Pending Invoices",
	description: "Adds pending tag to invoice nodes",
	exposeAction: true,
	runOnCreates: false,
	runOnUpdates: false,
	runOnDeletes: false,
	runManually: true,
	filters: [["aspects", "contains", "<aspect_uuid>"]],
	exposeExtension: false,
	exposeAITool: true,
	groupsAllowed: [],
	parameters: [
		{
			name: "uuids",
			type: "array",
			arrayType: "string",
			required: true,
			description: "Node UUIDs",
		},
	],
	returnType: "void",
	async run(ctx, args) {
		const uuids = Array.isArray(args.uuids) ? args.uuids : [];
		for (const uuid of uuids) {
			const n = await ctx.nodeService.get(uuid);
			if (n.isLeft()) continue;
			const tags = [...(n.value.tags || []), "pending"];
			await ctx.nodeService.update(uuid, { tags });
		}
	},
};
```

### Runtime contract for `run`

At upload time, Antbox parses `export default` from the uploaded JavaScript module and stores only
the declared metadata fields plus the `run` function source (top-level imports and helper functions
outside `run` are not persisted). Legacy feature records that still contain a full `module` field
are normalized to `run` on read.

Required in the uploaded `export default`:

- metadata fields (`uuid`, `title`, exposure flags, parameters, returnType)
- `run(ctx, args)` async function

`ctx` contains:

- `authenticationContext`
- `nodeService` (`NodeServiceProxy`)
- `logger` (`Logger.instance(...)` scoped to the feature and tenant)
- `requestUrl` (optional `Readonly<URL>`, HTTP extensions only, without query parameters or
  credentials)

Best practice for generation:

- put all metadata inside `export default`
- set explicit feature `uuid` in `export default` for deterministic references
- keep all helper logic inside `run`; only `run` is persisted from the uploaded module
- for actions, declare and expect a required `uuids` parameter with `type: "array"` and
  `arrayType: "string"`
- use `ctx.logger.info/warn/error(...)` for feature logs instead of importing logging helpers
- check `Either` results (`isLeft()`/`isRight()`) on every SDK call
- return deterministic JSON/string output when useful for AI-tool usage

### Feature mode matrix

- action feature: `exposeAction: true`, required `parameters` entry for `uuids: array<string>`,
  optional `runManually`, `runOnCreates/Updates/Deletes`, and `runOnEmbeddingsCreated/Updated`
- extension feature: `exposeExtension: true` and extension-friendly `returnType`
- AI tool feature: `exposeAITool: true` and parameter schema designed for tool arguments; these are
  exposed to agents by feature `uuid`

### Starter module snippets

Extension-oriented feature:

```javascript
export default {
	uuid: "healthExtension",
	title: "Health Extension",
	description: "Simple extension response",
	exposeAction: false,
	runOnCreates: false,
	runOnUpdates: false,
	runOnDeletes: false,
	runManually: false,
	filters: [],
	exposeExtension: true,
	exposeAITool: false,
	groupsAllowed: [],
	parameters: [],
	returnType: "object",
	async run() {
		return { ok: true, ts: new Date().toISOString() };
	},
};
```

AI-tool-oriented feature:

```javascript
export default {
	uuid: "countChildrenTool",
	title: "Count Children Tool",
	description: "Returns child count for a folder",
	exposeAction: false,
	runOnCreates: false,
	runOnUpdates: false,
	runOnDeletes: false,
	runManually: false,
	filters: [],
	exposeExtension: false,
	exposeAITool: true,
	groupsAllowed: [],
	parameters: [{ name: "parent", type: "string", required: true }],
	returnType: "object",
	async run(ctx, args) {
		const list = await ctx.nodeService.list(String(args.parent));
		if (list.isLeft()) return { error: list.value.message };
		return { count: list.value.length };
	},
};
```

### Feature exposure routes

- actions: `GET /v2/actions`, `POST /v2/actions/{uuid}/-/run`
- extensions: `GET /v2/extensions`, `GET|POST /v2/extensions/{uuid}`
- AI tools: no dedicated public HTTP route; execution is engine-driven and exposed through
  `AgentsEngine`

## 7. Configuration Entities (Admin Domain)

### Users

- `POST /v2/users`
- `GET /v2/users`
- `GET /v2/users/{email}`
- `PATCH /v2/users/{email}`
- `DELETE /v2/users/{uuid}` (known route mismatch, see quirks)

Create payload example:

```json
{
	"email": "jane@example.com",
	"title": "Jane Doe",
	"group": "--admins--",
	"groups": ["--admins--"],
	"hasWhatsapp": false,
	"active": true
}
```

### Groups

- `POST /v2/groups`
- `GET /v2/groups`
- `GET /v2/groups/{uuid}`
- `DELETE /v2/groups/{uuid}`

```json
{
	"title": "Finance",
	"description": "Finance team"
}
```

### API keys

- `POST /v2/api-keys`
- `GET /v2/api-keys`
- `GET /v2/api-keys/{uuid}`
- `DELETE /v2/api-keys/{uuid}`

```json
{
	"title": "CI key",
	"group": "--admins--",
	"description": "Pipeline key",
	"active": true
}
```

### Agents

- `POST /v2/agents/-/upload` (create or replace)
- `GET /v2/agents`
- `GET /v2/agents/{uuid}`
- `DELETE /v2/agents/{uuid}`
- `POST /v2/agents/{uuid}/-/chat`
- `POST /v2/agents/{uuid}/-/answer`

LLM agent example:

```json
{
	"name": "Ops Assistant",
	"description": "Operational helper",
	"exposedToUsers": true,
	"model": "default",
	"tools": true,
	"systemPrompt": "You are an operations assistant for Antbox."
}
```

Workflow agent example:

```json
{
	"name": "RAG Assistant",
	"exposedToUsers": true,
	"model": "default",
	"tools": true,
	"systemPrompt": "You are a retrieval assistant for Antbox content."
}
```

Rules:

- all agents remain visible through `GET /v2/agents` and `GET /v2/agents/{uuid}`
- only agents with `exposedToUsers: true` may be called via `/chat` or `/answer`
- `answer` and `chat` use the same engine path; `answer` ignores history
- `uuid` is optional on `/agents/-/upload`; omit it to create a new agent or provide it to replace
  an existing custom agent
- `systemPrompt` is optional; when omitted, Antbox supplies a generic agent prompt
- `tools: true` grants all tools
- `tools: false`, omitted `tools`, or `tools: []` grant only `read`
- `tools: ["name"]` grants the listed tools plus `read`
- `aspectCatalog: true` appends a compact catalog of the tenant's aspects to the system prompt on
  every turn (on for the built-in RAG Agent)

## 8. Search (Structured + Semantic)

### Structured search

`POST /v2/nodes/-/find`

```json
{
	"filters": [["title", "match", "invoice"], ["mimetype", "==", "application/pdf"]],
	"pageSize": 20,
	"pageToken": 1
}
```

Supported operators:

- `==`, `!=`, `<`, `<=`, `>`, `>=`
- `in`, `not-in`
- `match`
- `contains`, `contains-all`, `contains-any`, `not-contains`, `contains-none` (arrays only: a
  non-array or missing value never satisfies `contains`, `contains-all` or `contains-any`, and
  always satisfies `not-contains` and `contains-none`)

Filter shape semantics:

- 1D array of tuples -> AND
- 2D array (`[[...], [...]]`) -> OR across groups, AND inside each group
- a field starting with `@` (e.g. `["@aspects", "contains", "reseller"]`) is checked against the
  node's parent folder (the root folder for top-level nodes), in searches and in aspect, folder,
  feature, workflow and `validationFilters` filters alike

Full-text search: `["fulltext", "match", "annual report"]`, or a `filters` string that is not filter
notation, searches title, description, tags, searchable aspect properties and, with AI indexing,
the extracted file text, using the database's own engine. The response adds `scores` (uuid to
relevance, 0 to 1) and lists the best match first. Every OR group must carry the same `fulltext`
text, or the request returns 400. `fulltext` is a filter only; nodes have no `fulltext` field.
Matching differs by database (prefixes, stemming); see `antbox://docs/node-querying`.

### Semantic search

Use `filters` as a string starting with `?`:

```json
{
	"filters": "?invoice approval policy",
	"pageSize": 20,
	"pageToken": 1
}
```

Implementation notes:

- semantic threshold is owned by embeddings provider (`relevanceThreshold()`)
- client does not choose threshold in this path
- semantic results are relevance-sorted, then paginated
- when embeddings/search fail, full-text search is used instead

## 9. `run_code` Tool Contract (AgentsEngine)

Built-in function tools currently available in `AgentsEngine` include:

- `run_code`
- `find_nodes`
- `get_node`
- `semantic_search`
- `find_documents` (read-only: `filters` and/or `query` in one call, returns the readable nodes
  with their stored text and, with filters only, the exact `total`; internal agents only)
- `read` (confined to the agent's skills)

The built-in RAG Agent (`--rag-agent--`) uses only `find_documents` and `read`, with the tenant's
aspect catalog appended to its prompt (`aspectCatalog: true`): attribute questions become filters,
meaning questions a query, and exact counts come only from `total` in `filters` mode.

`run_code` expects ESM code:

```javascript
export default async function ({ nodes, aspects, custom }) {
	const result = await nodes.find("?contract renewal", 10, 1);
	if (result.isLeft()) return JSON.stringify({ error: result.value.message });
	return JSON.stringify(result.value.nodes);
}
```

`nodes` SDK methods:

- `copy`, `create`, `createFile`, `delete`, `duplicate`, `export`, `exportAll`, `evaluate`
- `find`, `semanticQuery`, `findDocuments`, `get`, `getEmbeddingContents`, `list`, `breadcrumbs`
- `update`, `updateFile`, `lock`, `unlock`

`aspects` SDK methods:

- `listAspects`, `get`

All SDK calls return `Either<Error, Value>`.

## 10. Internal AI Tool Router (FeaturesEngine)

When code uses `FeaturesEngine.runAITool(...)` directly, these built-ins are supported:

- `NodeService:find|get|create|duplicate|copy|breadcrumbs|delete|update|export|list`
- `OcrModel:ocr`
- `Templates:list|get`
- `Docs:list|get`

This router is separate from `AgentsEngine` function tools.

## 11. Documentation Loading for Task-Specific Work

### API access

- `GET /v2/docs` -> list available docs
- `GET /v2/docs/{uuid}` -> fetch markdown body

When using internal tool routing through `FeaturesEngine.runAITool(...)`, docs can also be loaded
with:

- `Docs:list`
- `Docs:get` (requires `uuid`)

### Documentation resources exposed via MCP

The following documentation resources are exposed directly on MCP via `resources/read`:

- platform overview -> `antbox://docs/overview`
- nodes, aspects, validation, inheritance, locations, and OWL/SHACL export ->
  `antbox://docs/nodes-and-aspects`
- node search, filter operators, full-text, semantic search, and pagination ->
  `antbox://docs/node-querying`
- server-side feature modules (HTTP API) -> `antbox://docs/features`
- HTTP API playbook and cURL cookbook -> `antbox://docs/llms`
- WebDAV desktop mounting and protocol -> `antbox://docs/webdav`

When using the HTTP API directly, call `GET /v2/docs` to discover the complete list of server
documentation topics available under `GET /v2/docs/{uuid}`.

## 12. Access Control Summary

High-level behavior:

- nodes: folder permission model (`Read`, `Write`, `Export`) + inheritance checks
- aspects: create/delete admin-only in current HTTP API; read/list available
- features: create/delete admin-only in current HTTP API; non-admin listing filtered by
  `groupsAllowed`
- agents: create/delete admin-only in current HTTP API; list/get available
- workflow definitions: admin writes; list/get available
- workflow instances: group/state constrained transitions and visibility
- users: list/delete admin-only; get/update self-or-admin
- groups: create/delete admin-only; list/get available
- api keys: admin-only create/list/get/delete
- audit: admin-only
- notifications: target-based access rules

## 13. Known Quirks and Guardrails

- `DELETE /v2/users/{uuid}` route currently names path param as `uuid`, but handler expects `email`.
- `/v2/docs` returns only entries registered in `docs/index.ts`.
- in `AgentsEngine`, do not assume non-existent runtime function tools such as
  `loadSdkDocumentation`; currently rely on `run_code`, retrieval tools, and `read` for skills.

## 14. Recommended LLM Execution Pattern

Use this sequence for safe execution:

1. retrieve (`get`/`find`/`list`)
2. check `isLeft()` / `isRight()`
3. mutate (`create`/`update`/`delete`) only after validation
4. return deterministic JSON/text

Template:

```javascript
export default async function ({ nodes }) {
	const found = await nodes.find([["title", "match", "invoice"]], 50, 1);
	if (found.isLeft()) {
		return JSON.stringify({ error: found.value.message });
	}

	const uuids = found.value.nodes.map((n) => n.uuid);
	return JSON.stringify({ count: uuids.length, uuids });
}
```

## 15. cURL Cookbook (Configuration + Artifacts)

The snippets below use `jq` for JSON extraction/building.

Note: infrastructure wiring (adapters, repositories, AI providers) is configured in TOML and loaded
at startup; cURL examples below cover runtime configuration entities and content artifacts.

### 15.1 Session bootstrap

```bash
BASE_URL="http://localhost:7180"
TENANT="default"
ROOT_PASSWORD="change-me"

ROOT_HASH=$(printf "%s" "$ROOT_PASSWORD" | shasum -a 256 | cut -d' ' -f1)

JWT=$(curl -sS -X POST "$BASE_URL/v2/login/root" \
  -H "X-Tenant: $TENANT" \
  --data "$ROOT_HASH" | jq -r '.jwt')

COMMON=(-H "X-Tenant: $TENANT" -H "Authorization: Bearer $JWT")
JSON=(-H "Content-Type: application/json")
```

### 15.2 Create folder + upload file

```bash
FOLDER_UUID=$(curl -sS -X POST "$BASE_URL/v2/nodes" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d '{
    "title": "Contracts 2026",
    "mimetype": "application/vnd.antbox.folder",
    "parent": "--root--"
  }' | jq -r '.uuid')

FILE_UUID=$(curl -sS -X POST "$BASE_URL/v2/nodes/-/upload" \
  "${COMMON[@]}" \
  -F "file=@./sample.pdf;type=application/pdf" \
  -F "metadata={\"parent\":\"$FOLDER_UUID\",\"title\":\"Sample Contract\",\"mimetype\":\"application/pdf\"}" \
  | jq -r '.uuid')
```

### 15.3 Create aspect + attribute it to a node

```bash
cat > ./contract-metadata.json <<'EOF'
{
  "title": "Contract Metadata",
  "description": "Fields for contracts",
  "filters": [["mimetype", "==", "application/pdf"]],
  "properties": [
    {
      "name": "status",
      "title": "Status",
      "type": "string",
      "required": true,
      "validationList": ["Draft", "Approved", "Archived"],
      "defaultValue": "Draft"
    },
    {
      "name": "counterparty",
      "title": "Counterparty",
      "type": "string",
      "required": false
    }
  ]
}
EOF

ASPECT_UUID=$(curl -sS -X POST "$BASE_URL/v2/aspects/-/upload" \
  "${COMMON[@]}" \
  -F "file=@./contract-metadata.json;type=application/json" | jq -r '.uuid')

curl -sS -X PATCH "$BASE_URL/v2/nodes/$FILE_UUID" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d "{
    \"aspects\": [\"$ASPECT_UUID\"],
    \"properties\": {
      \"$ASPECT_UUID:status\": \"Draft\",
      \"$ASPECT_UUID:counterparty\": \"ACME Ltd\"
    }
  }"
```

### 15.4 Create a feature (action + AI tool)

```bash
FEATURE_MODULE=$(cat <<'EOF'
export default {
  uuid: "markContractApproved",
  title: "Mark Contract Approved",
  description: "Updates status to Approved",
  exposeAction: true,
  runOnCreates: false,
  runOnUpdates: false,
  runOnDeletes: false,
  runManually: true,
  filters: [],
  exposeExtension: false,
  exposeAITool: true,
  groupsAllowed: [],
  parameters: [
    { name: "uuids", type: "array", arrayType: "string", required: true }
  ],
  returnType: "void",
  async run(ctx, args) {
    const uuids = Array.isArray(args.uuids) ? args.uuids : [];
    for (const uuid of uuids) {
      const node = await ctx.nodeService.get(uuid);
      if (node.isLeft()) continue;
      const properties = { ...(node.value.properties || {}), ["__ASPECT_UUID__:status"]: "Approved" };
      await ctx.nodeService.update(uuid, { properties });
    }
  },
};
EOF
)

FEATURE_MODULE=${FEATURE_MODULE//__ASPECT_UUID__/$ASPECT_UUID}
printf "%s" "$FEATURE_MODULE" > ./markContractApproved.js

FEATURE_UUID=$(curl -sS -X POST "$BASE_URL/v2/features/-/upload" \
	"${COMMON[@]}" \
	-F "file=@./markContractApproved.js;type=application/javascript" | jq -r '.uuid')
```

Run the action on one node:

```bash
curl -sS -X POST "$BASE_URL/v2/actions/$FEATURE_UUID/-/run" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d "{\"uuids\":[\"$FILE_UUID\"]}"
```

Create and execute an extension feature:

```bash
EXT_MODULE=$(cat <<'EOF'
export default {
  uuid: "contractsHealthExtension",
  title: "Contracts Health Extension",
  description: "Extension endpoint example",
  exposeAction: false,
  runOnCreates: false,
  runOnUpdates: false,
  runOnDeletes: false,
  runManually: false,
  filters: [],
  exposeExtension: true,
  exposeAITool: false,
  groupsAllowed: [],
  parameters: [],
  returnType: "object",
  async run() {
    return { ok: true, service: "contracts" };
  },
};
EOF
)

printf "%s" "$EXT_MODULE" > ./contractsHealthExtension.js

EXT_UUID=$(curl -sS -X POST "$BASE_URL/v2/features/-/upload" \
	"${COMMON[@]}" \
	-F "file=@./contractsHealthExtension.js;type=application/javascript" | jq -r '.uuid')

curl -sS -X GET "${COMMON[@]}" "$BASE_URL/v2/extensions/$EXT_UUID"
```

### 15.5 Create groups, users, and API keys

```bash
GROUP_UUID=$(curl -sS -X POST "$BASE_URL/v2/groups" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d '{"title":"Operations Team","description":"Operations users"}' | jq -r '.uuid')

curl -sS -X POST "$BASE_URL/v2/users" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d "{
    \"email\": \"ops.bot@example.com\",
    \"title\": \"Ops Bot\",
    \"group\": \"$GROUP_UUID\",
    \"groups\": [\"$GROUP_UUID\"],
    \"hasWhatsapp\": false,
    \"active\": true
  }"

API_KEY_SECRET=$(curl -sS -X POST "$BASE_URL/v2/api-keys" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d "{
    \"title\": \"Ops automation\",
    \"group\": \"$GROUP_UUID\",
    \"description\": \"Automation key\",
    \"active\": true
  }" | jq -r '.secret')
```

### 15.6 Create an LLM agent and ask a question

```bash
AGENT_UUID=$(curl -sS -X POST "$BASE_URL/v2/agents/-/upload" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d '{
    "name": "Contract Assistant",
    "description": "Helps with contract repository tasks",
    "model": "default",
    "tools": ["run_code"],
    "systemPrompt": "You are a contract operations assistant for Antbox."
  }' | jq -r '.uuid')

curl -sS -X POST "$BASE_URL/v2/agents/$AGENT_UUID/-/answer" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d '{"text":"List the main folders and what they contain."}'
```

### 15.7 Configure workflow definition and start instance

```bash
WORKFLOW_UUID=$(curl -sS -X POST "$BASE_URL/v2/workflow-definitions" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d '{
    "title": "Contract Approval Workflow",
    "description": "Draft -> Approved",
    "availableStateNames": ["Draft", "Approved"],
    "filters": [["mimetype", "!=", "application/vnd.antbox.folder"]],
    "participants": ["--admins--"],
    "states": [
      {
        "name": "Draft",
        "isInitial": true,
        "transitions": [
          { "signal": "approve", "targetState": "Approved", "groupsAllowed": ["--admins--"] }
        ]
      },
      {
        "name": "Approved",
        "isFinal": true
      }
    ]
  }' | jq -r '.uuid')

 curl -sS -X POST "$BASE_URL/v2/workflow-instances/-/start" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d "{\"nodeUuid\":\"$FILE_UUID\",\"workflowDefinitionUuid\":\"$WORKFLOW_UUID\"}"
```

### 15.8 Structured + semantic search

```bash
curl -sS -X POST "$BASE_URL/v2/nodes/-/find" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d "{
    \"filters\": [[\"parent\", \"==\", \"$FOLDER_UUID\"]],
    \"pageSize\": 20,
    \"pageToken\": 1
  }"

curl -sS -X POST "$BASE_URL/v2/nodes/-/find" \
  "${COMMON[@]}" "${JSON[@]}" \
  -d '{
    "filters": "?contract approval policy",
    "pageSize": 20,
    "pageToken": 1
  }'
```

### 15.9 Load documentation for a specific task

```bash
curl -sS "${COMMON[@]}" "$BASE_URL/v2/docs"
curl -sS "${COMMON[@]}" "$BASE_URL/v2/docs/features"
curl -sS "${COMMON[@]}" "$BASE_URL/v2/docs/nodes-and-aspects"
```
