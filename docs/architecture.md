# Architecture & Technical Scope

Shim Shimma is a **100% self-contained MCP-first** studio and runtime built on **Next.js 15 (`>=15.5.15`) App Router** and **React 19**. It defaults to **AWS Amplify Gen 3 mode** (`Managed Postgres` via `@aws-amplifygen3/db-js` + `Amazon S3` + optional OAuth 2.1 / Cognito RBAC) and supports **AI Studio mode** (`SHIMSHIMMA_MODE=aistudio`), which adds zero-Postgres workspace execution, **Cloud Firestore** user sync (Firebase Web SDK + Google Sign-In), and optional MCP OAuth.

> Back to [README](../README.md) · Related: [Auth & Database](./auth-and-database.md) · [Deploy on Amplify](./deploy-amplify.md) · [Local Development](./local-development.md) · [Coding Practices](./coding-practices.md)

## Repository Map

```text
.
├── docs/                  # 5 guides + SECURITY.md, CHANGELOG.md, images/
├── migrations/            # Single flattened v1 Postgres migration (14 RLS tables)
├── public/                # Minimal Next.js static files (favicon + three.js)
├── scripts/               # clean_room_verify.sh, precompile_verify.mjs, verify_shims.mjs, configure_app.mjs
├── shims/                 # 8 active v2.0 shim packages + starter template/
├── src/
│   ├── app/               # Next.js App Router pages, API routes, actions/, components/workbench/
│   ├── aistudio/          # AI Studio workspace store, Firebase client/sync, firestore.rules & config
│   ├── aws/               # Postgres lazy pool, S3 uploads/downloads, Polly/Bedrock bridge, Cognito JWKS
│   ├── core/              # Shared platform-agnostic config, auth, spend guard, normalizer, UI labels
│   ├── mcp/               # Remote MCP server, OAuth 2.1 auth, RBAC policy & DB permissions store
│   ├── runtime/           # Shim runtime, registry, builtins/ (6), engines/ (3), VM sandbox, ZIP & tiers
│   └── middleware.ts      # Edge CSP/HSTS/maintenance/lock middleware
└── tests/                 # Zero-dependency node:test suite mirroring src/ + support/ loaders
```

## Runtime Modes (`src/core/app-config.ts`)

| Mode | Trigger | Data & Storage | MCP OAuth Default | CSP / Framing |
| --- | --- | --- | --- | --- |
| **`amplify`** *(default in code)* | `SHIMSHIMMA_MODE` unset or `amplify` | Managed Postgres (`src/aws/db.ts`) + Amazon S3 (`src/aws/s3.ts`) | Fail-closed step-up OAuth (`MCP_OAUTH_ENABLED` default `true`, `MCP_REQUIRE_AUTH` default `true`) | Strict `SAMEORIGIN` frame policy + HSTS on HTTPS |
| **`aistudio`** | `SHIMSHIMMA_MODE=aistudio` (and `NEXT_PUBLIC_SHIMSHIMMA_MODE=aistudio` for client hints) | Minimal **Shim Lab** (`SHIMSHIMMA_LAB_MODE` defaults `true`: zero-DB disk-backed `shims/<slug>/` preview/run/ZIP download). Set `SHIMSHIMMA_LAB_MODE=false` for the full in-process store (`src/aistudio/store.ts`) + **Cloud Firestore** sync | Open access when no OAuth/Bearer secrets are configured (override anytime with `MCP_REQUIRE_AUTH=true` or `MCP_OAUTH_ENABLED=false`) | Allows AI Studio preview iframe + Firebase Auth/Firestore endpoints |

## Explicitly Removed / Non-Goals

Do **not** re-introduce any of the following:
- Google Drive linkage, OAuth, poller, or webhook.
- `shimshimma-bus/` folder or `skill/` files (instructions ship inside MCP `initialize` and `prompts/get`).
- External worker/runner daemon, external cron/pinger, push webhooks, or `/api/internal/*` REST API surface.
- Retired shims (`dep-audit`, `link-check`, `pip`, `skill-eval`, `typst-preparation`, `web-read`).
- Hardcoded OAuth role, origin, or protected-shim lists in application code.

## Minimal HTTP Surface (17 routes under `src/app/`)

