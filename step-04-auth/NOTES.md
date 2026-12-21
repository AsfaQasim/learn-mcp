**Live MCP URL:** https://learn-mcp-step-04.asfaqasim145.workers.dev/mcp (Worker `learn-mcp-step-04`, version `57467b73-0fd2-4105-8c9f-4b9fa6e3ba88`, deployed 2026-12-21)

Live smoke test, 2026-12-21: 36 of 36 checks pass. Older results below were recorded on earlier versions.

# Step 04 notes: OAuth with Better Auth and D1, companies and roles

**Done when:** _PENDING (learner): one sentence, in my own words._

## What this step adds

The notes server from step 3, now behind OAuth sign-in. Better Auth runs inside the same Worker as the one authorization server. D1 holds the auth data only. Every user belongs to a company (tenant) with a role, `admin` or `member`, and their first sign-up creates a personal company. Notes stay in Workers KV under `org:<orgId>:user:<userId>:note:<noteId>`, so each user sees only their own notes in the company they chose. A fifth tool, `list_company_members`, is for admins only.

| Piece | Where |
| --- | --- |
| Routing: `/mcp`, `/api/auth/*`, `/.well-known/*`, the sign-in pages | `src/app.ts` |
| Better Auth config: `mcp()`, `cimd()`, `jwt()`, `organization()`, personal company | `src/auth.ts` |
| Who is calling: verified claims plus a D1 membership lookup on every request | `src/identity.ts` |
| CIMD fetch transport with the SSRF and redirect rules | `src/cimd-fetch.ts` |
| Sign-in, company choice and consent pages (plain HTML) | `src/pages.ts` |
| Notes in KV, scoped by caller | `src/notes.ts`, `src/resources.ts` |
| Admin-only member list | `src/members.ts`, `src/server.ts` |
| D1 schema (Better Auth CLI output, plus one unique index) | `migrations/` |
| Schema CLI config (Node only, in-memory SQLite) | `auth.cli.ts` |

## Better Auth architecture

- `mcp()` from `@better-auth/mcp` **is** the OAuth 2.1 server (authorize, token, consent, metadata). It is built on `oauthProvider()`, so `oauthProvider()` is not added a second time.
- `cimd()` from `@better-auth/cimd` accepts Client ID Metadata Documents (`metadataProfile: "mcp-2026-07-28"`). Its Node transport pins DNS with Node APIs that Workers lack, so the Worker supplies its own transport (`src/cimd-fetch.ts`).
- Dynamic Client Registration stays on (`allowDynamicClientRegistration` plus `allowUnauthenticatedClientRegistration`) only as the fallback the 2026-07-28 spec still allows. PKCE stays required for every public client.
- `jwt()` supplies the EdDSA signing keys (stored in D1, encrypted with `BETTER_AUTH_SECRET`). Its `/token` route is disabled, and `disableSettingJwtHeader` is set, so no session JWT exists beside the OAuth access tokens. Its `signJWT` endpoint is server-only, and a test checks that no HTTP path can mint a token.
- `organization()` gives companies, members and roles: `creatorRole: "admin"`, only `admin` and `member` roles, `allowUserToCreateOrganization: false` (companies are created *for* users), `disableOrganizationDeletion: true`.
- Versions: `better-auth`, `@better-auth/mcp`, `@better-auth/cimd`, `@better-auth/oauth-provider` and `@better-auth/core` 1.7.29, `better-call` 1.4.6 (the peer range is `~1.4.5`), all pinned. One Zod copy in the Worker bundle (4.6.7), so no `ZodLazy` error.
- **A fresh Better Auth instance for every request.** This was a real bug found over HTTP, not in Vitest: `betterAuth()` starts an initialisation promise when it is built. With one shared instance, `wrangler dev`'s internal `/cdn-cgi/ProxyWorker/play` request built it and ended without waiting, and every later request failed with *"This promise was created by a request that has since ended"* (Workers' cross-request promise rule). In production the first request could just as well be `/` or a favicon. Building the instance per request, as Better Auth advises for Workers, fixed it (`resourceSeedScope: "process"` keeps the resource row from being re-seeded each time).

## D1: auth data only

D1 database `learn-mcp-step-04-auth`, binding `AUTH_DB`. The schema was generated, not written by hand, after all plugins were configured:

