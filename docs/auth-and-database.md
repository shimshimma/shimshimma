# Authentication, Authorization & Database Schema

Shim Shimma separates authentication (**who you are** via Amazon Cognito) from authorization (**what you can run** in Postgres). No OAuth role, origin, or protected-shim lists are hardcoded in application code.

> Back to [README](../README.md) · Related: [Architecture](./architecture.md) · [Deploy on Amplify](./deploy-amplify.md) · [Local Development](./local-development.md) · [Coding Practices](./coding-practices.md)

## Studio UI & Server Actions

Files: `src/middleware.ts`, `src/core/operator-auth.ts`, `src/app/api/auth/cognito/login/route.ts`, `src/app/api/mcp/oauth/cognito/callback/route.ts`, `src/app/actions/shared.ts`, `src/core/workspace-status.ts`.

- **Cognito-default operator sign-in:** Studio "Sign in to manage" uses **Amazon Cognito OAuth 2.1 + PKCE (`S256`)** via `GET /api/auth/cognito/login` and verifies `role === "admin"` against Postgres (`resolvePrincipalFromDbRules`) before issuing the signed HttpOnly cookie `shimshimma_session` (`cog.<exp>.<user>.<sig>`). Use `OPERATOR_SESSION_SECRET` (or fall back to `MCP_OAUTH_SECRET`) to sign session cookies.
- **Opt-in password / Basic Auth fallback:** Password login and HTTP Basic Auth are **disabled and hidden by default**. Opt in only by setting both `OPERATOR_PASSWORD_AUTH_ENABLED=true` and `OPERATOR_AUTH_PASSWORD`. API routes only send `WWW-Authenticate: Basic` when password auth is explicitly enabled.
- **Read-only guest mode:** When Cognito, opt-in password auth, or `REQUIRE_OPERATOR_AUTH=true` is configured, `/` renders in read-only guest mode with OAuth principals, clients, settings, and secrets redacted by `src/core/workspace-status.ts`.
- Amplify employee-only OIDC (`x-amzn-oidc-identity` / `x-amzn-oidc-data`) is also accepted in production unless `TRUST_AMPLIFY_OIDC_HEADERS=false`.
- `LOCK_PUBLIC_READ=true` turns `/` into a hard auth wall in `src/middleware.ts` (redirects HTML browsers to Cognito login when Cognito is configured, or sends `401`).
- `MAINTENANCE_MODE=true` returns HTTP `503` across UI, `/api/*`, and `/health`.
- Every mutating Server Action must wrap its work in `authorizeAction(...)` (`src/app/actions/shared.ts`).

## Single-URL `/api/mcp` Step-Up Auth

Files: `src/mcp/auth.ts`, `src/aws/cognito.ts`, `src/mcp/policy.ts`, `src/mcp/permissions-store.ts`.

- **Cognito = AuthN only; Postgres = AuthZ.** Cognito Hosted UI + RS256 JWKS verifies who the caller is; Postgres decides what they can run.
- **Zero hardcoded OAuth lists:** If DB policy rows or allowed origins are missing, authorization fails closed.
- **Anonymous access:** Unauthenticated callers can invoke only free-tier shims where `public.shim_permissions.allow_anonymous = TRUE` and `prin_anonymous` is enabled in `public.oauth_principals`, subject to per-IP sliding-window rate limiting (`60 req / 15 min` → HTTP `429`).
- **Step-up `401`:** Protected shims, paid tiers, `upload_file`, delegation tools, `operator_required` tasks, shim authoring tools (`get_shim_bundle`, `try_shim_draft`, `publish_shim`, `clone_shim`, `get_shim_history`, `rollback_shim`), or foreign `get_result` lookups return HTTP `401` + `WWW-Authenticate` so clients trigger OAuth 2.1 + PKCE (`S256`).
- **OAuth enforcement on MCP shim editing (`authorizeMcpShimAuthoring`):** Every MCP shim authoring call verifies: (1) non-anonymous authenticated principal (step-up `401` otherwise), (2) enabled principal and OAuth client kill-switch, (3) OAuth client `max_role` cap against `admin`, (4) OAuth token `grantedScopes` against DB `allowed_scopes` and per-shim `required_scopes`, (5) explicit `denied_shims` blocks (including both source and target on `clone_shim`), and (6) `oauth:<email|sub|client>` actor attribution in `shim_revisions.changed_by`.
- **No silent downgrade:** An invalid or expired `Authorization` header always returns HTTP `401` — it never falls back to anonymous.
- **Roles:** `anonymous`, `viewer`, `free`, `paid`, `protected`, `admin`.
- **Caching & live edits:** `src/mcp/permissions-store.ts` caches DB rules for 5s and invalidates on write. Operators edit them in Studio UI under **Shims → Access & Health** and **Settings → Access & OAuth** (`?tab=settings&section=access`, `src/app/actions/permissions.ts`).

### Optional OAuth via Environment Variables

OAuth on `/api/mcp` is optional and controlled via three environment variables (`src/mcp/auth.ts`):

