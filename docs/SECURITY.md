# Security Policy

## Scope
Covers `src/app/`, `src/aistudio/`, `src/aws/`, `src/core/`, `src/mcp/`, `src/runtime/`, `migrations/`, and `shims/`.

## Core Security Boundaries
- **Zero-credential chat clients & MCP-first surface:** Chat clients interact exclusively via `/api/mcp` (Streamable HTTP, OAuth 2.1 + PKCE `S256`, optional **Amazon Cognito RBAC**, or `MCP_BEARER_TOKEN`) and never receive AWS keys, database credentials, OAuth refresh tokens, or third-party API keys.
- **Amplify-managed server-side secrets:** All OAuth credentials, API keys, and IAM keys are stored via `aws amplifygen3 var set <NAME> --secret -e <env>` and read strictly server-side. Never place secrets in `NEXT_PUBLIC_*` variables or source code.
- **Amazon Cognito RBAC (`src/aws/cognito.ts`, `src/mcp/policy.ts`):**
  - Verifies Cognito RS256 JWTs natively via `node:crypto` and JWKS (zero extra npm dependencies).
  - Enforces DB-backed roles (`viewer` < `free` < `paid` < `protected` < `admin`, plus explicit per-shim grants) stored in `public.shim_permissions`, `public.oauth_principals`, `public.oauth_clients`, and `public.oauth_settings`.
  - Protected shims (AWS `bedrock`, `polly`, `amplify-knowledge-base`, `youtube-upload`, `delegate`, `playwright`, custom `amplify_js`) require `protected` or explicit per-shim grant.
- **Operator authentication, read-only guest mode & signed downloads (`src/core/operator-auth.ts`, `src/core/workspace-status.ts`, `src/middleware.ts`):**
  - Amazon Cognito OAuth 2.1 + PKCE is the default operator sign-in for `/` (requiring `role === "admin"` in Postgres). Password/Basic Auth fallback is gated behind explicit `OPERATOR_PASSWORD_AUTH_ENABLED=true`.
  - When operator auth is active, `/` renders in **read-only guest preview** while protecting all mutating Server Actions, `/api/artifacts/[id]/download`, and `/api/shims/[id]/download`.
  - Set `LOCK_PUBLIC_READ=true` to enforce a hard `401` Basic Auth wall on `/` before rendering.
- **Sandboxed custom `.mjs`/`.js` shims (`src/runtime/js-runner.ts`, `src/core/zod-schemas.ts`, `src/runtime/format-spec.ts`):**
  - Executes inside `node:vm` with no `process`, `require`, `fs`, or `child_process` access and `codeGeneration: { strings: false, wasm: false }`.
  - Entrypoint filenames are strictly constrained to plain `.mjs`/`.js` filenames (no path separators, `..`, or control characters), and manifest arrays/source payloads are bounded.
  - `ctx.secrets` is frozen and strictly filtered to `manifest.secrets` minus a hard platform denylist covering AI keys, database/session secrets, AWS/Bedrock/Firebase/Amplify prefixes, and OAuth/operator secrets.
  - `ctx.fetch` uses DNS-rebinding-safe `pinnedFetch` (`src/core/net-guard.ts`), restricted to `manifest.network`.
- **Portable ZIP bundle export (`src/app/api/shims/[id]/download/route.ts`, `src/runtime/zip.ts`):**
  - Operator-authenticated only; validates identifiers, strips traversal/control characters/drive prefixes, caps archive entries (`64`) and uncompressed size (`10 MB`), and serves responses with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, and `Cache-Control: no-store`.
- **Database isolation & atomic spend guardrails:** Every `public` table enforces Postgres Row Level Security (`ENABLE ROW LEVEL SECURITY`). `src/core/spend-guard.ts` serializes budget debits with `pg_advisory_xact_lock`.
- **Automatic 3-hour per-tier shim quarantine (`src/runtime/tiers.ts`, `src/runtime/quarantine.ts`):** Dual-tier shims separate Free and Paid enablement and quota buckets. When either tier hits rate limits, quotas, or spend caps, only that tier is quarantined for 3 hours and auto-rechecked via `src/core/housekeeping.ts`.
- **Brute-force protection & redacted `/health`:** `signInOperatorAction` enforces a sliding-window lockout (`src/core/login-rate-limit.ts`), and `/health` redacts diagnostics for unauthenticated probes.
- **Cloud Firestore rules (`src/aistudio/firestore.rules`):** Default-deny, verified-email ownership isolation, strict schema bounds, validated with `npm run lint:rules`.

## Reporting a Vulnerability
Do not open a public GitHub issue for security vulnerabilities. Report them privately to the repository maintainers with reproduction steps, affected component, and potential impact.