```bash
npx auth@1.7.29 generate --config auth.cli.ts --output migrations/0001_better_auth.sql --yes
```

`auth.cli.ts` gives the CLI the same `createAuth()` with an empty in-memory `node:sqlite` database, because the D1 binding does not exist in Node. The result has 16 tables: `user`, `session`, `account`, `verification`, `jwks`, `organization`, `member`, `invitation` and the OAuth tables (`oauthClient`, `oauthResource`, `oauthClientResource`, `oauthAccessToken`, `oauthRefreshToken`, `oauthConsent`, `oauthClientAssertion`). `0002_member_unique.sql` adds a unique `(organizationId, userId)` index: D1 has no interactive transactions, so this index is what stops two racing first sign-ins from creating two memberships.

```bash
npm run db:migrate:local    # wrangler d1 migrations apply learn-mcp-step-04-auth --local
npm run db:migrate:remote   # same, --remote (only after approval)
```

## KV: notes

Namespace `learn-mcp-step-04-notes`, binding `NOTES`, separate from step 3's. Keys are `org:<orgId>:user:<userId>:note:<noteId>`, built by `identityKey()` from the verified caller, never from tool input. Every list reads only the caller's prefix. The notes of the public step 3 server were not copied over: the synthetic notes here start empty.

## The OAuth flow

1. The client calls `/mcp` without a token. The server answers **401** with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`.
2. The client reads the protected-resource metadata (`resource` = `<origin>/mcp`, `authorization_servers` = `<origin>/api/auth`), then the authorization-server metadata at `/.well-known/oauth-authorization-server/api/auth`. It advertises `code_challenge_methods_supported: ["S256"]`, `client_id_metadata_document_supported: true` and a `registration_endpoint`.
3. The client identifies itself: a CIMD URL as `client_id`, or a client registered through DCR.
4. `GET /api/auth/oauth2/authorize` with PKCE and `resource=<origin>/mcp` sends the browser to `/sign-in` with a **signed** copy of the request. Each page posts it back as `oauth_query`; a changed or expired query is refused (`invalid_signature`).
5. The user signs in or creates an account. If they belong to more than one company, `/select-company` asks which one this connection is for. Then they allow or deny on `/consent`.
6. The client exchanges the code at `/oauth2/token` with its PKCE verifier and gets a JWT access token whose `aud` includes `<origin>/mcp`, with `sub` (user), `azp` (client) and `org_id` (the chosen company).

How the company gets into the token: the post-login step's `consentReferenceId` returns the session's active company after checking the membership, and `customAccessTokenClaims` copies that reference into `org_id`. Refreshed tokens keep the same reference.

## Authentication and authorization

- **Authentication** (who): `requireMcpAuth` from `@better-auth/mcp` checks the token's signature against the server's own keys, the issuer, the audience (this `/mcp`), the expiry and that `azp` is present. Decoding alone is never trusted.
- **Identity** (`src/identity.ts`): `userId` = `sub` and `orgId` = `org_id` from the verified token, then the role is read from the D1 `member` table **on every request**. No membership means 403. A token without `org_id` means 401, so the client signs in again. The identity reaches tools, resources and the prompt only through `AsyncLocalStorage`, never through an argument, header or query string.
- **Authorization** (what): `list_company_members` checks `role === "admin"` inside the handler on every call. Members get `Forbidden (403): only company admins can list members.` Hiding the tool would not be enough, because anyone can call a tool by name.
- **Scoping** (which records): every note key starts with the caller's company and user.

How someone becomes a member or admin: the first sign-up creates a personal company with the user as its admin. An admin invites a person by email (Better Auth's `organization/invite-member`), the person signs in and accepts (`organization/accept-invitation`), and joins as `member`. An admin can change a member's role (`organization/update-member-role`) or remove them (`organization/remove-member`). Better Auth checks the caller's own role for each of these, so a member cannot promote themselves, and nobody can act in a company they don't belong to (both tested).

## Tenant and user isolation

| Path | Protection | Test |
| --- | --- | --- |
| `get_note` / `delete_note` with another user's exact ID | key built from the caller, so it reads as "not found", same as a missing note | auth.spec 10-13, smoke |
| Same company, other user | the key includes the user, not only the company | auth.spec 14, smoke |
| `resources/list`, `resources/read` of a guessed `note://` URI | same scoped helpers; a guessed URI gives `-32602` not found | auth.spec 15, smoke |
| Pagination cursor taken from another user | cursor tagged with a hash of the caller's scope; refused | auth.spec 20 |
| `userId` / `orgId` in tool arguments, headers or query | ignored: not in any schema, never read | auth.spec 19 |
| `list_company_members` with an `orgId` argument | no input field; the company comes only from the token | auth.spec 16-17 |
| List-changed notifications | one MCP handler per caller (`org:<orgId>:user:<userId>`) in a per-isolate cache of 500, so a notification reaches only that caller's own listen streams | auth.spec notifications test, with a mutation check (below) |
| Prompt | carries no note data; the model gathers notes with the caller's own tools | prompts.spec |

