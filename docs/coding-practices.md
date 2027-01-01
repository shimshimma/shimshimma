# Coding Practices

1. **Strict TypeScript & Zero Warnings:** No `any`, no floating promises, inline type imports (`consistent-type-imports`), and strict `===` equality enforced via `eslint.config.mjs`.
2. **Client/Server Import Boundary:** `"use client"` components must never import `pg`, `node:crypto`, `@/aws/*`, or `@/core/secrets-store`. Use browser-safe modules (`@/core/secrets-catalog`, `@/core/media`, `@/core/ui-labels`).
3. **Smart Retries by Default:** All upstream AI/HTTP/AWS calls should use `withSmartRetry` or `fetchWithSmartRetry` from `src/core/retry.ts` so transient `429`/`5xx`/throttling errors back off cleanly while `4xx` validation/auth errors fail fast.
4. **Secret Hygiene:** Never log raw secrets, tokens, or connection strings. Use `ctx.logger.*` or `src/core/logger.ts` and validate all custom shim secret declarations with `validateShimSecretsPolicy`.
5. **Isolated Python Execution:** Never install packages into the global Python environment. All `python_venv` shims must run through `src/runtime/python-runner.ts` with validated package specifiers and per-shim virtualenvs.
