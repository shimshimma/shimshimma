# Shim Shimma

An easy to deploy connector ([MCP Server](https://modelcontextprotocol.io/)) that adds missing superpowers to your AI chat personal assistants.

Entry in the [AWS Amplify Your Ideas Hackathon](https://builder.aws.com/build/hackathons/f6996585-e410-3e91-911c-cffaf779e7ae/amplify-your-ideas).

## Shims: The missing key

Do you hate it when you hit little 'sorry, no can do' walls using AI assistants like [AWS Quick](https://aws.amazon.com/quick/), [Muse](https://muse.ai/), [Claude Duet](https://claude.com/product/claude-duet), [ChatGPT Dot](https://chatgpt.com/dots/), and [Gemini Agent](https://gemini.google.com/)? What if there was a way to insert custom functionlaity you want back into your conversations with AI?

That's where *Shims* come in. A shim is a little piece of functionality you invoke somewhere else to fill the gap. Think of them as clever little remore procedure calls that you can insert in your chats.  A cool way to [polyfill](https://developer.mozilla.org/en-US/docs/Glossary/Polyfill) a missing interaction.

An agent is something that often runs autonomously you fully control in some powerful machine somewhere. A skill is somethingn that runs inside your personal assistant's sandbox. Think of a shim as something in between, an interaction that runs in another machine but is better designed for that simple interaction used in chat. It's not a bunch of commands, it just takes an input and gives you a response. 

# Types of Shims

## 1. To Other AI Assistants

![No Shims vs Shims — Delegate Shim workflow across Muse, Gemini Agent, and Claude](docs/images/delegate-shim.webp)
(Note: free tier, Gemini can generate videos in a paid tier)

A [delegate shim](shims/delegate/shim.json) sends requests to other chat agents and returns them to your context. In [Claude](https://claude.ai/), ask [Gemini](https://gemini.google.com/) or Muse for an image. In Gemini, ask AWS Quick for game ideation. Mix and match. Make a soundtrack in Gemini with [Lyria](https://deepmind.google/models/lyria/), combine it with free videos from Muse. No more copy and pasting zip files on your phone in the freezing Safeway parking lot cursing at life.

## 2. AWS Superpowers

[Polly](https://aws.amazon.com/polly/) is a text to speech engine. [Bedrock](https://aws.amazon.com/bedrock/) lets you try models better than the free tiers of Claude, Gemini, or Muse, plus a [knowledge base](https://aws.amazon.com/bedrock/knowledge-bases/). Later: [Strands Agents](https://strandsagents.com/), [Agent Core](https://aws.amazon.com/bedrock/agentcore/), [Agentic RAG](https://aws.amazon.com/what-is/retrieval-augmented-generation/), or [SageMaker](https://aws.amazon.com/sagemaker/) GPUs for 3D models. Maybe if I win the hackathon I can try those (hint hint nudge nudge judges).

## 3. Make Your Own Adventure

Free tiers lack tools like [recording a browser session](shims/playwright/shim.json), and paid tiers won't let you install Python libraries. Shim Shimma stores API keys outside shims, lets you install your own [Python libraries](shims/pip/shim.json), and combines them into robust shims.

# Solving the MCP Server problem with AWS Amplify

I started thinking [Google Drive](https://workspace.google.com/products/drive/) was my holy grail. Awesome for Muse and Gemini. Got super cocky thinking that was my winning solution. Then I tried Claude and hit a wall. Drive was twenty bucks a month.

Went down a rabbit hole, did weird iterations, [shaved a lot of yaks](https://en.wiktionary.org/wiki/yak_shaving). All of a sudden I discovered the connector tab next to my skills tab. Plug in a URL and your assistant gains superpowers.

I'm an AI newbie. MCP servers sounded like a nightmare. Stable domain, [OAuth](https://oauth.net/2.1/) in front. Chaos. Panic. Turns out [AWS Amplify Gen 3](https://docs.amplify.aws/) solves this with a persistent URL.

Did I want people wiping out my AWS credits on Bedrock calls to spite some old dumb dude? AWS integrates OAuth into [Amplify](https://aws.amazon.com/amplify/) via [Cognito](https://aws.amazon.com/cognito/). It lets me share a demo URL while protecting my stuff with OAuth credits. Surprisingly simple.

## Examples of the shims I've built for this hackathon

| Shim | Category | What it does |
| --- | --- | --- |
| [`web-read`](shims/web-read/shim.json) | Web & Research | Fetches any live webpage as clean Markdown via Jina Reader (zero-key ready). |
| [`playwright`](shims/playwright/shim.json) | Web & Research | Drives a headless Chromium session and records smooth website walkthrough videos. |
| [`link-check`](shims/link-check/shim.json) | Web & Research | Verifies URLs/citations with live HTTP checks and Wayback Machine snapshot lookup. |
| [`amplify-knowledge-base`](shims/amplify-knowledge-base/shim.json) | Web & Research | Shared searchable knowledge base readable and writable across connected assistants. |
| [`typst-preparation`](shims/typst-preparation/shim.json) | Documents & Media | Compiles Typst markup and templates into print-ready PDFs and SVGs. |
| [`polly`](shims/polly/shim.json) | Documents & Media | Synthesizes natural spoken MP3 audio from text with Amazon Polly. |
| [`youtube-upload`](shims/youtube-upload/shim.json) | Documents & Media | Inspects your channel, lists videos, uploads new videos, and updates metadata. |
| [`pip`](shims/pip/shim.json) | Code & Quality | Installs PyPI packages and runs short Python scripts inside an isolated sandbox. |
| [`dep-audit`](shims/dep-audit/shim.json) | Code & Quality | Scans lockfiles and dependencies against OSV.dev for known vulnerabilities. |
| [`skill-eval`](shims/skill-eval/shim.json) | Code & Quality | Lints assistant skills, scores rubrics, and compares prompt revisions side by side. |
| [`bedrock`](shims/bedrock/shim.json) | AI & Routing | Queries and compares Amazon Bedrock foundation models under spend guardrails. |
| [`openrouter`](shims/openrouter/shim.json) | AI & Routing | Queries and compares hundreds of models through OpenRouter with tier quotas. |
| [`delegate`](shims/delegate/shim.json) | AI & Routing | Hands off prompts, skills, or AWS Quick flows to another connected assistant. |

---

## TECHNICAL STUFF FOR YOUR AI AGENTS TO READ

_(AI Generated)_

| Doc | What's inside |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Stack, runtime modes (`amplify` default / `aistudio`), repository map, all 16 HTTP routes, MCP tools/resources/prompts, 3-pace task model, 8-shim catalog, tiers, quarantine & spend controls |
| [docs/auth-and-database.md](docs/auth-and-database.md) | Cognito-default Studio sign-in, optional single-URL `/api/mcp` step-up OAuth, Cognito AuthN vs Postgres AuthZ, single flattened v1 migration (14 RLS-protected tables), and Cloud Firestore sync |
| [docs/deploy-amplify.md](docs/deploy-amplify.md) | AWS Amplify Gen 3 setup, `npm run configure`, S3/Bedrock integrations, complete env var & secret reference, Cognito setup & OAuth user provisioning, deploy, logs & smoke tests |
| [docs/local-development.md](docs/local-development.md) | Running in AI Studio mode (port 3000, zero Postgres required, Cloud Firestore sync) or Amplify/Postgres mode, verification commands (`npm run lint:rules`) & clean-room `.env` rule |
| [docs/coding-practices.md](docs/coding-practices.md) | Lazy DB pool, client/server boundary, HSTS/CSP/Edge middleware, 4-way shim parity, `node:vm` sandbox, anti-regression guards, forking & MITNC-1.0 rules |

Additional repo guides: [Documentation Site (shimshimma.github.io)](https://shimshimma.github.io/) · [AGENTS.md](AGENTS.md) · [SECURITY.md](docs/SECURITY.md) · [CHANGELOG.md](docs/CHANGELOG.md)

### Runtime Modes, Optional OAuth & Cloud Firestore

Shim Shimma supports two runtime modes controlled by `SHIMSHIMMA_MODE` (and `NEXT_PUBLIC_SHIMSHIMMA_MODE` for client UI hints):

- **`amplify` (code default):** Production AWS Amplify Gen 3 mode backed by Managed Postgres (`@aws-amplifygen3/db-js`) and Amazon S3, with fail-closed OAuth 2.1 + PKCE (`S256`), Cognito-default Studio sign-in (requiring the Postgres `admin` role), and database-backed RBAC.
- **`aistudio` (local/AI Studio mode):** Runs out of the box on port `3000` with an in-process workspace store seeded from `shims/*/shim.json`, optional **Cloud Firestore** sync via Firebase Auth (Google Sign-In + hardened `src/aistudio/firestore.rules`), and optional MCP OAuth.

OAuth on `/api/mcp` and the OAuth 2.1 endpoints is optional via environment variables:
- `MCP_OAUTH_ENABLED=false` disables the OAuth 2.1 endpoints (`/.well-known/oauth-*` and `/api/mcp/oauth/*` return `404`) and omits OAuth `WWW-Authenticate` challenges.
- `MCP_REQUIRE_AUTH=false` allows open MCP access without Bearer tokens (using `MCP_UNAUTHENTICATED_ROLE`, default `admin` in `aistudio` mode / `free` in `amplify` mode). In `aistudio` mode, open access is enabled automatically when no OAuth/Bearer secrets are configured; explicit `Authorization` headers are always validated strictly.

### Deploying Shim Shimma

Quick start (see [docs/deploy-amplify.md](docs/deploy-amplify.md) for prerequisites, `npm run configure`, integrations, secrets, and Cognito setup):

```bash
./setup.sh core                                          # S3 + Cognito + MCP_OAUTH_SECRET (optional: bedrock, cloudflare, polly, openrouter, youtube)
npm run lint:rules
npm run verify
aws amplifygen3 deploy                                   # preview (default)
aws amplifygen3 deploy -e production --region us-east-1  # confirm before running
```

After deploying with Cognito enabled, [provision your Cognito pool, OAuth users, and permanent passwords in one AWS CLI block](docs/deploy-amplify.md#cognito-infrastructure-setup-one-shot-aws-cli) (`aws cognito-idp create-user-pool`, `create-user-pool-domain`, `create-user-pool-client`, `create-group`, `admin-create-user`, `admin-add-user-to-group`, and `admin-set-user-password --permanent`) so accounts move from `FORCE_CHANGE_PASSWORD` to `CONFIRMED`.
