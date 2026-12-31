---
name: mcp
description: Model Context Protocol endpoint and tool/resource catalog
---

# MCP Endpoint

Antbox exposes a Model Context Protocol (MCP) endpoint over HTTP using JSON-RPC 2.0. The endpoint
implements the exclusive `2026-07-28` protocol revision: every request carries its protocol version
and client capabilities in `params._meta`, and capabilities are computed per request.

## Endpoint

- `POST /mcp`

`GET`, `DELETE` and other standard methods on `/mcp` return HTTP 405 with `Allow: POST`; `OPTIONS`
returns 200 with the same header. Responses are JSON. The endpoint advertises no list-change
notifications and keeps deterministic list ordering.

## Request metadata

Every request MUST carry `params._meta`:

| Field                                        | Required | Notes                                                                   |
| -------------------------------------------- | -------- | ----------------------------------------------------------------------- |
| `io.modelcontextprotocol/protocolVersion`    | Yes      | MUST be `2026-07-28`                                                    |
| `io.modelcontextprotocol/clientCapabilities` | Yes      | Object; `{}` means the client declares no optional features             |
| `io.modelcontextprotocol/clientInfo`         | No       | `{name, version}`; display/logging only, never used for auth or routing |
| `io.modelcontextprotocol/logLevel`           | No       | Optional requested log level                                            |
| `traceparent`, `tracestate`, `baggage`       | No       | W3C/OpenTelemetry trace context                                         |

Missing or invalid metadata is rejected with HTTP 400 and JSON-RPC error `-32602`.

## HTTP headers

| Header                                        | Required for                                  | Rule                                                            |
| --------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------- |
| `Content-Type: application/json`              | All requests                                  | Body is a single JSON-RPC request or notification               |
| `Accept: application/json, text/event-stream` | All requests                                  | MUST list both media types                                      |
| `MCP-Protocol-Version`                        | All requests                                  | MUST be supported and match the body's `_meta` protocol version |
| `Mcp-Method`                                  | All requests                                  | MUST match the JSON-RPC `method`                                |
| `Mcp-Name`                                    | `tools/call`, `resources/read`, `prompts/get` | MUST match `params.name` / `params.uri`                         |
| `Authorization: Bearer <token>`               | Optional                                      | Antbox API key secret; enables tools and prompts capabilities   |
| `X-Tenant: <tenant-name>`                     | Optional                                      | Tenant selection                                                |

Header names are case-insensitive; header values are compared to the body case-sensitively.

`Mcp-Name` is conditionally required: it MUST be present for `tools/call`, `resources/read`, and
`prompts/get`, where it must match `params.name`, `params.uri`, and `params.name` respectively, and
it MUST be omitted for every other method.

A value that cannot be carried safely as a plain ASCII header value is Base64-encoded from its UTF-8
representation using the sentinel form `=?base64?{Base64EncodedValue}?=`. The `=?base64?` prefix and
`?=` suffix are case-sensitive and MUST appear exactly as shown. Clients MUST use the sentinel form
when the value contains non-ASCII or control characters, has leading or trailing whitespace, or
itself matches the sentinel pattern — a plain ASCII value that starts with `=?base64?` and ends with
`?=` is encoded too, so decoding stays unambiguous. The server decodes `Mcp-Name` before comparing
it to the body.

A required header that is missing or malformed, or whose value does not match the request body, is
rejected with HTTP 400 and JSON-RPC error `-32020` (`HeaderMismatch`).

## Authentication and tenant selection

- Bearer auth: `Authorization: Bearer <token>`, where `<token>` is either an Antbox API key secret
  or (when `[tenants.mcpOAuth]` is configured) an OAuth 2.1 RS256 access token
- A valid bearer token exposes tools, prompts, and resources
- An invalid bearer token is rejected with HTTP 401
- Without a bearer token:
  - When `[tenants.mcpOAuth]` is **not** configured, the endpoint runs in anonymous resource-only
    mode and does not advertise tools or prompts
  - When `[tenants.mcpOAuth]` **is** configured, the endpoint returns HTTP 401 with a
    `WWW-Authenticate` challenge pointing to Protected Resource Metadata so MCP clients initiate
    OAuth
