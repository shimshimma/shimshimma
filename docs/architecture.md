# Architecture

ShimShimma is a self-contained **Next.js 15 App Router** application deployed on **AWS Amplify Gen 3** (Node.js 22+) backed by **Serverless PostgreSQL 17**, **Amazon S3**, and **Amazon Cognito**.

## Runtime Modes

| Mode | Trigger | Storage | Auth |
| :--- | :--- | :--- | :--- |
| `amplify` (default) | Production / AWS Amplify Gen 3 | Managed PostgreSQL 17 (`@aws-amplifygen3/db-js` or `DATABASE_URL`) + Amazon S3 | Fail-closed OAuth 2.1 / Cognito / Bearer |
| `local` | `SHIMSHIMMA_MODE=local` or non-production without Postgres | In-memory Postgres-compatible store (`src/aws/memory-store.ts`) | Optional open dev mode unless OAuth secrets are set |

## Shim Runtimes

1. **`amplify_js` (`src/runtime/js-runner.ts`):** Executes `.mjs` / `.js` shims inside `node:vm` with strict secret allowlisting, outbound host allowlisting, secret log scrubbing, and structured `ctx.logger.*`.
2. **`python_venv` (`src/runtime/python-runner.ts`, `src/runtime/engines/agentcore-python.ts`):** Executes `.py` shims inside isolated virtualenvs — via **Amazon Bedrock AgentCore Code Interpreter** (Strands Agents' code runner, `networkMode: "PUBLIC"` for PyPI `pip` installs, warm session caching) when `AGENTCORE_CODE_INTERPRETER_ID` is configured on AWS Amplify Gen 3, or local `uv` / `python3 -m venv` in dev. An embedded localhost OpenAI proxy keeps Shim IoC (`chat_bot` tickets + Amplify-side external rollouts) working identically in both modes without exposing provider API keys to the remote microVM.
3. **`aws_bridge` (`src/runtime/registry.ts` + `src/runtime/builtins/*.ts`):** Built-in TypeScript shims (`amplify-knowledge-base`, `bedrock`, `cloudflare-ai`, `openrouter`, `playwright`, `polly`, `youtube-upload`).

## Shim Inversion of Control (IoC)

Shim IoC allows deterministic server-side code (and unmodified OpenAI-compatible Python/JS libraries) to delegate reasoning calls back to the connected chat client:

1. **Self-Chaining Tool (`step_run`):** Accepts either `{ config: { shim|plugin, task, inputs|payload, routing } }` to start a run, `{ run_id }` to poll a `RUNNING` step, or `{ run_id, step_token, output }` to submit a completion and advance.
2. **42-Second Per-Call Budget:** Both initial and resumed `step_run` invocations race against a 42-second budget so remote MCP clients never hit their 60-second timeout; long deterministic steps return `{ status: "RUNNING", poll_after_sec: 5 }`.
3. **Universal Localhost Mailbox Proxy (`src/runtime/ioc-mailbox-proxy.ts`):** Binds an ephemeral `127.0.0.1` HTTP server with a per-run bearer token implementing `POST /v1/chat/completions`. Supports hybrid routing (`config.routing.external_rollout_model`) to forward bulk calls to Cloudflare Workers AI or OpenRouter (with smart retries), while replaying cached answers or parking `chat_bot` calls as `WAITING_AI` tickets.
4. **Durable State (`public.ioc_runs`, `public.ioc_deltas`):** Stores run checkpoints, idempotent `processed_tokens`, lease timestamps (`resume_lease_until`), and append-only audit deltas (`run_started`, `ticket_issued`, `ai_submit`, `validation_fail`, `complete`, `failed`).

## Repository Map

* `src/app/` — Next.js App Router pages, admin UI (`SettingsWorkspace`, `WorkshopPanel`, `HomeDesk`), Server Actions (`src/app/actions/`), and HTTP/MCP/OAuth route handlers.
* `src/aws/` — PostgreSQL pool + cold-wake retry (`db.ts`), in-memory dev/test fallback (`memory-store.ts`), S3 storage (`s3.ts`), Cognito OAuth (`cognito.ts`), Bedrock/Polly SDK bridge (`bridge.ts`).
* `src/core/` — App config & `APP_PREFIX` (`app-config.ts`), write-only encrypted secrets (`secrets-store.ts`, `secrets-catalog.ts`), smart retries (`retry.ts`), structured logging (`logger.ts`), SSRF/net guard (`net-guard.ts`), Zod schemas (`zod-schemas.ts`).
* `src/mcp/` — MCP JSON-RPC 2.0 server (`server.ts`), OAuth 2.1 token/DCR engine (`auth.ts`), RBAC policy (`policy.ts`, `permissions-store.ts`).
* `src/runtime/` — JS runner, Python venv runner, IoC store & Mailbox Proxy, built-in shims, engines, lifecycle, readiness, quarantine, and ZIP bundler.
* `shims/` — Built-in manifests plus `shims/template/` (`amplify_js`) and `shims/template-python/` (`python_venv`).
* `migrations/` — Append-only PostgreSQL 17 migrations (all public tables have RLS enabled).