| Variable | Default | Effect |
| --- | --- | --- |
| `MCP_OAUTH_ENABLED` | `true` in `amplify` mode; `false` in `aistudio` mode unless `MCP_OAUTH_SECRET` is set | When `false`, all OAuth 2.1 metadata and token endpoints (`/.well-known/oauth-*`, `/api/mcp/oauth/*`) return HTTP `404` (`oauth_disabled`), and `/api/mcp` omits `WWW-Authenticate` OAuth headers. |
| `MCP_REQUIRE_AUTH` | `true` in `amplify` mode; `false` in `aistudio` mode unless `MCP_OAUTH_SECRET` or `MCP_BEARER_TOKEN` is set | When `false`, unauthenticated `/api/mcp` requests run directly under `MCP_UNAUTHENTICATED_ROLE` without OAuth or Bearer tokens. Explicit `Authorization` headers are **always** validated strictly and never silently downgraded. |
| `MCP_UNAUTHENTICATED_ROLE` | `admin` in `aistudio` mode; `member` in `amplify` mode | Effective MCP role (`viewer`, `member`, `protected`, or `admin`) granted to unauthenticated requests when `MCP_REQUIRE_AUTH=false`. |

## Database Schema & Migrations (Amplify / Postgres Mode)

All Postgres schema and baseline seeds start in [`migrations/20261227000000_init_shimshimma.sql`](../migrations/20261227000000_init_shimshimma.sql) (every `public` table with `ENABLE ROW LEVEL SECURITY`), followed by later immutable timestamped migrations including [`migrations/20261230050500_set_default_oauth_origins.sql`](../migrations/20261230050500_set_default_oauth_origins.sql) (setting the **6 default OAuth redirect origins**) and [`migrations/20261231010000_aliases_drop_tiers_and_spend.sql`](../migrations/20261231010000_aliases_drop_tiers_and_spend.sql) (adding `oauth_clients.alias`, dropping `spend_ledger` / `jobs.spend_entry_id` / `shim_permissions.paid_min_role`, and migrating `free`/`paid` roles to `member`):

### Core Tables (9)
`client_profiles`, `shim_versions`, `shim_bundles`, `shim_revisions`, `jobs`, `artifacts`, `artifact_blobs`, `kb_documents`, `idempotency_responses`.

### Permissions & OAuth Tables (4)
- `shim_permissions` — per-shim `access_class`, `min_role`, `allow_anonymous`, `required_scopes`.
- `oauth_principals` — `email`, `sub`, `group`, `default`, and `anonymous` rules.
- `oauth_clients` — `alias`, `enabled`, `max_role`, `allowed_scopes`.
- `oauth_settings` — `allowed_redirect_origins`, `scopes_supported`, token TTLs.

### Migration Rules
- Filenames MUST match `<14-digit UTC timestamp>_<description>.sql` (lowercase letters, digits, underscores).
- Every `public` table MUST have `ENABLE ROW LEVEL SECURITY`.
- **Applied migrations are immutable.** Never edit, rename, or delete a migration once an environment has applied it (editing triggers `checksum_mismatch`; deleting/renaming triggers `missing_applied`; sorting earlier fails `out of order`). Always add a new timestamped `.sql` file instead.
- `scripts/verify_shims.mjs` enforces that the latest seeded manifests in `migrations/*.sql` match `shims/*/shim.json`.

## Cloud Firestore Support (AI Studio Mode)

Files: `src/aistudio/firebase-blueprint.json`, `src/aistudio/firestore.rules`, `src/aistudio/firebase-applet-config.json`, `src/aistudio/firebase-client.ts`, `src/aistudio/firestore-sync.ts`, `src/aistudio/store.ts`, `src/aistudio/FirebaseProvider.tsx`, `src/aistudio/FirebaseErrorBoundary.tsx`.

- When `SHIMSHIMMA_MODE=aistudio` is active and no Postgres connection variables are configured, server-side queries transparently route through `src/aistudio/store.ts` (pre-seeded with the 8 active built-in shims and default permissions) so the Studio UI and `/api/mcp` work immediately.
- In the browser, `FirebaseProvider` connects to Cloud Firestore via the Firebase Web Modular SDK (`getFirestore(app, firebaseConfig.firestoreDatabaseId)`) with **Google Sign-In (`signInWithPopup`)**.
- Signed-in users can persist and sync their workspace snapshot (custom shims, recent runs, permissions, chat companions, library records, and theme preferences) under user-scoped paths defined in [`src/aistudio/firebase-blueprint.json`](../src/aistudio/firebase-blueprint.json):
  - `/users/{userId}`
  - `/users/{userId}/shims/{shimId}`
  - `/users/{userId}/runs/{jobId}`
  - `/users/{userId}/permissions/{permId}`
  - `/users/{userId}/clients/{clientId}`
  - `/users/{userId}/assets/{assetId}`
- [`src/aistudio/firestore.rules`](../src/aistudio/firestore.rules) enforces **default-deny**, verified email authentication (`isVerified()`), strict document ownership (`isOwner(userId)` + `resource.data.ownerId == userId`), parent user existence checks, immutable ownership/timestamps (`ownerId`, `createdAt == request.time`), terminal run locks (`succeeded`, `expired` immutable to non-admins), strict schema/length bounds matching `src/aistudio/firebase-blueprint.json`, and `hasOnly()` shadow-field rejection. Validate rules with `npm run lint:rules`.