Notification isolation, and why it is built this way: the SDK's handler sends `notifications/resources/list_changed` to every open listen stream on that handler. With one shared handler, user A saving a note would ping user B in any company. I first tried a custom event bus, but `agents` 0.35 refuses `createMcpHandler`'s `bus` option at runtime (*'createMcpHandler option "bus" is not exposed by the Agents SDK'*), so each caller gets their own handler instead. **Mutation check:** with the handler temporarily shared, the test failed because Bob's stream received Alice's notification; restored, it passes.

## Client registration: CIMD and DCR

- CIMD transport (`src/cimd-fetch.ts`): only `https://` on the default port, no credentials in the URL, no IP literals, no `localhost` or internal-looking names; `redirect: "manual"`, and **301, 302, 303, 307 and 308 are refused** while **304 Not Modified passes through** (Better Auth revalidates a cached document with `If-None-Match`). The plugin enforces the timeout, the size limit and the document checks. Tests: each redirect status, 304, 200, nine unsafe URLs, and a complete OAuth flow for a CIMD client.
- The server logs which method a client used: `{"event":"oauth_authorize","method":"cimd","clientIdUrl":...}` or `"method":"registered_client_id"`, and `{"event":"oauth_client_registration","method":"dcr"}`.
- **Observed live so far:** the smoke script registered through DCR (`oauth_client_registration` `dcr`, then `oauth_authorize` `registered_client_id`), as expected for a script with no metadata URL.
- **What Claude and ChatGPT actually used: both CIMD, no DCR.** Read on 2026-12-07 from the live D1 `oauthClient` table (read-only query, no secret columns):

  | Client | `client_id` (metadata document URL) | Redirect URI | First seen (UTC) |
  | --- | --- | --- | --- |
  | ChatGPT | `https://chatgpt.com/oauth/client.json` | `https://chatgpt.com/connector_platform_oauth_redirect` | 2026-12-07 07:29:03 |
  | Claude | `https://claude.ai/oauth/mcp-oauth-client-metadata` | `https://claude.ai/api/mcp/auth_callback` | 2026-12-07 07:29:33 |

  So DCR was used only by the smoke script. Since both clients use CIMD, turning DCR off would now close limitation 2 below (not done in this step).

## Security review

