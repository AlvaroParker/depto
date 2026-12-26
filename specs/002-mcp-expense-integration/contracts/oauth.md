# OAuth and Discovery Contract

Canonical issuer and resource are the normalized `APP_BASE_URL` origin.

## Discovery

- `GET /.well-known/oauth-protected-resource`
- `GET /.well-known/oauth-protected-resource/mcp`

Returns `resource`, `authorization_servers`, `scopes_supported`, and bearer-token transport methods.

- `GET /.well-known/oauth-authorization-server`

Returns issuer, authorization/token/registration/revocation endpoints, supported scopes, `code` response type, authorization-code and refresh grant types, `S256`, and supported token endpoint authentication methods.

## Dynamic registration

`bills:read`, `bills:observe`, `reimbursements:preview`, `settlements:read`, `statements:read` and `budgets:read` are
advertised separately and each must be requested explicitly at registration and authorization.
Without a scope list, registration allows requests for
`expenses:read expenses:write reimbursements:write offline_access drafts:read drafts:write`, and later
scopes are never added to that list. Omitted authorization scope still means `expenses:read`. A client
registered without `expenses:read` must therefore specify its scopes to authorize.

Each of the six covers a single MCP tool. No other scope implies any of them, they do not imply each
other, and none works on the REST API. Reading and reviewing bill notices, and proposing or accepting
agreements, require a browser session in the selected household.

`budgets:read` covers `get_monthly_budget` only, including the person’s private limits in the
granted household. A refresh cannot add this permission. Clients registered without it must
register again and obtain fresh consent.

`POST /oauth/register` accepts RFC 7591 client metadata:

```json
{
	"client_name": "Expense Assistant",
	"redirect_uris": ["https://client.example/callback"],
	"grant_types": ["authorization_code", "refresh_token"],
	"response_types": ["code"],
	"token_endpoint_auth_method": "none"
}
```

Returns `201` with a generated `client_id`, normalized metadata, and a one-time `client_secret` only for `client_secret_post`. Validation errors use OAuth registration error fields. The endpoint is rate-limited.

## Authorization

`GET /oauth/authorize` requires `response_type=code`, `client_id`, exact `redirect_uri`, non-empty `state`, supported `scope`, exact `resource`, `code_challenge`, and `code_challenge_method=S256`.

An unauthenticated browser is redirected through Auth.js sign-in and returns to the original request. A participant-linked regular user sees Spanish consent. Approval posts server-controlled request fields and a CSRF token, creates/replaces the grant, issues a five-minute code, and redirects with `code` and the original `state`. Denial redirects with `error=access_denied` and `state`. Invalid redirect/client requests are rendered locally and never redirected.

## Scopes

| Scope                    | Allows                                                                          |
| ------------------------ | ------------------------------------------------------------------------------- |
| `expenses:read`          | Read expenses, balances, reports, saved splits and their private files          |
| `expenses:write`         | Create, edit and delete expenses                                                |
| `reimbursements:write`   | Record the person's own payments                                                |
| `offline_access`         | Receive a rotating refresh token                                                |
| `drafts:read`            | Read the person's own drafts and those shared in the household                  |
| `drafts:write`           | Create, edit, share and discard those drafts                                    |
| `bills:read`             | List the household's bills of a month with `list_household_bills`               |
| `bills:observe`          | Submit bill notices for review with `record_bill_observation`                   |
| `reimbursements:preview` | Calculate what a payment by the person would cover with `preview_reimbursement` |
| `settlements:read`       | Read household debts and suggested agreements with `get_settlement_plan`        |
| `statements:read`        | Read the person's own statements with `get_monthly_statement`                   |

### Draft permissions

A private draft is visible only to its author, so no earlier consent covers it.

- Every draft change returns its contents. Request `drafts:read` together with `drafts:write` at
  registration, authorization and refresh. Asking for write alone returns `invalid_scope`.
  Read alone is valid. Depto never adds access to private drafts on behalf of the client.
