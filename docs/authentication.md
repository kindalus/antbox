---
name: authentication
description: Authentication methods and usage
---

# Authentication

Antbox supports multiple authentication methods. The server evaluates credentials in a fixed
priority order and falls back to anonymous access when none are provided.

## Priority Order

1. **API Key (header)**: `Authorization: ApiKey <key>`
2. **API Key (query)**: `?api_key=<key>`
3. **Bearer token (header)**: `Authorization: Bearer <jwt>`
4. **Cookie**: `token=<jwt>`
5. **Anonymous** (no credentials)

## Root Login (JWT)

Root login expects the SHA-256 hash of the root password (`rootPasswd` in tenant config or inherited
from global config). Startup requires a nonempty password. Newly generated `config.toml` files
contain a random password. The commands below use the local demo password; replace it with the value
from your configuration.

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

Root JWTs are valid only for the tenant selected at login, including when tenants share a signing
key. Existing root sessions without a tenant audience must log in again after upgrading.

## Cookie Authentication

The server sets an HTTP-only cookie on login:

```
Set-Cookie: token=<jwt>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=14400
```

Notes:

- The cookie is **Secure**, so browsers do not send it over plain HTTP. Use Bearer tokens for local
  HTTP testing or run behind HTTPS.
- `Max-Age` matches the root JWT expiration of 4 hours.
- Cookie authentication accepts same-origin requests. Cross-origin browser clients must send an
  explicit Bearer token or API key.

## API Keys

Use an API key in the Authorization header:

```bash
curl http://localhost:7180/v2/nodes \
  -H "Authorization: ApiKey your-api-key"
```

Fallback query format:

```bash
curl "http://localhost:7180/v2/nodes?api_key=your-api-key"
```

## Multi-Tenancy

Specify the tenant per request:

- **Header**: `X-Tenant: tenant-name`
- **Query**: `?x-tenant=tenant-name`

If omitted, Antbox uses the first tenant in the configuration.

## Endpoints

- **POST** `/v2/challenge` - validate external bearer JWT and check whether a local Antbox user
  exists
- **POST** `/v2/login` - validate external bearer JWT and return `{ email, name, groups }`
- **POST** `/v2/login/root` - root login (returns JWT + cookie)
- **POST** `/v2/login/logout` - clear auth cookie
- **GET** `/v2/login/me` - current user profile (requires auth)

## External Login Flow

For non-root users, Antbox supports an external identity resolution flow.

- both `/v2/challenge` and `/v2/login` require `Authorization: Bearer <jwt>`
- Antbox validates the JWT against the tenant JWKS
- External JWTs must include `exp`. If `email_verified` or `phone_number_verified` is present for
  the selected identity, it must be `true`.
- Antbox resolves the identity using claims in this order:
  1. `email`
  2. `phone_number`
  3. `phone`
- if both `email` and phone are present, `email` wins
- Antbox then looks up the local user and always resolves groups from the Antbox user record, not
  from JWT groups
- The local user must be active. Builtin system identities, including root, cannot use external
  login.
- Phone login requires exactly one matching local user; ambiguous phone numbers are rejected.

`POST /v2/challenge` and `POST /v2/login` share the same error status codes (`403` and `404` are
returned only after the token signature and claims are verified):

- `204` (`POST /v2/challenge`) or `200` (`POST /v2/login`) for a valid token with a matching active
  local user
- `400` when a verified token has no email or phone identity
- `401` when `Authorization` is missing, the token fails signature or claim validation (`exp`,
  `iss`, `aud`, `tenant`, `token_use`), or a phone lookup matches multiple users
- `403` when the matching local user is inactive or is a builtin identity (including `root`)
- `404` when the selected identity has no local user
- `503` (with `Retry-After: 5`) when the tenant's JWKS cannot be fetched (timeout, network error,
  non-200 response, or malformed JWKS)

Other REST endpoints using the authentication middleware continue falling back to anonymous access
when external token verification fails.

`POST /v2/login` returns on `200`:

