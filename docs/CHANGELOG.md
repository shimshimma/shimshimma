# Changelog

All notable changes to Shim Shimma are documented here.

## [1.0.0] - 2026-12-26
Initial self-contained v1.0.0 release of Shim Shimma for AWS Amplify Gen 3.

### Added (Hardening, Clearer Names & Polish)
- **Clearer shim names:** Renamed `eval` → `skill-eval` (**Skill Eval**) and `typst` → `typst-preparation` (**Typst Preparation**) across manifests, built-in handlers, registry, catalog, and baseline migration, keeping `eval`, `typst`, and `typst-typeset` aliases for legacy callers.
- **Exact tier quarantine recovery & smart Drive templates:** `recheckExpiredQuarantinedShims()` re-quarantines the exact expired tier(s) (`free` vs `paid`) and runs live OpenRouter credit checks (`liveQuotaCheck: true`). `catalog/index.json` includes per-tier status and switches OpenRouter templates to `:free` models when Paid is off or quarantined.
- **Security hardening:** Added sliding-window login rate limiting (`lib/login-rate-limit.ts`), unauthenticated `/health` redaction, `pinnedFetch` across all `lib/openrouter.ts` requests, and a `Content-Security-Policy` header in `next.config.ts`.
- **Modularity, UX & skill polish:** Extracted `lib/drive/client.ts` from `lib/google-drive.ts`, added one-click **Try** buttons on runnable **Workshop** rows, updated `skill/SKILL.md` for `quarantined_shims` and free/paid fallback, silenced Node's `MODULE_TYPELESS_PACKAGE_JSON` warning, and added an offline mock-DB runtime integration test for tier quarantine.

### Added (Separate Free & Paid Shim Tiers)
- **Client-safe tier model (`lib/shim-tiers.ts`):** Dual-tier tools (`openrouter`, `eval`, `web-read`, `bedrock`) track **Free** and **Paid** enablement and 3-hour quarantine state independently; `polly` is paid-only and zero-credential tools remain free-only.
- **OpenRouter & Web Read integration:** Added optional `tier: "free" | "paid"` on `openrouter.ask_model` and `openrouter.compare_models`; `:free` calls skip `debitSpend()` so spend caps never block free models; `web-read` falls back cleanly to keyless Jina Reader when paid API-key tier is off or quarantined.
- **Workshop toggles & Drive catalog:** Added `toggleShimTierAction` (`On`/`Off` per tier in **Workshop → Details**), `Free:`/`Paid:` status pills (redacted safely for read-only guests), `SHIM_PAID_TIER_DEFAULT`, and `quarantined_tiers` in `catalog/index.json`.

### Added (Strict Typing, Precompilation & Auto-Quarantine)
- **Strict TypeScript & type-aware ESLint:** Enabled `noUncheckedIndexedAccess`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `noUnusedLocals`, `noUnusedParameters`, and `forceConsistentCasingInFileNames` in `tsconfig.json`; enabled `projectService: true` type-aware ESLint rules (`no-floating-promises`, `no-misused-promises`, `await-thenable`, `no-explicit-any`, `consistent-type-imports`, `eqeqeq`, `no-eval`) with `--max-warnings=0`.
- **Ahead-of-time precompilation (`scripts/precompile_verify.mjs`):** Added `npm run precompile` as stage 4/6 of `npm run verify` — validates all manifests against strict Zod schemas, exercises every task's `example_inputs` against JSON schema and built-in `validate()` hooks, precompiles starter `.mjs` templates via `vm.Script` LRU cache (`precheckJsShimSource`), traps client/server module leaks, and verifies per-table SQL `ENABLE ROW LEVEL SECURITY`.
- **Automatic 3-hour shim quarantine (`lib/shim-quarantine.ts`):** Shims that hit upstream quotas, rate limits, throttling, or spend caps are quarantined (`readiness_status = 'quarantined'`), surfaced in `catalog/index.json` (`quarantined_shims`) and **Workshop** with countdown pills, and automatically re-checked after 3 hours (`SHIM_QUARANTINE_HOURS`).

### Added (Read-Only Guest Preview, Refactor & Polish)
- **Read-only guest mode + in-app Sign in:** When `OPERATOR_AUTH_PASSWORD` or `REQUIRE_OPERATOR_AUTH=true` is set, `/` renders a zero-interaction, redacted read-only studio (`lib/workspace-status.ts`) and unlocks full editing via a signed `HttpOnly` session cookie (`shimshimma_session`) from `SignInModal.tsx` (set `LOCK_PUBLIC_READ=true` for an optional hard `401` wall).
- **Modular Server Actions:** Split monolithic `app/actions.ts` (1,299 lines) into focused domain modules under `app/actions/` (`auth`, `drive`, `delegation`, `shims`, `playgrounds`, `shared`, `index`).
- **Editorial UI craft:** Added the overlapping-sheets `Shim Shimma` emblem, 3-column hairline snapshot ledger on **Home**, `Zero-key` & static task pills in **Workshop**, bespoke PDF/Note/Image gallery artwork for read-only Library previews, and subtle reduced-motion-safe entrance transitions.
- **Documentation refresh:** Rewrote `README.md` with quick-start stories and grouped zero-credential vs. optional bridges; updated `SECURITY.md`, `PRODUCTION_RUNBOOK.md`, `.env.example`, and `AGENTS.md`.

