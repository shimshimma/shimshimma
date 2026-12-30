# Local Development & Verification

> Back to [README](../README.md) · Related: [Architecture](./architecture.md) · [Auth & Database](./auth-and-database.md) · [Deploy on Amplify](./deploy-amplify.md) · [Coding Practices](./coding-practices.md)

## Local Setup

### Option A: AI Studio / Shim Lab Mode (Zero-DB Default in AI Studio)

1. **Install dependencies:** `npm ci` (requires Node `>=22`).
2. **Run dev server:**
   ```bash
   npm run dev
   ```
   `npm run dev` defaults `SHIMSHIMMA_MODE` and `NEXT_PUBLIC_SHIMSHIMMA_MODE` to `aistudio` when unset or empty (and AI Studio preview `APP_URL` / Cloud Run hosts also auto-detect as `aistudio`). By default in `aistudio` mode (`SHIMSHIMMA_LAB_MODE` unset → `true`), `/` opens the minimal zero-DB **Shim Lab** (`src/aistudio/ShimLabView.tsx`), reading `shims/<slug>/{shim.json,index.mjs}` directly from disk, running tasks inside `node:vm`, previewing HTML/SVG/media/JSON live, and offering one-click `.zip` downloads via `/api/lab/download?shim=<slug>`.
3. **Full Studio inside AI Studio mode:** Pass `SHIMSHIMMA_LAB_MODE=false` to boot the full 3-workspace Studio (**Runs**, **Shims**, **Settings**) with the in-process store (`src/aistudio/store.ts`) and Cloud Firestore sync.

### Option B: Amplify / Local Postgres Mode

1. **Install dependencies:** `npm ci` (requires Node `>=22`).
2. **Database:** Start local Postgres and apply the single flattened v1 migration:
   ```bash
   psql "$DATABASE_URL" -f migrations/20261227000000_init_shimshimma.sql
   ```
3. **Environment:** Export variables in your shell (or temporarily copy [`.env.example`](../.env.example) to `.env.local` outside CI) with `SHIMSHIMMA_MODE=amplify`, `DATABASE_URL`, `MCP_OAUTH_SECRET`, and either Cognito (`COGNITO_*`) or opt-in password auth (`OPERATOR_PASSWORD_AUTH_ENABLED=true` + `OPERATOR_AUTH_PASSWORD`). Optionally set `MOCK_AWS_BRIDGE=true` to run Polly and Bedrock offline. To run without OAuth locally, set `MCP_OAUTH_ENABLED=false` and `MCP_REQUIRE_AUTH=false`.
4. **Run dev server:**
   ```bash
   SHIMSHIMMA_MODE=amplify NEXT_PUBLIC_SHIMSHIMMA_MODE=amplify npm run dev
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