```json
{
	"email": "john.doe@example.com",
	"name": "John Doe",
	"groups": ["developers", "staff"]
}
```

Subsequent requests must use a JWT signed by a key trusted through the tenant's JWKS. The login
response does not grant signing authority. Antbox resolves groups on every request from the local
Antbox user record.

## External Token Validation

External JWTs are verified against the tenant's JWKS and `exp`. Additional claim checks can be
configured globally in `config.toml` under `[externalTokens]` and overridden per tenant under
`[tenants.externalTokens]` (or `[externalTokens]` in `tenants.d/<name>.toml`):

```toml
[externalTokens]
issuers = ["lightray"]
audiences = ["antbox"]
requireTenantClaim = false
```

- **`issuers`**: when non-empty, `iss` must be one of the listed values. Empty or omitted skips
  issuer checking (current compatibility mode).
- **`audiences`**: when non-empty, `aud` (string or string array) must contain one of the listed
  values. Empty or omitted skips audience checking.
- In a tenant override, an omitted field inherits the server value; an explicit empty array disables
  that check for the tenant.
- **`token_use`**: when present, must be `"access"` (or omitted). ID tokens (`token_use: "id"`) and
  other token types are always rejected.
- **`tenant`**: whenever the token carries a `tenant` claim (even if `requireTenantClaim = false`),
  it is resolved with the same rule as `X-Tenant` (`"default"` maps to the first configured tenant
  when no tenant is named `"default"`) and must match the request's resolved tenant. Setting
  `requireTenantClaim = true` also rejects tokens that omit the `tenant` claim.
- **MCP resource tokens**: any token whose `aud` matches a tenant's configured `mcpOAuth.resource`
  URL is always rejected on the REST API.
- **Startup warning**: when `issuers` or `audiences` is not configured, Antbox logs one warning at
  startup noting that external tokens do not verify issuer or audience.
- Root login (`iss: "urn:antbox"`) and API keys are unaffected by `[externalTokens]`.

## Token Expiration

- Root JWTs expire after 4 hours. External JWTs use their issuer's `exp` claim.
- Antbox does not issue refresh tokens; re-authenticate when a token expires.

## CORS and Credentials

Credentialed cross-origin responses (`Access-Control-Allow-Origin: <origin>` with
`Access-Control-Allow-Credentials: true`) are disabled by default and granted only to origins
explicitly listed in `corsAllowedOrigins` in `config.toml`:

```toml
corsAllowedOrigins = ["https://portal.example.com"]
```

- Each entry must be an `http(s)` origin (`scheme://host[:port]`) with no path, query, fragment, or
  userinfo. Origins are compared in canonical form (lowercase scheme/host, default ports `:80` and
  `:443` stripped).
- **Origin in `corsAllowedOrigins`**: responds with `Access-Control-Allow-Origin: <origin>`,
  `Access-Control-Allow-Credentials: true`, and `Vary: Origin`.
- **Origin outside `corsAllowedOrigins` (including `null` or lookalike subdomains), or no `Origin`
  header**: responds with `Access-Control-Allow-Origin: *` and **without**
  `Access-Control-Allow-Credentials` (browser clients authenticating via `Authorization` headers
  continue to work; cookies are not accepted). Whenever `corsAllowedOrigins` is non-empty,
  `Vary: Origin` is included so caches do not mix origin-dependent responses.
- Both the REST API (`/v2/*`) and WebDAV (`/webdav/*`) share this `corsAllowedOrigins` policy across
  preflight and actual responses (including `401` responses).
- `/mcp` uses its own `mcpAllowedOrigins` check and does not use `corsAllowedOrigins`;
  `/.well-known/oauth-protected-resource*` keeps `Access-Control-Allow-Origin: *`.

Cross-origin clients authenticate with an explicit `Authorization` header. Browser requests marked
`Sec-Fetch-Site: same-site` or `cross-site` cannot use cookies. `same-origin` requests work behind
TLS termination proxies; proxies must preserve this browser header. When it is absent, cookies
require an absent `Origin` header or an origin matching the API request URL.