| Route | Purpose |
| --- | --- |
| `/` | In production (`amplify` mode or `SHIMSHIMMA_LAB_MODE=false`): URL-synced 3-workspace Studio (**Runs** `?tab=runs`, **Shims** `?tab=shims`, **Settings** `?tab=settings&section=general\|connections\|access\|health`). When `SHIMSHIMMA_LAB_MODE` is on (default in `aistudio`): minimal zero-DB **Shim Lab** (`src/aistudio/ShimLabView.tsx`) previewing, running, and downloading `shims/<slug>/` directly from disk |
| `/api/lab/download` | Portable `.zip` export for `shims/<slug>/` when `SHIMSHIMMA_LAB_MODE` is enabled (returns `404` when disabled) |
| `/connector/login` | Branded connector login flow for OAuth 2.1 authorization |
| `/health` | Health check (`Cache-Control: no-store`; reports `runtime_mode`, `storage`, `oauth_enabled`, `oauth_open_access`; diagnostics redacted for unauthenticated probes) |
| `/privacy` | Privacy notice (`PRIVACY_CONTACT_EMAIL` shown when configured) |
| `/api/auth/cognito/login` | Studio operator Amazon Cognito OAuth 2.1 + PKCE (`S256`) sign-in entry route |
| `/api/artifacts/[id]/download` | Signed artifact downloads (`sig` + `exp` HMAC query params or operator session), `ETag` / `304 Not Modified`, and Range (`206`) streaming |
| `/api/shims/[id]/download` | Operator-authenticated portable v2.0 `.zip` bundle download with `nosniff`, `Content-Security-Policy: sandbox`, and `Cache-Control: no-store` |
| `/api/shims/upload` | Operator-authenticated same-origin `.zip` shim upload with fail-fast `Content-Length` cap, Zod schema check, and `node:vm` precheck |
| `/mcp` | Stateless Streamable HTTP MCP JSON-RPC 2.0 server (protocol `2025-06-18`; supports optional open-access or OAuth 2.1 step-up) |
| `/.well-known/oauth-protected-resource` | RFC 9728 protected resource metadata *(returns `404` when `MCP_OAUTH_ENABLED=false`)* |
| `/.well-known/oauth-protected-resource/mcp` | Resource-scoped metadata for `/mcp` *(returns `404` when `MCP_OAUTH_ENABLED=false`)* |
| `/.well-known/oauth-authorization-server` | RFC 8414 authorization server metadata *(returns `404` when `MCP_OAUTH_ENABLED=false`)* |
| `/mcp/oauth/register` | Dynamic OAuth 2.1 client registration *(returns `404` when `MCP_OAUTH_ENABLED=false`)* |
| `/mcp/oauth/authorize` | OAuth 2.1 + PKCE (`S256`) authorization endpoint, zero inline scripts *(returns `404` when `MCP_OAUTH_ENABLED=false`)* |
| `/mcp/oauth/token` | OAuth 2.1 token exchange / refresh endpoint *(returns `404` when `MCP_OAUTH_ENABLED=false`)* |
| `/mcp/oauth/cognito/callback` | Amazon Cognito Hosted UI callback handling both MCP OAuth clients and Studio `admin` operator sessions *(returns `404` when `MCP_OAUTH_ENABLED=false`)* |

## MCP Surface (`src/mcp/server.ts`)

- **8 runtime & delegation tools:** `list_tools`, `submit_task`, `step_run`, `get_result`, `upload_file`, `list_tasks` (cross-client `client_id` override restricted to admin callers), `get_task`, `complete_task`.
- **7 shim authoring tools:** `get_shim_format` (read-only) plus OAuth-authorized (`authorizeMcpShimAuthoring`) `get_shim_bundle`, `try_shim_draft` (up to 6 parallel `variants[]` in the sandbox), `publish_shim` (`dry_run` + versioned publish/update with `oauth:<actor>` revision attribution), `clone_shim` (checks source and target permissions), `get_shim_history`, and `rollback_shim` (`restore`, `pause`, `resume`).
- **2 format resources (`resources/list`, `resources/read`):** `shimshimma://spec/shim-format-v2` (JSON spec + starter blueprints) and `shimshimma://spec/shim-format-v2.md` (Markdown guide).
- **Server instructions:** Delivered automatically via `initialize` (`result.instructions`, `MCP_SERVER_INSTRUCTIONS`).
- **Prompt:** Built-in `shimshimma` triage prompt served via `prompts/list` and `prompts/get`.

### AI routing and resumable tickets

AI-capable tasks advertise `ai_modes` in their manifest. Both `submit_task` and `step_run` default to the connected chat model for tasks that declare `custom_ai`; clients do not need to pass a mode. `ai_mode: "api"` is an explicit opt-in to the shim's native provider, used when the user asks for that provider or a specific provider model. Tasks without `custom_ai` keep their native behavior.

- `ai_mode: "api"` delegates to `submit_task`, preserving the shim's existing provider credentials, endpoint, and request format. It adds no mailbox instructions to the provider prompt.
- `ai_mode: "custom_ai"` runs the shim until its next model call, stores the ticket and checkpoint in Postgres, and returns `NEEDS_AI` with a one-use `step_token`. The connected MCP client supplies its completion to `step_run(run_id, step_token, output)`. The shim is replayed with saved answers; it may issue another ticket or finish with the normal shim result.

