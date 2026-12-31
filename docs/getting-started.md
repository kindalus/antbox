---
name: getting-started
description: Getting started guide
---

# Getting Started

This guide walks you through running Antbox locally.

## Prerequisites

- Bun 1.4.0 installed: https://bun.sh/

## Installation

```bash
git clone https://github.com/kindalus/antbox.git
cd antbox
```

## Configuration

Antbox uses a central configuration directory. By default, it manages its configuration in
`$HOME/.config/antbox` (or `%USERPROFILE%\.config\antbox` on Windows).

When you start Antbox for the first time, it automatically creates this directory, generates
cryptographic keys (`antbox.key`, `antbox.jwks`, and `antbox-private.jwk`), creates a default
`config.toml` file, and creates `tenants.d/tenant.toml.sample`. The generated `config.toml` contains
a random `rootPasswd`. Read it there before logging in. New config files, symmetric keys, and
private keys allow only their owner to read and write them on Unix.

You can override the configuration directory using `--config-dir` (`-c`). Persistent data defaults
to `$HOME/.local/share/antbox` and can be overridden with `--data-dir` (`-d`). The `--demo` and
`--sandbox` modes isolate both configuration and data under their project directories.

Minimal example (`config.toml`):

```toml
engine = "hono"
port = 7180
logLevel = "info"
rootPasswd = "demo"

[[tenants]]
name = "local"

# Required for every tenant
storage = ["inmem/inmem_storage_provider.ts"]
database = ["sqlite", "local"]

[tenants.limits]
storage = "pay-as-you-go"
tokens = 0
```

Optional external JWT validation (`[externalTokens]` globally, overridable per tenant under
`[tenants.externalTokens]` or `[externalTokens]` in `tenants.d/<name>.toml`):

```toml
[externalTokens]
issuers = ["lightray"]
audiences = ["antbox"]
requireTenantClaim = false
```

Notes:

- `storage` and `database` are required for every tenant. `database` is
  `["postgres", "<connection string>"]`, `["sqlite", "<folder>"]`, `["mongodb", "<url>", "<dbname>"]`,
  or `["inmem"]`; nodes, configuration, and events all use that backend. See `docs/adapters.md`.
- The `repository`, `configurationRepository`, and `eventStoreRepository` keys are no longer
  accepted. See "Migrating from separate repository entries" in `docs/adapters.md` for the
  replacement and the SQLite file moves (`<folder>/repository/nodes.db` becomes
  `<folder>/nodes.db`, and likewise `config/config.db` and `events/events.db`).
- `limits` is required for every tenant.
- `rootPasswd`, `key`, and `jwks` can be defined globally and inherited by tenants, or overridden
  per tenant.
- Every tenant must resolve a nonempty `rootPasswd`. Existing configurations that omit it must add
  one before upgrading. The `demo` password in this example is for local use.
- If `key` and `jwks` are not provided anywhere, the server will default to loading them from the
  configuration directory or generate them if they don't exist.
- Relative flat-file storage and SQLite paths resolve against `dataDir`; absolute paths are preserved.
- Relative data paths containing a `..` segment are rejected.
- Relative keys, JWKS, skills, S3 configuration, and Google credentials resolve against `configDir`.
- When AI is disabled, `limits.tokens` must be `0`.
- When AI is enabled, `limits.tokens` must be greater than `0` or `"pay-as-you-go"`.
- Finite storage limits serialize uploads and file replacements within each tenant's server process,
  including the quota check and persistence. Pay-as-you-go uploads remain concurrent. Multiple
  server processes sharing one tenant's repository and storage need an external coordination
  mechanism to enforce the same quota across processes.

For larger installations, place one tenant in each `<config-dir>/tenants.d/<name>.toml` file:

```toml
name = "company-a"
storage = ["inmem/inmem_storage_provider.ts"]
database = ["sqlite", "company-a"]

[limits]
storage = "pay-as-you-go"
tokens = 0
```

The file contains a tenant directly, so its tables are `[limits]` and `[ai]`, not `[tenants.limits]`
and `[tenants.ai]`. Antbox reads only regular `.toml` files. The filename must match `name`, and
tenant files override inline tenants with the same name. Path resolution follows the same
`dataDir`/`configDir` rules as inline tenants.

## Start the Server

Recommended:

```bash
./start_server.sh --config-dir /path/to/your/config --data-dir /path/to/your/data
```

Or run directly:

