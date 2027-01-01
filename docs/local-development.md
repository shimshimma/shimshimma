# Local Development

## Prerequisites

* **Node.js 22+** and **npm**
* **Python 3.10+** (and optionally [`uv`](https://docs.astral.sh/uv/) for fast isolated virtualenv creation) for running `python_venv` shims

## Running Locally

```bash
npm install
cp .env.example .env.local
npm run dev
```

* By default `npm run dev` sets `SHIMSHIMMA_MODE=local`, which uses the in-memory Postgres-compatible store (`src/aws/memory-store.ts`) when `DATABASE_URL` is unset.
* To test against a real local PostgreSQL 17 database, set `DATABASE_URL` in `.env.local` and run the SQL migrations in `migrations/`.

## Verification & Tests

```bash
npm run verify:shims   # Validates all shims/*/shim.json & registry parity
npm run precompile     # Static contract & client/server boundary checks
npm test               # Runs all unit & integration tests
npm run typecheck      # Strict TypeScript check
npm run lint           # Type-aware ESLint (--max-warnings=0)
npm run build          # Production Next.js build
```
