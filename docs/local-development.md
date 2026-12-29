# Local Development & Verification

> Back to [README](../README.md) · Related: [Architecture](./architecture.md) · [Auth & Database](./auth-and-database.md) · [Deploy on Amplify](./deploy-amplify.md) · [Coding Practices](./coding-practices.md)

## Local Setup

### Option A: AI Studio / Zero-Postgres Mode

1. **Install dependencies:** `npm ci` (requires Node `>=22`).
2. **Run dev server:**
   ```bash
   SHIMSHIMMA_MODE=aistudio NEXT_PUBLIC_SHIMSHIMMA_MODE=aistudio npm run dev
   ```
   Starts the Studio UI and `/api/mcp` on port **`3000`** (`0.0.0.0`).
   - All 8 active built-in shims are seeded automatically in `src/aistudio/store.ts` — no local Postgres required.
   - Open **Runs** (`?tab=runs`) to monitor live activity, approve held jobs, browse inline **Outputs**, or pop out a companion window (`?popout=1`).
   - Open **Shims** (`?tab=shims`) to use the Workbench (`Try` with Playwright playground & quick-run, `Access & Health`, and portable ZIP export/upload).
   - Open **Settings** (`?tab=settings`) to configure **General & Runtime** (appearance, workbench layout defaults, Cloud Firestore sync with Google Sign-In), **Connections & Assistants**, **Access & OAuth**, and **Health & Spend**.
   - MCP OAuth is optional and defaults to open access when no `MCP_OAUTH_SECRET` or `MCP_BEARER_TOKEN` is set.

### Option B: Amplify / Local Postgres Mode

1. **Install dependencies:** `npm ci` (requires Node `>=22`).
2. **Database:** Start local Postgres and apply the single flattened v1 migration:
   ```bash
   psql "$DATABASE_URL" -f migrations/20261227000000_init_shimshimma.sql
   ```
3. **Environment:** Export variables in your shell (or temporarily copy [`.env.example`](../.env.example) to `.env.local` outside CI) with `SHIMSHIMMA_MODE=amplify`, `DATABASE_URL`, `MCP_OAUTH_SECRET`, and either Cognito (`COGNITO_*`) or opt-in password auth (`OPERATOR_PASSWORD_AUTH_ENABLED=true` + `OPERATOR_AUTH_PASSWORD`). Optionally set `MOCK_AWS_BRIDGE=true` to run Polly and Bedrock offline. To run without OAuth locally, set `MCP_OAUTH_ENABLED=false` and `MCP_REQUIRE_AUTH=false`.
4. **Run dev server:**
   ```bash
   npm run dev
   ```
   The Studio UI and `/api/mcp` listen on port **`3000`**.

## Verification Commands

| Command | What it checks |
| --- | --- |
| `npm run verify:shims` | v2.0 manifests, 1-to-1 built-in registry parity, migration seed parity, anti-regression guards, template smoke run |
| `npm run precompile` | Strict Zod manifest validation, `example_inputs` checks, `node:vm` template precompile, `"use client"` boundary trace, per-table RLS check, JSON config parse |
| `npm test` | Zero-dependency `node:test` suite (`tests/**/*.test.ts`, mirroring `src/`) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | `eslint src tests --max-warnings=0` |
| `npm run lint:rules` | `ESLINT_RULES=1 eslint src/aistudio/firestore.rules` via `@firebase/eslint-plugin-security-rules` |
| `SKIP_BUILD=1 bash scripts/clean_room_verify.sh` | Fast full gate without `next build` |
| `npm run verify` | Full 6-stage clean-room gate including `next build` |

> **Important:** Stage 1 of [`scripts/clean_room_verify.sh`](../scripts/clean_room_verify.sh) intentionally fails if `.env`, `.env.local`, or `.env.*.local` exists anywhere in the repo tree. Export variables in your shell or temporarily move `.env.local` outside the repo before running `npm run verify`.