- Existing grants, access tokens and refresh tokens keep exactly their scopes. A refresh never adds
  `drafts:read` or `drafts:write`.
- Only a new consent grants them. The consent screen names them and says that private drafts are
  included. That consent replaces the earlier one for the same client ID, person and household.
  The client must request every scope it still needs. MCP and REST challenges include the prior
  consent. A fresh registration has a different client ID even if its name is identical. Previous
  connections remain active until revoked or expired. Disconnect each unwanted grant in Settings.
- A client registered for all four earlier scopes may request the draft scopes without registering
  again. Those registrations mean "everything Depto supports", and the person still decides. A client
  registered for a narrower set must register again to request permissions outside that set.
- Publishing also needs `expenses:write`. Draft permissions alone cannot change a balance.
- The REST draft routes accept browser sessions only. Bearer tokens reach drafts through MCP.

## Token endpoint

`POST /oauth/token` consumes `application/x-www-form-urlencoded`.

Authorization-code grant requires `grant_type=authorization_code`, `code`, `client_id`, exact `redirect_uri`, `code_verifier`, and exact `resource`. It atomically consumes the code after client authentication and PKCE verification.

Refresh grant requires `grant_type=refresh_token`, `refresh_token`, `client_id`, and exact `resource`. It rotates the refresh token and revokes the family on predecessor reuse.

Successful response:

```json
{
	"access_token": "opaque",
	"token_type": "Bearer",
	"expires_in": 3600,
	"scope": "expenses:read offline_access",
	"refresh_token": "opaque"
}
```

Code consumption and credential issuance are one conditional D1 transaction. Codes remain redeemable after a rolled-back issuance failure. Concurrent redemption succeeds once. Requested refresh scopes may narrow the original grant, never expand it. Registration stores allowed scopes and enforces allowed grant types. Existing registrations retain the previous supported-scope set after migration.

OAuth errors use `invalid_request`, `invalid_client`, `invalid_grant`, `invalid_scope`, `unauthorized_client`, or `unsupported_grant_type`, include `Cache-Control: no-store`, and never echo credentials. Temporary storage failures return `503 temporarily_unavailable` with `Retry-After`; they do not count as invalid credentials. Errors include `request_id` and `X-Request-Id` for safe structured-log correlation. Rate limits increment atomically under concurrency; blocked attempts return `429` with `Retry-After`.

## Revocation

`POST /oauth/revoke` accepts `token`, optional `token_type_hint`, and client authentication. It returns `200` for successful revocation or an unknown token, rejects invalid clients, and returns `503` on storage failure; known refresh tokens revoke their family, while access tokens are individually revoked.

## Connected applications

The signed-in user can list their unrevoked connections with `GET /api/oauth/grants`. Each entry includes the grant ID, household, client name, public registration ID (`clientId`), scopes, `createdAt`, `lastUsedAt`, `accessExpiresAt`, `refreshExpiresAt`, `refreshReuseDetected` and `status` (`active`, `refreshable`, `awaiting_exchange` or `expired`). Use the same public registration ID on the consent and disconnect screens to distinguish applications with the same name.

Only the owner may call `DELETE /api/oauth/grants/{id}`. It revokes that grant, its codes and all its access and refresh tokens, then returns `204`. Both endpoints require a website session. Reload the connection list after success, a missing grant or an uncertain response. A new connection to the same application has its own grant ID and requires a separate decision.

## Bearer challenge

Protected endpoints return `401` with:

```text
WWW-Authenticate: Bearer resource_metadata="{origin}/.well-known/oauth-protected-resource"
```

Scope failures return `403` and may add `error="insufficient_scope"` and `scope="..."`.

## Retention

Daily Workers maintenance removes codes and access tokens seven days after expiry, stale rate-limit rows and abandoned idempotency reservations after seven days, and unconsented clients after thirty days. Refresh predecessors are retained while any family member is live; entire families are removed thirty days after their last expiry. Completed expense idempotency records and consent history remain. Maintenance never calls external services and logs only aggregate counts or a fixed failure event.