```bash
bun --no-env-file main.ts \
  --config-dir /path/to/your/config --data-dir /path/to/your/data
```

You should see:

```
WebDAV path cache cleanup started
Antbox Server v2.0.0 (hono) started successfully on http://localhost:7180
- http://localhost:7180/v2 for REST API
- http://localhost:7180/mcp for MCP
- http://localhost:7180/webdav for WebDAV
```

## Upgrading from Deno

Earlier versions ran on Deno with Oak. The current version runs on Bun with Hono. What changes:

- `engine = "oak"` in `config.toml` still works. Antbox logs a warning and serves it with `hono`.
  Change the value to `"hono"` to silence it.
- Configuration, data and SQLite files need no migration.
- `OTEL_DENO` is gone. Set `OTEL_EXPORTER_OTLP_ENDPOINT` and the standard `OTEL_*` variables. See
  `docs/observability.md`.
- The server starts with `--no-env-file`, so a `.env` file is not loaded automatically. Export the
  variables in the shell or in your service manager.
- The `deno` field of the admin endpoint is replaced by `runtime`.
- External adapters cannot use project aliases. They must import Antbox code with relative or
  absolute paths.
- Adapters such as `OCRProvider` implementations are unchanged by this migration.
- Bun drops requests with an unknown HTTP method (for example `FOO`) instead of answering 501.
- A multipart file part declared as `text/plain; charset=utf-8` is now accepted. Deno rejected it
  with 400.
- Bun has no permission flags. Dynamic features can spawn processes, so run Antbox in a container.
  See `docs/security-runtime.md`.

## Authentication (Quick Login)

Root login expects the SHA-256 hash of the root password (`rootPasswd` in config). The commands
below use the example password; replace `demo` with your configured password.

Linux:

```bash
curl -X POST http://localhost:7180/v2/login/root \
  -H "Content-Type: text/plain" \
  -d "$(echo -n 'demo' | sha256sum | cut -d' ' -f1)"
```

macOS:

```bash
curl -X POST http://localhost:7180/v2/login/root \
  -H "Content-Type: text/plain" \
  -d "$(echo -n 'demo' | shasum -a 256 | cut -d' ' -f1)"
```

Response:

```json
{
	"jwt": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```

Note: the server sets a `Secure` cookie, which browsers do not send over plain HTTP. For local
browser testing, use the Bearer token or run behind HTTPS.

## Basic API Usage

```bash
# Create a folder
curl -X POST http://localhost:7180/v2/nodes \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $JWT" \
  -d '{
    "title": "My Folder",
    "mimetype": "application/vnd.antbox.folder",
    "parent": "--root--"
  }'
```

```bash
# List nodes in root
curl "http://localhost:7180/v2/nodes?parent=--root--" \
  -H "Authorization: Bearer $JWT"
```

## Upgrading an existing installation

- Set a nonblank `rootPasswd` globally or for each tenant before starting the updated server.
- Log in again for root sessions. External JWTs require `exp`, and cross-origin browser clients must
  send an explicit Authorization header. See [authentication](./authentication.md).
- Recreate persisted API-key agent sessions created without credential-specific ownership. See
  [agent sessions](./ai-agents.md).
- Implement atomic `NodeRepository.touch(uuid)` in custom node adapters before loading them. It must
  update only `modifiedTime` and return an error for a missing node. See
  [repository consistency](./architecture.md#consistency-boundaries).
- Folder permission updates require existing Write access to both the folder and its parent. Review
  clients that previously relied only on parent Write; see
  [folder fields](./nodes-and-aspects.md#folder-fields).
- Back up existing data and review
  [repository data compatibility](./adapters.md#existing-repository-data), particularly PostgreSQL
  JSON values and duplicate MongoDB UUIDs. Stricter node and
  aspect validation can also expose malformed historical records; repairs are not applied
  automatically.
- Review the remaining [dependency advisories](./dependency-audit.md) and
  [consistency and execution limits](./architecture.md#consistency-boundaries) before deployment.

## Next Steps

- Complete upload/search walkthrough: `docs/tutorial-upload-to-search.md`
- Runnable upload/search example: `examples/upload-to-search/upload-to-search.sh`
- Authentication details: `docs/authentication.md`
- Nodes and aspects: `docs/nodes-and-aspects.md`
- Features: `docs/features.md`
- AI agents: `docs/ai-agents.md`
- Workflows: `docs/workflows.md`
- Security administration: `docs/security-administration.md`
- Storage providers: `docs/storage-providers.md`
