# Shim Shimma — Repository Agent Rules (`AGENTS.md`)

Shim Shimma is a **100% self-contained MCP-first studio and runtime** for publishing, editing, pausing, restoring, and rolling back shims. It defaults to **AWS Amplify Gen 3 mode** (`SHIMSHIMMA_MODE=amplify`, Managed Postgres + Amazon S3 + optional OAuth 2.1 / Amazon Cognito RBAC) and also supports **AI Studio mode** (`SHIMSHIMMA_MODE=aistudio`, set in `.env.example` and `npm run dev`, backed by an in-process workspace store + **Cloud Firestore** user sync via Firebase Auth and optional MCP OAuth). All chat communication and file uploads flow through **Remote MCP (`/api/mcp`)** with a **3-pace task model** (`fast`, `medium` 1–2 min, `later`). **There is no Google Drive linkage, no external worker/runner, no outside cron/pinger, no push webhook, and no internal REST API surface.**

## Repository Layout
- `src/app/` — Next.js 15 App Router UI (`StudioShell.tsx`, `HomeDesk.tsx`, `AssetsLibrary.tsx`, `AssetQuickLook.tsx`, `WorkshopPanel.tsx`, `SettingsWorkspace.tsx`, `SignInModal.tsx`, `useStudioSync.ts`, `useFocusTrap.ts`, `src/app/components/workbench/*`), modular Server Actions (`src/app/actions/{auth,clients,delegation,firestore,permissions,shims,playgrounds,shared,index}.ts`), health, privacy, artifact download, shim ZIP export/upload, Cognito login, and MCP + optional OAuth 2.1 routes.
- `src/aws/` — AWS Amplify Gen 3 integrations (`bridge.ts` Polly & Bedrock, `cognito.ts` OAuth/JWKS, `db.ts` lazy Managed Postgres `@aws-amplifygen3/db-js`, `s3.ts` S3 uploads & downloads).
- `src/aistudio/` — Google AI Studio / Firebase runtime, config & rules (`store.ts` in-process SQL-compatible workspace store, `firebase-client.ts`, `firestore-sync.ts`, `FirebaseProvider.tsx`, `FirebaseErrorBoundary.tsx`, `firebase-applet-config.json`, `firebase-blueprint.json`, `firestore.rules` linted via `npm run lint:rules`, `metadata.json`).
- `src/mcp/` — Remote MCP server and RBAC (`auth.ts`, `permissions-store.ts`, `policy.ts`, `server.ts`).
- `src/runtime/` — Shim runtime, registry & engines (`registry.ts`, `runtime.ts`, `schema-validator.ts`, `types.ts`, `builtins/` [6 handlers], `engines/{openrouter,playwright,youtube}.ts`, `js-runner.ts`, `format-spec.ts`, `hash.ts`, `lifecycle.ts`, `quarantine.ts`, `readiness.ts`, `store.ts`, `tiers.ts`, `zip.ts`).
- `src/core/` — Platform-agnostic shared core (`app-config.ts`, `client-roles.ts`, `delegation.ts`, `envelope-normalizer.ts`, `envelope-processor.ts`, `error-log.ts`, `housekeeping.ts`, `http.ts`, `library.ts`, `logger.ts`, `login-rate-limit.ts`, `net-guard.ts`, `operator-auth.ts`, `runs-summary.ts`, `spend-guard.ts`, `task-pace.ts`, `ui-labels.ts`, `workspace-status.ts`, `zod-schemas.ts`).
- `src/middleware.ts` — Edge-compatible maintenance mode and operator auth middleware.
- `docs/` — Consolidated guides (`architecture.md`, `auth-and-database.md`, `coding-practices.md`, `deploy-amplify.md`, `local-development.md`), `SECURITY.md`, `CHANGELOG.md`, and `images/`.
- `migrations/` — Timestamped Postgres SQL migrations (`migrations/20261227000000_init_shimshimma.sql`: 14 `public` tables with `ENABLE ROW LEVEL SECURITY`, 8 active v2.0 shims, 7 default principal rules; `migrations/20261230044000_add_default_oauth_origins.sql`: earlier additive seed; `migrations/20261230050500_set_default_oauth_origins.sql`: replaces default OAuth redirect origins with the 6 canonical origins: `https://agent.meta.ai`, `https://claude.ai`, `https://oauth-redirect.googleusercontent.com`, `https://oauth-redirect-sandbox.googleusercontent.com`, `https://oauth-redirect-test.googleusercontent.com`, `https://quick.aws.com`). Applied migrations are immutable in deployed environments—add a new timestamped migration for future changes.
- `public/` — Minimal Next.js static assets (`favicon.ico` and `vendor/three/*` for the Claymation 3D viewer).
- `shims/` — Authoritative v2.0 shim manifests (`amplify-knowledge-base`, `bedrock`, `claymation`, `delegate`, `openrouter`, `playwright`, `polly`, `youtube-upload` + starter template `shims/template/`).
- `scripts/` — Clean-room verification (`scripts/clean_room_verify.sh`), precompile verification (`scripts/precompile_verify.mjs`), shim validator (`scripts/verify_shims.mjs`), and app retargeting helper (`scripts/configure_app.mjs`).
- `tests/` — Zero-dependency Node test suite mirroring `src/` (`tests/{aistudio,aws,core,mcp,runtime,ui}/` + `tests/support/` loader hooks).

