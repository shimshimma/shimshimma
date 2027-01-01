# Changelog

## v2.1.0 (2027-01-01)
* **Per-Shim Python Virtualenv Support (`python_venv`):** Added `src/runtime/python-runner.ts`, `shims/template-python/`, `hello-python` blueprint, and workbench Python templates with isolated per-shim `uv`/`venv` caching and automatic IoC OpenAI proxy wiring (without shipping a built-in `pip` shim).
* **Admin Write-Only Encrypted Keys (`public.app_secrets`):** Added AES-256-GCM + AAD-bound database key storage (`src/core/secrets-store.ts`), browser-safe catalog (`src/core/secrets-catalog.ts`), admin server actions, and **Settings -> Keys** UI for YouTube, OpenRouter, Cloudflare AI, AWS bridges, and custom shim keys.
* **Shim Inversion of Control (IoC) Hardening:** Added universal localhost OpenAI-compatible Mailbox Proxy (`src/runtime/ioc-mailbox-proxy.ts`) with hybrid routing, 42-second per-call budgeting on both start and resume, `RUNNING` polling, and JSON ticket validation (`validation_fail` deltas).
* **Smart AI Retries & DB Cold-Wake Resilience:** Added `src/core/retry.ts` (`withSmartRetry` / `fetchWithSmartRetry`) wired across Bedrock, Polly, OpenRouter, Cloudflare AI, YouTube OAuth, and IoC rollouts, plus `withColdWakeRetry` in `src/aws/db.ts`.
* **Setup App Prefix:** Updated `setup.sh` to prompt for and persist `APP_PREFIX` in `.shimshimma.prefix` and prefix all AWS/Amplify resources consistently.
* **Codebase & Docs Cleanup:** Removed unused third-party lab/sync stacks and dependencies in favor of a lean in-memory local fallback (`src/aws/memory-store.ts`) and rewrote documentation for accuracy.

## v2.0.0
* Flattened self-contained AWS Amplify Gen 3 Next.js 15 runtime with PostgreSQL 17, Amazon S3, Amazon Cognito OAuth 2.1, and 8 core shims.