- Cookie auth and query auth are never accepted on `/mcp` (`Cookie` headers are always ignored)
- Tenant selection uses `X-Tenant: <tenant-name>` or `?x-tenant=<tenant-name>`
- The tenant name must match a configured tenant `name` exactly (or `"default"`, which resolves to
  the first configured tenant when no tenant is named `"default"`); if omitted, the first configured
  tenant is used

Capabilities are computed per request from that request's authentication.

## OAuth

Tenants can enable OAuth 2.1 resource-server support on `/mcp` with an optional `[tenants.mcpOAuth]`
table in `config.toml` (or `[mcpOAuth]` in `tenants.d/<name>.toml`):

```toml
[tenants.mcpOAuth]
resource = "https://vsco.lightray.example/mcp"
issuer = "https://vsco.lightray.example"
jwks = "http://localhost:8099/.well-known/jwks.json" # optional; defaults to tenant/server jwks
```

When `[tenants.mcpOAuth]` is configured:

- **Protected Resource Metadata (RFC 9728):** `GET /.well-known/oauth-protected-resource/mcp` and
  `GET /.well-known/oauth-protected-resource` return:

  ```json
  {
  	"resource": "https://vsco.lightray.example/mcp",
  	"authorization_servers": ["https://vsco.lightray.example"],
  	"scopes_supported": ["antbox:mcp"],
  	"bearer_methods_supported": ["header"],
  	"resource_name": "Antbox (vsco)"
  }
  ```

  Responses carry `Cache-Control: public, max-age=300` and `Access-Control-Allow-Origin: *` (only on
  these metadata endpoints). Tenants without `mcpOAuth` return HTTP 404.
- **Unauthenticated challenge:** requests to `/mcp` without a Bearer token return HTTP 401 with
  `WWW-Authenticate: Bearer resource_metadata="<resource-origin>/.well-known/oauth-protected-resource/mcp", scope="antbox:mcp"`.
- **Access token validation:** Bearer JWTs are verified against `mcpOAuth.jwks` (or the
  tenant/server `jwks`) using `RS256` with `exp` required, `iss == mcpOAuth.issuer`, `aud` matching
  `mcpOAuth.resource` (string or array), `token_use == "access"`, `scope` containing `antbox:mcp`,
  and `tenant` resolving to the request's tenant (`"default"` maps to the first tenant). The local
  Antbox user is resolved by `email` (must exist, be active, and never be a built-in account such as
  `root@antbox.io`), and groups always come from the stored user record.
- **Errors:** invalid/expired tokens or unknown/inactive users return HTTP 401 with
  `WWW-Authenticate: Bearer error="invalid_token", resource_metadata="..."`. Valid tokens missing
  the `antbox:mcp` scope return HTTP 403 with
  `WWW-Authenticate: Bearer error="insufficient_scope", scope="antbox:mcp", resource_metadata="..."`.
- **API keys, cookies, passthrough, and audit:** API keys continue to work alongside OAuth; cookies
  are ignored; access tokens are never forwarded to agents or features; and audit events record the
  authenticated user's email instead of `apikey@antbox.io`.

## Origin policy

`Origin` is validated before authentication. A request without an `Origin` header — the normal case
for non-browser clients — is accepted. A request with an `Origin` header must match the server-level
`mcpAllowedOrigins` allowlist; otherwise it is rejected with HTTP 403.

## Request body limit

`mcpMaxRequestBodyBytes` is a positive integer that defaults to `1048576` bytes. A request whose
body exceeds the limit is rejected with HTTP 413 before JSON parsing.

## Supported methods

Always available:

- `server/discover`
- `resources/list`
- `resources/templates/list`
- `resources/read`
- `skills/list`
- `skills/get`

Available only with a valid bearer token:

- `tools/list`
- `tools/call`
- `prompts/list`
- `prompts/get`

Clients must send JSON-RPC requests or notifications only; JSON-RPC response envelopes are rejected.
A notification that the server accepts returns HTTP 202 with no body.