## Building Shims in AI Studio (Lab Mode)
- When `SHIMSHIMMA_LAB_MODE` is enabled (defaults **ON** in `aistudio` mode, **OFF** in `amplify` mode), `/` renders the minimal zero-DB `<ShimLabView />` backed directly by `shims/<slug>/` on disk (`src/aistudio/lab.ts`).
- When the user asks AI Studio Build to create or tweak a shim, **create or edit only `shims/<slug>/shim.json` and `shims/<slug>/index.mjs`** (`runtime: "amplify_js"`, exporting `ready(ctx)` and `run(input, ctx)`). Do **not** add Postgres tables, API routes, or extra UI pages unless explicitly asked.
- Set `SHIMSHIMMA_LAB_MODE=false` to run the full Studio server in AI Studio mode.

## Non-Negotiable Constraints
1. **Self-contained architecture & dual runtime modes (no Google Drive):**
   - Do **not** re-introduce Google Drive linkage, an external worker/runner daemon, external heartbeat pinger, push webhook, or `/api/internal/*` REST API surface.
   - Keep `SHIMSHIMMA_MODE` defaulting to `amplify` in code (`src/core/app-config.ts`) while allowing `SHIMSHIMMA_MODE=aistudio` for AI Studio and local zero-Postgres development.
   - Keep the HTTP surface minimal: `/`, `/health`, `/privacy`, `/api/artifacts/[id]/download`, and `/api/mcp` + optional OAuth 2.1 / Cognito endpoints. OAuth is controlled via `MCP_OAUTH_ENABLED`, `MCP_REQUIRE_AUTH`, and `MCP_UNAUTHENTICATED_ROLE`; in `amplify` mode, single-URL step-up remains fail-closed by default (anonymous allowed only for DB-approved `allow_anonymous = TRUE` free-tier shims when `prin_anonymous` is enabled; HTTP `401` + `WWW-Authenticate` otherwise). Explicit `Authorization` headers are always strictly validated.
2. **Amplify Gen 3 & Cloud Firestore conventions:**
   - App name is `shim` (`us-east-1`), configured in `amplify.jsonc`.
   - Production URL is `https://shim.amplify.app` (no `preview` or `prod` prefix).
   - Never commit `.env*` (except `.env.example`), `.secrets/`, `amplify.local.json`, or `/.amplify/`.
   - Never run `aws amplifygen3 deploy -e production` without explicit user confirmation.
   - Store OAuth/API secrets exclusively via `aws amplifygen3 var set <NAME> --secret -e <env>`, never in `NEXT_PUBLIC_*` or source code.
   - Keep `src/aistudio/firestore.rules` default-deny with verified-owner checks and linted clean via `npm run lint:rules`.
3. **Timestamped migrations & RLS:**
   - Amplify Gen 3 requires `<14-digit UTC timestamp>_<description>.sql` filenames inside `migrations/`.
   - Once an environment has applied a migration, never edit that applied file—add a new timestamped migration instead.
   - Every `public` table MUST have `ENABLE ROW LEVEL SECURITY`.
4. **Secret-free repo & PII scrubbing:**
   - Zero credentials, API keys, OAuth tokens, personal emails, or hardcoded preview URLs in tracked files, tests, or public outputs.
5. **Licensing (MITNC-1.0):**
   - Original Shim Shimma code targets MITNC-1.0 (`SEE LICENSE IN LICENSE.txt` / `LicenseRef-MITNC-1.0`). See `LICENSE.txt` before publishing.
   - Keep automated agent fleets on non-Claude CLIs (e.g. `agy`, Codex, or OpenCode)—do not mix in Claude Code.
6. **Verification before merge:**
   - Verify changes with `npm run verify` (`bash scripts/clean_room_verify.sh`) and `npm run lint:rules` before requesting merge.
