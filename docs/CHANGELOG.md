# Changelog

## v2.1.0 (2027-01-01)
* **Per-Shim Python Virtualenv Support (`python_venv`):** Added `src/runtime/python-runner.ts`, `shims/template-python/`, `hello-python` blueprint, and workbench Python templates with isolated per-shim `uv`/`venv` caching and automatic IoC OpenAI proxy wiring.
* **Admin Write-Only Encrypted Keys (`public.app_secrets`):** Added AES-256-GCM + AAD-bound database key storage (`src/core/secrets-store.ts`), browser-safe catalog (`src/core/secrets-catalog.ts`), admin server actions, and **Settings -> Keys** UI.
* **Shim Inversion of Control (IoC) Hardening:** Added universal localhost OpenAI-compatible Mailbox Proxy (`src/runtime/ioc-mailbox-proxy.ts`) with hybrid routing, 42-second per-call budgeting on both start and resume, `RUNNING` polling, and JSON ticket validation (`validation_fail` deltas).
* **Multi-Artifact MCP & Studio Rendering:** Added `src/mcp/media-response.ts` (prioritized MCP 2025-06-18 blocks with `annotations`, real filenames, direct S3 presigned URLs, and external Three.js URL resolution) and hardened `MediaPreview.tsx` (safe zero-XSS Markdown/CSV rendering, removed same-origin HTML Blob tab XSS, same-origin fetch preference, and media error recovery).
* **MCP Connection Stability & Strict Auth:** Permanently removed anonymous MCP access, added `POST /` -> `/mcp` middleware rewrite, fixed `Authorization: Basic` token-refresh parsing, and added 25s stale-while-error permissions caching.
* **Public Demo Mode & 3-Day Cleanup:** When `MCP_OAUTH_ENABLED=false`, Studio runs in read-only live preview with direct S3 presigned URLs, uploads/authoring are locked, local-AI web Try is disabled, and runs/S3 artifacts auto-purge after 3 days (`housekeeping.ts`, `POST /api/cron/cleanup`, `./setup.sh schedule-cleanup`).
* **Multi-Server Amplify Discovery & Cleanup:** Removed hardcoded `"shim"` app name from `amplify.jsonc` and `setup.sh`, added live `./setup.sh servers`, `use <app>`, `public-core`, `install-shim`, `clone-shim`, and `cleanup-runs`, and removed chat delegation (`delegate`) and unused legacy stacks.

## v2.0.0
* Flattened self-contained AWS Amplify Gen 3 Next.js 15 runtime with PostgreSQL 17, Amazon S3, and Amazon Cognito OAuth 2.1.