| Area | Finding |
| --- | --- |
| Token verification | Signature (server's own JWKS), issuer, audience = this `/mcp`, expiry and `azp`, by `requireMcpAuth`. Tested: garbage token, foreign-key token, expired, wrong audience, missing company claim. |
| PKCE | Required (S256 only advertised); public clients cannot skip it. |
| Redirect URIs | Exact match to the registered or CIMD-declared URIs; web clients need `https` (registration of an `http://127.0.0.1` URI was refused). |
| Trusted origins, CSRF | `trustedOrigins` is only this Worker's origin; Better Auth checks Origin on cookie-carrying POSTs. The OAuth query is HMAC-signed and expires. |
| Cookies | Better Auth defaults: HttpOnly, SameSite=Lax, Secure on HTTPS. |
| Pages | Strict CSP with a per-response nonce, `frame-ancestors 'none'` and `X-Frame-Options: DENY` (no clickjacking of the consent page), `no-store`, user and client text set with `textContent` only. |
| CORS | No CORS headers on the auth routes (clients call them server-side); the MCP handler keeps the step 3 Host and Origin checks. |
| Rate limiting | Switched on explicitly (Better Auth only enables it when `NODE_ENV=production`), keyed by `cf-connecting-ip`; sign-in and sign-up allow 3 tries per 10 s per IP. |
| Roles | Only `admin` and `member`; role read from D1 per request; self-promotion refused; company deletion disabled. |
| Cross-tenant and cross-user | See the isolation table. |
| Untrusted notes | Note text and member names stay fenced as data in tool results (step 2/3 rule). |
| Secrets and logs | `BETTER_AUTH_SECRET` only in `.dev.vars` (git-ignored) and Wrangler secrets. Logs carry events, never tokens, cookies or passwords; a test captures all console output during sign-in failures and bad tokens and checks for the secret, the token, the password and the session cookie. |

Known limitations (honest, not fixed in this step):

1. **Email addresses are not verified** (no email is sent). Someone could register a colleague's address first and accept an invitation meant for them. Before real use: send verification email and set `requireEmailVerificationOnInvitation: true`.
2. **Open DCR**: anyone can register a client (rows in D1). The spec allows it as a fallback; rate limiting slows abuse. Turning DCR off once both clients are confirmed on CIMD would remove it.
3. **Rate-limit counters live in each isolate's memory**, so they slow guessing but are not a global limit.
4. **Notifications stay per isolate** (the step 3 limitation): a listener on another copy of the Worker misses the hint; `resources/list` always reads KV.
5. **Password hashing cost on the Free plan.** The Free plan allows 10 ms CPU per HTTP request, and Cloudflare's limits page says each isolate has "some built-in flexibility" for a Worker that runs over it infrequently, but terminates it (error 1102) if it hits the limit consistently. Measured with `wrangler tail` on the live server (113 requests): `sign-up/email` 6 requests, 103 to 148 ms CPU (median 113 ms); `sign-in/email` 2 requests, 103 ms; every one with outcome `ok`. `/mcp` requests: median 7 ms, max 30 ms; other routes median 16 ms, max 40 ms. The cost is Better Auth's default scrypt password hash, which only runs on sign-in and sign-up, a few times per user. It works today, but it relies on that flexibility, so heavy sign-in traffic could see 1102 errors. Not changed in this step: the hashing strategy stays as it is unless I approve a change, and the fix for a real client is the Workers Paid plan (higher CPU limit) or SSO, not a weaker hash.
6. Open sign-up: any synthetic account can be created. Fine for the bootcamp, not for a client.

This server passed the bootcamp's tests; that does not make it production-secure.

## SSO and Enterprise-Managed Authorization (explained, not built)

- **SSO** (Better Auth's `@better-auth/sso` plugin, OIDC or SAML): a company links its identity provider (Okta, Entra ID) to its organization, and its staff sign in on `/sign-in` with their company account instead of a password. It proves *who* they are. The OAuth flow to Claude or ChatGPT is unchanged, and this server still decides what they may do (membership and role from D1). Optional in this step, so not built.
- **Enterprise-Managed Authorization** (MCP extension): the company's identity provider decides which employees may use the connector. The AI app gets an ID-JAG (an identity assertion JWT grant) from the IdP and our authorization server trades it for its own access token, with no consent screen. To accept one, the server would verify it against the IdP's published keys, issuer, audience and expiry, map its subject (and email for existing accounts) to a user and company, then issue our normal token. I did not find an ID-JAG grant in Better Auth 1.7.29's `mcp()` / `oauthProvider()` options, so nothing was built.

## Tests

Automated (Vitest in workerd, local D1 and KV, `npm test`): **140 passed** across 9 files on 2026-12-07, and `npm run typecheck` clean.

- Every test signs a brand-new user up through the **real** OAuth flow (`test/oauth-flow.ts`: DCR, authorize with PKCE, sign-in page, consent, token exchange). Tests that build a server directly with `createServer` (broken KV, fixed clock, failing notifier) are unit tests below the auth layer and use a fixed identity; they say so.
- `test/auth.spec.ts` (31 tests) covers the 22 required cases: 401 and its challenge, both metadata documents, invalid, foreign-key, expired and wrong-audience tokens, token claims, personal company and no duplicates (including 5 concurrent provisioning calls), own notes, another user's note by exact ID (read and delete), another company, same company, resources, members refused, admin sees only their company, promotion, demotion and removal on the next request with the same token, spoofed identity, cursors, no secrets in errors or logs, step 3 features behind sign-in, plus no token-minting route, no company deletion, notification isolation and CIMD.
- The 109 step 3 tests still pass, now with real tokens.

Local, over real HTTP (`npm run dev`, then `npm run smoke -- http://localhost:8787`): **29/29 PASS** on 2026-12-07, including Alice inviting Bob, Bob choosing her company on `/select-company`, being refused the admin tool, and being refused with 403 after removal.

Local MCP Inspector CLI 2.17.0 with a real token from `scripts/get-token.ts` (written to a file, never shown): `tools/list` (5 tools), `create_note`, `list_company_members` (total 1). Without a token the Inspector starts its own OAuth flow, which shows discovery works.

Live, against https://learn-mcp-step-04.asfaqasim145.workers.dev on 2026-12-07:

- **Smoke test: 36/36 PASS** (`npm run smoke -- https://learn-mcp-step-04.asfaqasim145.workers.dev`). The 29 local checks plus, with Bob's same token: promoted to admin (can list members), demoted (refused again), cannot promote himself (403), and notification isolation (Bob's listen stream was acknowledged and received nothing while Alice saved a note; Alice's own stream received her `list_changed`).
- **MCP Inspector CLI** with a real token (written to a file, deleted after): `tools/list` 5 tools, `prompts/list` shows `summarize_notes`, `create_note` saved a note, `list_company_members` total 1 (the caller, admin). Without a token `/mcp` answers 401. Strict lint: 0 errors, 2 warnings, both a nullable output field written as `type: ["string","null"]` (`list_notes.nextCursor`, `delete_note.account`), carried over from steps 2 and 3; legal JSON Schema, left as is.
- **Logs:** 113 requests, 111 `ok` and 2 `canceled` (the two listen streams the smoke script closed itself).
- **Steps 01 to 03 unchanged:** each `/mcp` still answers `tools/list` with 200, and their live versions are still the earlier ones (01 `1c889243`, 02 `d9071f6f`, 03 `b9ba9ee4`). Step 4 has its own KV namespace (`03f42d4d29ae42dd8753c6cd12164d62`) and D1 database (`c54327d4-52da-4f0a-8899-4a6473e4bdf7`, 16 tables, migrations applied remotely); nothing of steps 1 to 3 was reused.

## Claude and ChatGPT

_PENDING (learner): connector name "Stockroom Secure Notes — Step 04", sign-in, the prompts I typed and what each client did, which registration method the logs showed, with `claude.png` and `chatgpt.png` (cropped) in this folder._

## Local development and deployment

```bash
cd step-04-auth
npm ci
cp .dev.vars.example .dev.vars        # then put a fresh random BETTER_AUTH_SECRET in it
npm run db:migrate:local
npm run dev                           # http://localhost:8787/mcp
npm run typecheck && npm test
npm run smoke -- http://localhost:8787
```

Configuration names (no values here): `BETTER_AUTH_URL` (var in `wrangler.jsonc`, overridden in `.dev.vars` locally), `BETTER_AUTH_SECRET` (secret: `.dev.vars` locally, `npx wrangler secret put BETTER_AUTH_SECRET` in production), bindings `AUTH_DB` (D1 `learn-mcp-step-04-auth`) and `NOTES` (KV `learn-mcp-step-04-notes`).

## Workflow deviations

- I use the Git CLI instead of GitHub Desktop (disk space), and Claude Code in VS Code instead of a Claude project thread; Claude never commits or pushes.
- Steps 1 to 4 of the README's prompts were done as one approved plan rather than four separate prompts.

## Project defence

_PENDING (learner): link to my recording (up to five minutes), accessible without signing in._

## Practice questions

_PENDING (learner, without AI): `Practice: 1 ?, 2 ?, 3 ?, 4 ?, 5 ?, 6 ?, 7 ?, 8 ?, 9 ?, 10 ?`_

## Reflection

_PENDING (learner), three lines in my own words:_

- **What I learned:**
- **What was hard and how I got past it:**
- **What I will learn next on my own:**
