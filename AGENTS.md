# AGENTS.md — ShimShimma Engineering Contract

ShimShimma is a self-contained **MCP-first studio and shim runtime** targeting **AWS Amplify Gen 3** (Next.js 15 App Router, Serverless PostgreSQL 17, Amazon S3, Amazon Cognito OAuth 2.1) with an in-memory fallback (`src/aws/memory-store.ts`) for local dev and unit tests.

## Authoritative Architecture

* **Supported Shim Runtimes:**
  * `amplify_js`: Sandboxed ESM JavaScript (`node:vm`, `.mjs`/`.js`) exporting `ready(ctx)` and `run(input, ctx)`.
  * `python_venv`: Isolated per-shim Python 3 virtual environments (`uv` or `python3 -m venv`, `.py`) exporting `ready(ctx)` and `run(input_data, ctx)` with validated PyPI `packages` and automatic `OPENAI_BASE_URL` IoC proxy injection.
  * `aws_bridge`: Built-in server-side TypeScript shims registered in `src/runtime/registry.ts` (1:1 parity with `shims/*/shim.json`).
  * `client_shim`: Delegated async mailbox protocol (`delegate`).
* **Write-Only Encrypted Keys:** Stored in `public.app_secrets` via `src/core/secrets-store.ts` (AES-256-GCM with `${tenantId}:${secretName}` AAD). Client components must import types/definitions only from browser-safe `src/core/secrets-catalog.ts`, never `src/core/secrets-store.ts`.
* **Shim Inversion of Control (IoC):** Durable state in `public.ioc_runs` / `public.ioc_deltas` (`src/runtime/ioc-store.ts`), 42-second per-call budget with `RUNNING` polling in `handleStepRun` (`src/mcp/server.ts`), JSON format validation without consuming `step_token`, and per-run localhost OpenAI proxy (`src/runtime/ioc-mailbox-proxy.ts`) with hybrid routing.
* **Smart AI Retries:** All AI/provider calls route through `src/core/retry.ts` (`withSmartRetry` / `fetchWithSmartRetry`) and DB queries through `withColdWakeRetry` in `src/aws/db.ts`.

## Strict Invariants

1. **No retired directories or dead stacks:** Do not re-add retired directories (`shims/pip/`, `control-plane/`, `shimshimma-bus/`, `src/lib/`, or third-party cloud sync layers).
2. **Client/Server boundary:** No `"use client"` file may import `pg`, `node:crypto`, `@/aws/*`, or `@/core/secrets-store`.
3. **Migrations are append-only:** Never edit or delete applied SQL migrations under `migrations/`. Every new `public.*` table must enable Row-Level Security (`ENABLE ROW LEVEL SECURITY`).
4. **Verification gates before merge:**
   ```bash
   npm run verify:shims
   npm run precompile
   npm test
   npm run typecheck
   npm run lint
   npm run build
   ```
