# AGENTS.md — ShimShimma Engineering Contract

ShimShimma is a self-contained **MCP-first studio and shim runtime** targeting **AWS Amplify Gen 3** (Next.js 15 App Router, Serverless PostgreSQL 17, Amazon S3, Amazon Cognito OAuth 2.1) with an in-memory fallback (`src/aws/memory-store.ts`) for local dev and unit tests.

## Authoritative Architecture

* **Supported Shim Runtimes:**
  * `amplify_js`: Sandboxed ESM JavaScript (`node:vm`, `.mjs`/`.js`) exporting `ready(ctx)` and `run(input, ctx)`.
  * `python_venv`: Isolated per-shim Python 3 virtual environments (`uv` or `python3 -m venv`, `.py`) exporting `ready(ctx)` and `run(input_data, ctx)` with validated PyPI `packages` and automatic `OPENAI_BASE_URL` IoC proxy injection.
  * `aws_bridge`: Built-in server-side TypeScript shims registered in `src/runtime/registry.ts` (1:1 parity with `shims/*/shim.json`).
* **Auth Modes:**
  * **OAuth ON (default):** Strict OAuth 2.1 / Amazon Cognito RBAC (`viewer`, `member`, `protected`, `admin`; anonymous MCP is permanently disabled). Full free-range shim creation for authenticated admins.
  * **OAuth OFF (`MCP_OAUTH_ENABLED=false`):** Read-only live preview UI showing unredacted runs and direct S3 presigned URLs; HTTP uploads and MCP authoring are blocked (`403` / `SHIM_UPLOAD_DISABLED`); shims are managed directly at the DB + S3 level via `./setup.sh` (`install-shim`, `clone-shim`, `cleanup-runs`).
* **Write-Only Encrypted Keys:** Stored in `public.app_secrets` via `src/core/secrets-store.ts` (AES-256-GCM with `${tenantId}:${secretName}` AAD). Client components must import types/definitions only from browser-safe `src/core/secrets-catalog.ts`.
* **Shim Inversion of Control (IoC):** Durable state in `public.ioc_runs` / `public.ioc_deltas` (`src/runtime/ioc-store.ts`), 42-second per-call budget with `RUNNING` polling in `handleStepRun` (`src/mcp/server.ts`), JSON format validation without consuming `step_token`, and per-run localhost OpenAI proxy (`src/runtime/ioc-mailbox-proxy.ts`) with hybrid routing.
* **Multi-Artifact Rendering:** `src/mcp/media-response.ts` emits prioritized, annotated MCP 2025-06-18 blocks with external Three.js URL resolution; `src/app/components/MediaPreview.tsx` renders sandboxed HTML/Three.js, safe zero-XSS Markdown/CSV, JSON, PDF, video, audio, and images.

## Strict Invariants

1. **No retired directories or dead stacks:** Do not re-add retired directories (`shims/delegate/`, `shims/pip/`, `control-plane/`, `shimshimma-bus/`, `src/lib/`, or third-party cloud sync layers).
2. **No hardcoded app names:** `amplify.jsonc` must not hardcode a `name` field; runtime autofills from `AMPLIFY_APP_NAME`.
3. **Client/Server boundary:** No `"use client"` file may import `pg`, `node:crypto`, `@/aws/*`, or `@/core/secrets-store`.
4. **Migrations are append-only:** Never edit or delete applied SQL migrations under `migrations/`. Every new `public.*` table must enable Row-Level Security (`ENABLE ROW LEVEL SECURITY`).
5. **Verification gates before merge:**
   ```bash
   npm run verify:shims
   npm run precompile
   npm test
   npm run typecheck
   npm run lint
   npm run build
   ```
