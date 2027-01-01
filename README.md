# ShimShimma

ShimShimma is a self-contained **MCP-first studio and shim runtime** built on **Next.js 15 App Router** and **AWS Amplify Gen 3** (Serverless PostgreSQL 17, Amazon S3, and Amazon Cognito OAuth 2.1).

It gives connected AI chat clients (Gemini, Claude, Meta Muse, AWS Quick, and any MCP client) a single authenticated endpoint (`/mcp`) to discover, author, test, and run **JavaScript (`amplify_js`)**, **isolated Python virtualenv (`python_venv`)**, **AWS bridge (`aws_bridge`)**, and **delegated (`client_shim`)** shims—plus **Shim Inversion of Control (IoC)** so off-the-shelf libraries can route LLM calls back to your chat client's subscription quota.

## Core Capabilities

* **Isolated Python Virtualenv Shims (`python_venv`):** Author `.py` shims with per-shim content-hashed `uv` / `python3 -m venv` isolation, validated PyPI `packages`, secret scrubbing, and automatic `OPENAI_BASE_URL` wiring to the IoC Mailbox Proxy.
* **Sandboxed JavaScript Shims (`amplify_js`):** Author `.mjs` / `.js` shims executed in Node's `node:vm` sandbox with strict secret/network allowlisting and structured multi-level `ctx.logger.*`.
* **Shim Inversion of Control (`step_run` + Localhost Mailbox Proxy):** Any OpenAI-compatible Python or JS library (`google-adk`, `strands`, `dspy`, `instructor`, etc.) can run unmodified against `http://127.0.0.1:<port>/v1/chat/completions`, parking `chat_bot` calls as durable PostgreSQL tickets (`ioc_runs` / `ioc_deltas`) while optionally forwarding bulk rollouts (`config.routing.external_rollout_model`) to Cloudflare Workers AI or OpenRouter.
* **Write-Only Encrypted Keys (`Settings -> Keys`):** Admins can store, rotate, and clear provider and custom shim keys (YouTube OAuth, OpenRouter, Cloudflare AI, AWS bridges, custom keys) in `public.app_secrets` encrypted at rest with AES-256-GCM + AAD binding. Stored values can never be viewed again.
* **Smart AI Retries & Cold-Wake Resilience:** Exponential backoff with full jitter, `Retry-After` handling, and status classification across Bedrock, Polly, OpenRouter, Cloudflare AI, YouTube OAuth, and Serverless PostgreSQL 17 cold-wake (`57P03` / HTTP `503`).
* **Prefix-Aware Infrastructure Setup (`./setup.sh`):** Prompts for an app prefix (`APP_PREFIX`, persisted in `.shimshimma.prefix`) and applies it consistently across your Amplify app, S3 bucket/integration, Cognito User Pool/client/domain, Bedrock integration, and Polly IAM role/user.

## Built-In Shims

| Shim | Runtime | Purpose |
| :--- | :--- | :--- |
| `amplify-knowledge-base` | `aws_bridge` | Full-text and semantic document retrieval backed by PostgreSQL |
| `bedrock` | `aws_bridge` | Amazon Bedrock Converse & model discovery (smart retries) |
| `claymation` | `amplify_js` | 3D claymation scene builder & vision generation |
| `cloudflare-ai` | `aws_bridge` | Cloudflare Workers AI inference & model comparison |
| `delegate` | `client_shim` | Async cross-client task delegation mailbox (`down` / `list_tasks` / `complete_task`) |
| `openrouter` | `aws_bridge` | Multi-model chat & comparison via OpenRouter |
| `playwright` | `aws_bridge` | Headless browser scripting & capture |
| `polly` | `aws_bridge` | Amazon Polly text-to-speech (IAM role or bridge keys) |
| `youtube-upload` | `aws_bridge` | YouTube Data API v3 upload & metadata management |

Starter templates for custom shims live in `shims/template/` (`amplify_js`) and `shims/template-python/` (`python_venv`).

## Quick Start

### Local Development
```bash
npm install
cp .env.example .env.local
npm run dev
```
Without `DATABASE_URL`, local dev uses the in-memory Postgres-compatible store (`src/aws/memory-store.ts`).

### AWS Amplify Gen 3 Setup
```bash
./setup.sh core       # Prompts for APP_PREFIX (saved to .shimshimma.prefix), sets up S3 + Cognito
./setup.sh bedrock    # Connects Amplify Bedrock integration
./setup.sh status     # Checks live Amplify readiness
```

## Documentation

| Document | Scope |
| :--- | :--- |
| [docs/architecture.md](docs/architecture.md) | System architecture, runtimes (`amplify_js`, `python_venv`, `aws_bridge`, `client_shim`), Shim IoC, and repo map |
| [docs/auth-and-database.md](docs/auth-and-database.md) | OAuth 2.1 / Cognito RBAC, PostgreSQL 17 schema, write-only `app_secrets`, and cold-wake retries |
| [docs/deploy-amplify.md](docs/deploy-amplify.md) | AWS Amplify Gen 3 deployment, `setup.sh` prefixing, and environment variables |
| [docs/local-development.md](docs/local-development.md) | Local development, Python venv setup, and running tests |
| [docs/coding-practices.md](docs/coding-practices.md) | Strict TypeScript, client/server boundaries, and verification gates |
| [docs/SECURITY.md](docs/SECURITY.md) | Threat model, AES-256-GCM secret storage, sandboxing, and SSRF protection |
| [docs/CHANGELOG.md](docs/CHANGELOG.md) | Release history |