## Errors

| Condition                                                             | HTTP | JSON-RPC                                  |
| --------------------------------------------------------------------- | ---- | ----------------------------------------- |
| Unsupported HTTP method (e.g. `GET`, `DELETE`)                        | 405  | — (`Allow: POST`)                         |
| Header missing, malformed, or mismatched with the body                | 400  | `-32020`                                  |
| Unsupported protocol version (or legacy `initialize` without `_meta`) | 400  | `-32022` with `supported` and `requested` |
| Missing or invalid `_meta` metadata                                   | 400  | `-32602`                                  |
| Resource not found                                                    | 200  | `-32602`                                  |
| Unknown method                                                        | 404  | `-32601`                                  |
| Invalid `Origin` or missing `antbox:mcp` OAuth scope                  | 403  | — (`WWW-Authenticate` on OAuth scope)     |
| Request body over `mcpMaxRequestBodyBytes`                            | 413  | —                                         |
| Invalid bearer token, or missing bearer token with `mcpOAuth`         | 401  | — (`WWW-Authenticate` with `mcpOAuth`)    |
| JWKS endpoint unavailable (`mcpOAuth`)                                | 503  | — (`Retry-After`)                         |
| Accepted notification                                                 | 202  | no body                                   |

Tool business failures are returned as results with `isError: true`, not as JSON-RPC errors.

## Result metadata and caching

Every successful result has `resultType: "complete"` and
`_meta["io.modelcontextprotocol/serverInfo"]`. Cacheable results also carry `ttlMs` and
`cacheScope`:

| Method                     | `ttlMs` | `cacheScope` |
| -------------------------- | ------- | ------------ |
| `server/discover`          | 0       | `private`    |
| `tools/list`               | 300000  | `private`    |
| `prompts/list`             | 300000  | `private`    |
| `resources/list`           | 300000  | `private`    |
| `resources/templates/list` | 300000  | `private`    |
| `resources/read` (docs)    | 300000  | `public`     |
| `resources/read` (nodes)   | 0       | `private`    |

## Tool catalog

- `nodes.get` — read node metadata by UUID/FID
- `nodes.find` — search nodes by filters or query text
- `nodes.list` — list nodes under a parent folder
- `nodes.content` — read a node's indexed text body (without YAML frontmatter), truncated to
  `maxChars` code points (default 20 000, max 60 000); returns `{ text: "", indexed: false }` when
  no body is indexed
- `aspects.list` — list aspects with summary metadata (`extends`, own property count, `hasLocations`)
  and optional `withUsage: true` counting readable nodes carrying each aspect or its descendants
- `aspects.get` — read full `AspectData` together with all effective properties (own and inherited)
  and their defining aspect
- `aspects.validate` — validate a draft array of new or modified aspects against the current
  hierarchy overlaid with the draft, without persisting anything
- `aspects.upload` — admin only; validates the full draft first and saves all aspects in topological
  order (parents before children), replacing existing UUIDs with upload semantics. The upload is
  non-atomic: if a save fails midway, execution stops and reports which aspects were saved and which
  one failed
- `aspects.export` — export stored aspects (or a validated draft array) as OWL or SHACL in Turtle
  (`text/turtle`) format, with an optional `baseIri` override

All tool calls use existing Antbox authorization checks.

## Prompts

Authenticated requests advertise the `prompts` capability and support `prompts/list` and
`prompts/get`. `prompts/get` requires the `Mcp-Name` header matching `params.name`, accepts optional
string `arguments`, and returns `{ description, messages: [{ role: "user", content: { type: "text", text } }] }`.
Unknown prompt names or invalid prompt arguments return JSON-RPC error `-32602`.

Built-in prompt:

- `ontology-planner` — guides the client model through Phase 0 (mode) plus four phases (Mode →
  Discovery → Negotiation & Inventory → Class-by-class Detail → Summary & Output) to design or
  expand an Antbox aspect ontology from up to 20 sample documents, validate drafts with
  `aspects.validate`, and upload (`aspects.upload`; upload requires an admin key) and/or export as
  OWL/SHACL (`aspects.export`). Accepts optional argument `mode` (`"new"` or `"expand"`). The prompt
  bundles the `ontology-planner` skill together with its Antbox rules and upload JSON reference.