### Added (Zero-Credential Open API Shims)
- **`web-read@1.0.0`** (`read_url` via Jina Reader): fetches live public webpages as clean Markdown + `page.md` artifact with SSRF target validation and DNS-pinned `pinnedFetch` (optional `JINA_API_KEY` increases rate limits).
- **`link-check@1.0.0`** (`check_links` via HTTP + Internet Archive Wayback): verifies 1–25 citation URLs with per-hop SSRF-safe redirect tracking, HTML `<title>` extraction, and Wayback snapshot lookup.
- **`dep-audit@1.0.0`** (`scan_lockfile` via OSV.dev): parses `package-lock.json` (v1/v2/v3), `package.json`, `requirements.txt`, `go.mod`, `Cargo.lock`, `poetry.lock`, and `uv.lock` (inline, Drive-staged, or explicit `packages`) and queries OSV.dev for known advisories and fixed versions.

### Highlights
- **Single self-contained app:** Runs entirely inside AWS Amplify Gen 3 (Next.js 15 App Router + Managed Postgres + optional S3 backups) with three independent in-app loops under Postgres session advisory locks: Inbox Loop (`20s`), Shim Sync Cycle (`30s`), and Heartbeat Loop (`60s`).
- **Editorial Paper & Ink UI:** Three focused spaces — **Home** (`HomeDesk.tsx`), **Library** (`AssetsLibrary.tsx` + `AssetQuickLook.tsx`), and **Workshop** (`WorkshopPanel.tsx` + `ShimEditorModal.tsx`) — plus a **Settings & status** drawer (`SettingsDrawer.tsx`) with light **Paper** and warm charcoal **Night** modes.
- **10 clean v1 built-in shims:** `amplify-knowledge-base`, `bedrock`, `delegate`, `eval`, `openrouter`, `pip`, `playwright`, `polly`, `typst`, and `youtube-upload` — each mapped 1-to-1 across `shims/<name>/shim.json`, `lib/shims/builtins/<name>.ts`, `lib/shims/registry.ts`, `shimshimma-bus/catalog/tasks.json`, and the single baseline migration (`migrations/20261227000000_init_shimshimma.sql`).
- **Aligned code & module names:** Core modules mirror the UI and shim names (`lib/pip.ts`, `lib/typst.ts`, `lib/playwright.ts`, `lib/eval.ts`, `lib/shim-store.ts`, `lib/library.ts`), playgrounds (`TypstPlayground`, `PlaywrightPlayground`, `PipPlayground`, `EvalPlayground`), and Server Actions (`delegateTaskAction`, `runTypstAction`, `runPlaywrightAction`, `runPipAction`, `runEvalAction`).
- **Cross-chat passthrough delegation:** Native skill and AWS Quick flow handoffs via `delegate@1.0.0`, single-read `catalog/index.json` router, per-client `outbox/<client_id>/pending.json`, forgiving envelope normalization (with client and legacy shim slug aliases), and bare-`shimshimma` startup triage in `skill/SKILL.md`.
- **Single baseline SQL schema with RLS:** `migrations/20261227000000_init_shimshimma.sql` defines all 14 active tables, indexes, `ENABLE ROW LEVEL SECURITY` policies, and all 10 built-in shim seeds.
- **Hardened security & sandbox:** Fail-closed `DRIVE_WEBHOOK_TOKEN` webhook verification, optional Basic Auth / Amplify OIDC operator auth with signed artifact download URLs, DNS-rebinding-safe `pinnedFetch`, hardened `node:vm` sandbox for custom `.mjs`/`.js` shims, atomic single-refund spend guard, and optional SHA-256 binary checks for `uv` and `ffmpeg`.
- **Open-source readiness:** Added `.env.example`, removed hardcoded personal email/preview URLs, fixed `skill/shimshimma/` Drive mirror folder naming, replaced internal `chamuyo` naming with `eval-runs`/`run_log_path`, and rewrote `README.md`, `PRODUCTION_RUNBOOK.md`, `SECURITY.md`, `CONTRIBUTING.md`, and `AGENTS.md`.
- **Automated verification & CI:** 5-stage `npm run verify` gate (`scripts/clean_room_verify.sh`), `scripts/verify_shims.mjs` parity checker, zero-dependency Node test suite (`tests/*.test.ts`), and `.github/workflows/ci.yml`.
