# ShimShimma

ShimShimma is a self-contained **MCP-first studio and shim runtime** built on **Next.js 15 App Router** and **AWS Amplify Gen 3** (Serverless PostgreSQL 17, Amazon S3, and Amazon Cognito OAuth 2.1).

It gives connected AI chat clients (Gemini, Claude, Meta Muse, AWS Quick, and any MCP client) a single endpoint (`/mcp`) to discover, author, and run **JavaScript (`amplify_js`)**, **isolated Python virtualenv (`python_venv`)**, and **AWS bridge (`aws_bridge`)** shims—plus **Shim Inversion of Control (IoC)** so unmodified libraries can route LLM calls back to your chat client's subscription quota.

## Core Capabilities

* **Isolated Python Virtualenv Shims (`python_venv`):** Author `.py` shims with per-shim content-hashed `uv` / `python3 -m venv` isolation, validated PyPI `packages`, secret scrubbing, and automatic `OPENAI_BASE_URL` wiring to the IoC Mailbox Proxy.
* **Sandboxed JavaScript Shims (`amplify_js`):** Author `.mjs` / `.js` shims executed in Node's `node:vm` sandbox with strict secret/network allowlisting and structured multi-level `ctx.logger.*`.
* **Shim Inversion of Control (`step_run` + Localhost Mailbox Proxy):** Unmodified OpenAI-compatible Python or JS libraries (`google-adk`, `strands`, `dspy`, `instructor`, etc.) run against `http://127.0.0.1:<port>/v1/chat/completions`, parking `chat_bot` calls as durable PostgreSQL tickets (`ioc_runs` / `ioc_deltas`) while optionally forwarding bulk rollouts (`config.routing.external_rollout_model`) to Cloudflare Workers AI or OpenRouter.
* **Rich Multi-Artifact Rendering (MCP & Studio):**
  * **MCP 2025-06-18:** Prioritizes user-facing artifacts with `annotations`, native `image`/`audio` blocks, direct presigned S3 `resource_link`s for video/PDF/3D meshes, and embedded text `resource` blocks for Three.js/HTML (with absolute `/vendor/three/` URLs), Markdown, SVG, and code.
  * **Studio UI:** Sandboxed iframe preview for interactive Three.js/HTML (opaque origin, no same-origin tab popout), safe zero-XSS Markdown and CSV table renderers, JSON pretty-printing, and video/audio/image error recovery.
* **Write-Only Encrypted Keys (`Settings -> Keys`):** Admins can store, rotate, and clear provider and custom shim keys (YouTube OAuth, OpenRouter, Cloudflare AI, AWS bridge keys, custom keys) in `public.app_secrets` encrypted at rest with AES-256-GCM + AAD binding. Stored values can never be viewed again.
* **Private & Public Multi-Server CLI (`./setup.sh`):** Live-discovers Amplify apps (`./setup.sh servers`), switches active servers (`./setup.sh use <app>`), provisions private (`core`) or public read-only demo (`public-core` + 3-day run cleanup) servers, and manages shims directly at the DB + S3 level (`install-shim`, `clone-shim`, `cleanup-runs`).

## Built-In Shims

| Shim | Runtime | Purpose |
| :--- | :--- | :--- |
| `amplify-knowledge-base` | `aws_bridge` | Full-text document storage & retrieval backed by PostgreSQL + S3 |
| `bedrock` | `aws_bridge` | Amazon Bedrock Converse & model discovery (smart retries) |
| `claymation` | `amplify_js` | Interactive 3D Three.js claymation scene builder & vision generation |
| `codebuild-verify` | `aws_bridge` | Runs `npm ci` + `npm run verify` on an uploaded `.zip` inside isolated AWS CodeBuild |
| `cloudflare-ai` | `aws_bridge` | Cloudflare Workers AI inference & model comparison |
| `openrouter` | `aws_bridge` | Multi-model chat & comparison via OpenRouter |
| `playwright` | `aws_bridge` | Headless browser scripting & video capture |
| `polly` | `aws_bridge` | Amazon Polly text-to-speech (IAM role or bridge keys) |
| `youtube-upload` | `aws_bridge` | YouTube Data API v3 upload & metadata management |

Artifact-first conversational starter templates live in `shims/template/` (`amplify_js`) and `shims/template-python/` (`python_venv`).

## Quick Start

### Local Development
```bash
npm install
cp .env.example .env.local
npm run dev
```

### AWS Amplify Gen 3 Setup
```bash
./setup.sh servers          # List Amplify apps in your AWS account
./setup.sh use <app>        # Select active app (.shimshimma.active)
./setup.sh core             # Private server: S3 + Cognito OAuth
./setup.sh public-core      # Public demo server: S3 + OAuth off (read-only UI) + 3-day cleanup
./setup.sh codebuild        # Optional: provision isolated AWS CodeBuild zip verifier
./setup.sh agentcore        # Optional: provision PUBLIC Bedrock AgentCore Code Interpreter for python_venv shims
./setup.sh deploy           # One-command deploy (pass --verify to run npm run verify first)
./setup.sh status           # Check live Amplify readiness
```

## Documentation

| Document | Scope |
| :--- | :--- |
| [docs/architecture.md](docs/architecture.md) | Runtimes (`amplify_js`, `python_venv`, `aws_bridge`), Shim IoC, multi-artifact rendering, and repo map |
| [docs/auth-and-database.md](docs/auth-and-database.md) | OAuth 2.1 / Cognito RBAC, OAuth-off read-only preview mode, PostgreSQL 17, and write-only `app_secrets` |
| [docs/deploy-amplify.md](docs/deploy-amplify.md) | Multi-server Amplify Gen 3 setup, `./setup.sh`, S3 presigned URLs, and 3-day demo cleanup |
| [docs/local-development.md](docs/local-development.md) | Local development, Python venv setup, and running tests |
| [docs/coding-practices.md](docs/coding-practices.md) | Strict TypeScript, client/server boundaries, and verification gates |
| [docs/SECURITY.md](docs/SECURITY.md) | Threat model, AES-256-GCM secret storage, iframe/VM/venv sandboxing, and SSRF protection |
| [docs/CHANGELOG.md](docs/CHANGELOG.md) | Release history |