- Omitting `ai_mode` selects `custom_ai` whenever the task supports it. This applies to `submit_task` as well as `step_run`, so AI tasks in templates and clients use the connected model by default.

Tickets and answer deltas are tenant- and client-scoped. Repeated step tokens replay the last response, and terminal runs are immutable from the MCP interface. Current custom-AI tasks are OpenRouter and Bedrock `ask_model` / `compare_models`, Cloudflare `ask_model` / `compare_models`, and Claymation `generate_model`.

MCP results for media artifacts up to 1 MiB include embedded `image` or `audio` content blocks when the bytes are available in the artifact store; small video artifacts use embedded resource content. Larger media gets a `resource_link` plus the normal JSON download metadata.

## 3-Pace Task Model (`src/core/task-pace.ts`)

- **`fast` (<15s):** Executes and returns results inline from `submit_task`.
- **`medium` (1–2 min):** Waits briefly, then returns `running` + `job_id`; callers poll `get_result(job_id, wait_seconds: 25)`.
- **`later` (async):** Used for delegated tasks and `operator_required` approval holds (never self-approved); callers check back later with `get_result(job_id)`.

## Shim Runtimes & Built-In Catalog (`shims/*/shim.json`, schema v2.0)

| Shim | Runtime | Tasks | Default `allow_anonymous` | Notes / Secrets |
| --- | --- | --- | --- | --- |
| `claymation` | `amplify_js` | `generate_model`, `build_model`, `skill_guide` | `FALSE` | `OPENROUTER_API_KEY` for vision; `skill_guide` & `build_model` work free |
| `cloudflare-ai` | `aws_bridge` | `list_models`, `ask_model`, `compare_models`, `run_model`, `key_status` | `FALSE` | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` (`./setup.sh cloudflare`) |
| `openrouter` | `aws_bridge` | `list_models`, `ask_model`, `compare_models`, `key_status` | `FALSE` | `OPENROUTER_API_KEY` |
| `polly` | `aws_bridge` | `synthesize` | `FALSE` | Protected; `POLLY_USE_IAM_ROLE=true` or `POLLY_BRIDGE_*` keys |
| `bedrock` | `aws_bridge` | `list_models`, `ask_model`, `compare_models` | `FALSE` | Protected; attached role or `BEDROCK_BRIDGE_*` |
| `amplify-knowledge-base` | `aws_bridge` | `write_kb`, `query_kb`, `get_kb`, `list_kb`, `delete_kb` | `FALSE` | Protected; Postgres `kb_documents` |
| `playwright` | `aws_bridge` | `record_script`, `record_url`, `browser_info` | `FALSE` | Protected; `playwright-core` + `@sparticuz/chromium-min` |
| `youtube-upload` | `aws_bridge` | `channel_info`, `list_videos`, `upload_video`, `update_video` | `FALSE` | Protected; `YOUTUBE_*` OAuth secrets |
| `delegate` | `client_shim` | `delegate_task`, `delegate_fanout` | `FALSE` | Protected; passthrough to canonical client families (`claude`, `gemini`, `muse`, `quick`, `copilot`, `codex`, `antigravity`, `amazon`) and aliased instances (e.g. `gemini-fuzzy-ferret`) |
| `shims/template` (`example-mjs-shim`) | `amplify_js` | `echo` | N/A (template) | Starter `.mjs` shim exporting `ready(ctx)` and `run(input, ctx)` in `node:vm` |

## Reliability, Quotas & Storage

- **Client aliases & exclusive claiming (`src/core/client-alias.ts`, `src/mcp/server.ts`):** Every OAuth dynamic client registration gets a memorable two-word alias (e.g. `fuzzy-ferret` → `gemini-fuzzy-ferret`). When multiple instances of the same family poll `list_tasks`/`down` or call `get_task`, unclaimed family-targeted delegated jobs are atomically claimed for a single worker (`FOR UPDATE SKIP LOCKED` in Postgres).
- **Automatic quarantine (`src/runtime/quarantine.ts`):** Quota/rate-limit errors quarantine a shim for `SHIM_QUARANTINE_HOURS` (default `3`), opportunistically re-checked by `src/core/housekeeping.ts`.
- **S3 uploads & downloads (`src/aws/s3.ts`):** `upload_file` supports `mode: "inline"` (UTF-8 text or base64 up to 10 MB logical limit — note Amplify Gen 3 compute caps HTTP request bodies at **6 MB**) and `mode: "presigned_url"` (direct S3 PUT URL for large files). Artifacts download via HMAC-signed URLs at `/api/artifacts/[id]/download` with `ETag` caching and Range streaming.
