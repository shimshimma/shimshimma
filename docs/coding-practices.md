# Watch-Outs, Pitfalls & Coding Practices

> Back to [README](../README.md) · Related: [Architecture](./architecture.md) · [Auth & Database](./auth-and-database.md) · [Deploy on Amplify](./deploy-amplify.md) · [Local Development](./local-development.md)

## Critical Watch-Outs & Pitfalls

1. **Lazy async Postgres pool (`src/aws/db.ts`):** Never construct a `pg.Pool` eagerly at module import time — `next build` imports route modules when collecting page data and will crash if DB env vars are absent. `src/aws/db.ts` also rotates `@aws-amplifygen3/db-js` IAM relay pools every 40 minutes before the 1-hour token expires.
2. **Client/Server import boundary (`scripts/precompile_verify.mjs`):** Any `"use client"` file under `src/app/` or `src/aistudio/` that transitively value-imports server-only modules (`pg`, `node:vm`, `src/aws/db.ts`, `src/aws/s3.ts`, `src/aws/bridge.ts`, `src/aws/cognito.ts`, `src/mcp/auth.ts`, `src/mcp/server.ts`, `src/core/workspace-status.ts`, etc.) fails `npm run precompile`. Keep `src/mcp/policy.ts`, `src/core/client-alias.ts`, `src/core/task-pace.ts`, `src/core/ui-labels.ts`, and `src/core/client-roles.ts` Node/DB-free, and use `import type` for server types.
3. **Next.js config, security headers & CSP (`next.config.ts`, `src/middleware.ts`):** Keep `pg`, `playwright-core`, `@sparticuz/chromium-min`, and `webm-muxer` in `serverExternalPackages`. OAuth authorize HTML must contain zero inline scripts. Keep `src/middleware.ts` Edge-compatible (Amplify Gen 3 OpenNext rejects Node-runtime middleware below Next 16.2), emitting `Strict-Transport-Security` on HTTPS and gating `WWW-Authenticate: Basic` behind `OPERATOR_PASSWORD_AUTH_ENABLED=true`. Return `Cache-Control: no-store` from `/health` and `errorResponse()`, redact 5xx details in production, and emit `ETag` + `304 Not Modified` on `/api/artifacts/[id]/download`.
4. **4-way built-in shim parity:** Adding or changing an `aws_bridge` shim requires matching updates in:
   - `shims/<name>/shim.json`
   - `src/runtime/builtins/<name>.ts` (with static `tasks: [...]`)
   - `src/runtime/registry.ts`
   - seeded SQL in `migrations/*.sql`
   (`npm run precompile` also verifies every task's `example_inputs` passes `validate()`.)
5. **Custom JS shim sandbox (`src/runtime/js-runner.ts`):** Uploaded `.js`/`.mjs` shims run inside `node:vm` with a 512 KB source limit, blocked patterns (`process.env`, `child_process`, `require(`, dynamic `import(`, `new Function`, `eval(`), and a strict secret denylist. All outbound fetches must use SSRF- and DNS-rebinding-safe `pinnedFetch` (`src/core/net-guard.ts`).
6. **Amplify platform limits:** 4 KB max merged env vars; 6 MB max HTTP request body through compute (use `upload_file` `mode: "presigned_url"` for larger uploads).
7. **Anti-regression guards (`scripts/verify_shims.mjs`):** CI fails if `src/lib/`, `src/shims/`, root `aistudio/`, `shims/stl-studio/`, `src/lib/stl-engine.ts`, `control-plane/`, `shimshimma-bus/`, removed Google Drive files, or any of the 6 retired shims (`dep-audit`, `link-check`, `pip`, `skill-eval`, `typst-preparation`, `web-read`) reappear.

## Coding Practices & Repository Rules

- **Strict typing & linting:** Zero TypeScript errors (`tsc --noEmit`) and zero ESLint warnings (`--max-warnings=0`). Validate inputs with Zod and JSON Schema.
- **Offline unit tests:** Use Node's built-in `node:test` under `tests/` (mirroring `src/`: `aws/`, `aistudio/`, `core/`, `mcp/`, `runtime/`, `ui/`, plus `support/` loaders); never rely on live network calls.
- **No external pull requests / forking:** This source-available repository (`MITNC-1.0`) does not accept external PRs. Unsolicited PRs will be closed without review; fork under [LICENSE.txt](../LICENSE.txt) if customizing.
- **Secret-free repo & PII scrubbing:** Never commit `.env*` (except `.env.example`), `.secrets/`, `amplify.local.json`, `/.amplify/`, API keys, tokens, personal emails, or hardcoded preview URLs.
- **Licensing (`MITNC-1.0`):** Original code uses `SEE LICENSE IN LICENSE.txt` / `LicenseRef-MITNC-1.0`. Preserve third-party upstream notices and keep automated agent fleets on non-Claude CLIs (`agy`, Codex, OpenCode).
- **Production safety:** Never run `aws amplifygen3 deploy -e production`, production rollbacks, database drops/resets, or destructive deletes without explicit user confirmation.
- **Before merging:** Always pass `npm run verify` and `npm run lint:rules`.