## Resources

The following documentation and skill resources are available anonymously:

- `antbox://docs/overview` — Executive overview of the Antbox platform
- `antbox://docs/nodes-and-aspects` — Reference for node types and fields, aspect JSON schema,
  property validation, inheritance, auto-filing locations, AI property extraction, and OWL/SHACL
  export
- `antbox://docs/node-querying` — Filter syntax for `nodes_find`: operators, AND/OR groups, aspect
  fields, parent-folder filters, full-text and semantic search, pagination
- `antbox://docs/features` — How to write and upload server-side feature modules through the HTTP
  API (not executable through MCP)
- `antbox://docs/llms` — HTTP API playbook for agents with cURL examples
- `antbox://docs/webdav` — WebDAV desktop mounting guide and protocol details
- `skill://ontology-planner/SKILL.md` — `ontology-planner` skill instructions (including YAML
  frontmatter)
- `skill://ontology-planner/references/rules.md` — modeling rules, limits, and unsupported
  constructs of Antbox aspects
- `skill://ontology-planner/references/aspect-reference.md` — aspect upload JSON schema and a
  validated multi-aspect example

The legacy transition URI `antbox://skills/ontology-planner` remains readable via `resources/read`
but is omitted from `resources/list`.

## Skills extension (`io.modelcontextprotocol/skills`)

`server/discover` advertises `capabilities.extensions["io.modelcontextprotocol/skills"] = {}` and
supports `skills/list` and `skills/get` (SEP-2640), returning the parsed YAML frontmatter, SHA-256
digests, and UTF-8 byte sizes of every file in the `ontology-planner` skill.

Resource template:

- `antbox://nodes/{uuid}` — node metadata by UUID/FID

Node resources are authorized per request and are never publicly cacheable.

## Examples

```bash
BASE_URL="http://localhost:7180"
TENANT="demo"
MCP_TOKEN="<api-key-secret>"

# Common per-request metadata, shared by every example below
META='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"}}'

# 1) Discover protocol versions, capabilities, and server identity
curl -sS -X POST "$BASE_URL/mcp" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: server/discover" \
  -H "X-Tenant: $TENANT" \
  -H "Content-Type: application/json" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"server/discover\",\"params\":{$META}}"

# 2) List resources (works anonymously)
curl -sS -X POST "$BASE_URL/mcp" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: resources/list" \
  -H "X-Tenant: $TENANT" \
  -H "Content-Type: application/json" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"resources/list\",\"params\":{$META}}"

# 3) Read a documentation resource
curl -sS -X POST "$BASE_URL/mcp" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: resources/read" \
  -H "Mcp-Name: antbox://docs/overview" \
  -H "X-Tenant: $TENANT" \
  -H "Content-Type: application/json" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"resources/read\",\"params\":{\"uri\":\"antbox://docs/overview\",$META}}"

# 4) List tools (requires a valid bearer token)
curl -sS -X POST "$BASE_URL/mcp" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: tools/list" \
  -H "X-Tenant: $TENANT" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/list\",\"params\":{$META}}"

# 5) Call nodes.find (requires a valid bearer token)
curl -sS -X POST "$BASE_URL/mcp" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: tools/call" \
  -H "Mcp-Name: nodes.find" \
  -H "X-Tenant: $TENANT" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"tools/call\",\"params\":{\"name\":\"nodes.find\",\"arguments\":{\"filters\":[[\"parent\",\"==\",\"--root--\"]],\"pageSize\":10,\"pageToken\":1},$META}}"

# 6) Get the ontology-planner prompt (requires a valid bearer token)
curl -sS -X POST "$BASE_URL/mcp" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: prompts/get" \
  -H "Mcp-Name: ontology-planner" \
  -H "X-Tenant: $TENANT" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":6,\"method\":\"prompts/get\",\"params\":{\"name\":\"ontology-planner\",\"arguments\":{\"mode\":\"new\"},$META}}"
```
