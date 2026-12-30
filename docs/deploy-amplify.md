# Deploying Shim Shimma on AWS Amplify Gen 3

Shim Shimma targets **AWS Amplify Gen 3 only** (`amplify.jsonc` + `aws amplifygen3` in the latest AWS CLI v2). Do **not** mix with Gen 2 (`npx ampx`, `amplify/backend.ts`) or Gen 1 (`amplify push`).

> Back to [README](../README.md) · Related: [Architecture](./architecture.md) · [Auth & Database](./auth-and-database.md) · [Local Development](./local-development.md) · [Coding Practices](./coding-practices.md)

## Prerequisites

- **Node.js `>=22`** (`22.12+` recommended for backend SDK; Amplify build service runs Node 24)
- **Next.js `>=15.5.15`** (already pinned in `package.json`; below `15.5.15` fails the Amplify Next.js adapter build)
- **AWS CLI v2 (latest)** with `aws amplifygen3`
- **Active AWS session:** run `aws login`, then verify with `aws amplifygen3 app list`

## App Configuration & Fork Retargeting (`amplify.jsonc`)

```json
{
  "name": "shim",
  "deploy": {
    "install": "npm ci",
    "build": "npx @aws-amplifygen3/adapter-nextjs",
    "output_directory": ".amplify"
  },
  "backend": {}
}
```

To retarget a fork to your own app name, region, environment, or custom origin:

```bash
npm run configure -- --name <your-app-name> --region us-east-1 --env production
```

Before a first deploy, check `aws amplifygen3 app get --app <name>` so you do not overwrite an unrelated app.

## First-Party AWS Integrations

Prefer first-party integrations over static IAM keys:

- **Amazon S3** (injects `BUCKET_NAME` and `BUCKET_REGION`):
  ```bash
  aws amplifygen3 integration connect s3 --name <storage-name> --id <bucket-name> -e production
  ```
  Ensure the bucket encrypts at rest (SSE-S3 or KMS accessible to the env role) and denies non-TLS (`aws:SecureTransport: false`). Add a bucket CORS rule allowing `PUT` from your app origin if browsers upload directly via presigned URLs.

- **Amazon Bedrock** (optional; injects `BEDROCK_REGION`, plus `BEDROCK_MODEL_ID` only when `--arn` is specified):
  ```bash
  aws amplifygen3 integration connect bedrock --name <ai-name> -e production
  ```
  Prefer `--arn` to pin a foundation model or system-defined inference profile. Invoke any AWS Marketplace-backed model once in the Bedrock console playground first because the `scoped` runtime role lacks `aws-marketplace:Subscribe`.

## Setting Environment Variables & Secrets

Never put secrets in `amplify.jsonc`, tracked files, or `NEXT_PUBLIC_*` variables. Set them via the Amplify Gen 3 CLI:

```bash
# Plaintext variable
aws amplifygen3 var set AMPLIFY_APP_ORIGIN https://shim.amplify.app -e production

# Secret (pipe on stdin so non-interactive/agent shells do not hang or fail)
printf %s "$VALUE" | aws amplifygen3 var set MCP_OAUTH_SECRET --secret -e production

# Inspect configured variables (including integration-provided keys)
aws amplifygen3 var list --all -e production
```

**Important CLI behaviors:**
- Variables and secrets take effect only on the **next deploy**.
- Re-setting a secret with `var set` **without `--secret`** silently downgrades it to plaintext — always include `--secret`.
- Merged environment + integration variables are capped at **4 KB** per environment.
- `var download .env.local` writes secrets with empty values; `var upload` refuses files containing empty values.

## Environment Variable & Secret Reference

| Category | Variable | Secret? | Purpose |
| --- | --- | --- | --- |
| **Database & Origin** | `DATABASE_URL` / `AMPLIFY_DATABASE_URL` / `DB_CONNECTION_STRING` / `PGHOST` | Secret (if non-relay) | Direct Postgres for local/CI (Amplify relay uses `AMPLIFY_BACKEND_BRANCH_ARN` / `AMPLIFY_DATABASE_HOST`) |
| | `AMPLIFY_APP_ORIGIN` | Plaintext | Public origin with no trailing slash (e.g. `https://shim.amplify.app`) |
| | `SHIMSHIMMA_APP_NAME`, `SHIMSHIMMA_BRAND_NAME` | Plaintext | Optional overrides for forks/white-label deploys |
| | `S3_BUCKET` | Plaintext | Fallback bucket name if `BUCKET_NAME` is not injected by S3 integration |
| | `PRIVACY_CONTACT_EMAIL` | Plaintext | Optional contact displayed on `/privacy` |
| **Operator Auth & Modes** | `SHIMSHIMMA_MODE` | Plaintext | Runtime mode: `amplify` (default in code) or `aistudio` |
| | `SHIMSHIMMA_LAB_MODE` | Plaintext | Ephemeral disk-backed Shim Lab view (`true` default in `aistudio`, `false` default in `amplify`). Set `false` to disable completely |
| | `NEXT_PUBLIC_SHIMSHIMMA_MODE` | Plaintext | Optional client-side runtime mode hint (`amplify` default or `aistudio`) |
| | `OPERATOR_SESSION_SECRET` | **Secret** | Signing secret for Cognito operator session cookies (falls back to `MCP_OAUTH_SECRET`) |
| | `OPERATOR_PASSWORD_AUTH_ENABLED` | Plaintext | Opt-in flag (`true`) to enable legacy password & HTTP Basic Auth fallback (disabled & hidden by default) |
| | `OPERATOR_AUTH_USERNAME`, `OPERATOR_AUTH_PASSWORD` | Plaintext / **Secret** | Used only when `OPERATOR_PASSWORD_AUTH_ENABLED=true` |
| | `REQUIRE_OPERATOR_AUTH` | Plaintext | Set `true` to require auth without a password (e.g. OIDC-only) |
| | `LOCK_PUBLIC_READ` | Plaintext | Set `true` to lock `/` behind auth (redirects HTML browsers to Cognito when configured) |
| | `TRUST_AMPLIFY_OIDC_HEADERS` | Plaintext | Override trust of `x-amzn-oidc-*` headers (`true`/`false`) |
| | `PUBLIC_SHARE_LINKS` | Plaintext | Set `true` to show top MCP link bar to read-only viewers |
| | `MAINTENANCE_MODE` | Plaintext | Set `true` to return `503` across the app |
| **MCP OAuth & Cognito** | `MCP_OAUTH_ENABLED` | Plaintext | Optional (`true` default in `amplify`; set `false` to disable OAuth 2.1 endpoints completely) |
| | `MCP_REQUIRE_AUTH` | Plaintext | Optional (`true` default in `amplify`; set `false` to allow unauthenticated MCP calls) |
| | `MCP_UNAUTHENTICATED_ROLE` | Plaintext | Role granted when `MCP_REQUIRE_AUTH=false` (`free` default in `amplify`, `admin` in `aistudio`) |
| | `MCP_OAUTH_SECRET` | **Secret** | Signing secret for `/api/mcp` OAuth 2.1 + PKCE (`S256`) |
| | `MCP_BEARER_TOKEN` | **Secret** | Optional static Bearer token for CLI/test MCP clients |
| | `MCP_ALLOWED_REDIRECT_ORIGINS` | Plaintext | Optional extra comma-separated redirect origins (primary list in `oauth_settings`) |
| | `MCP_DEFAULT_CLIENT_ID` | Plaintext | Optional fallback client ID (primary value in `oauth_settings`) |
| | `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`, `COGNITO_DOMAIN`, `COGNITO_REGION` | Plaintext | Enables Cognito Hosted UI AuthN + RS256 JWKS (`cognito:groups`) for both MCP OAuth and Studio "Sign in to manage" |
| | `COGNITO_CLIENT_SECRET` | **Secret** | Only needed if the Cognito App Client is confidential |
| **Cloud Bridges & Guardrails** | `OPENROUTER_API_KEY`, `OPENROUTER_DEFAULT_MODEL` | **Secret** / Plaintext | OpenRouter key & default model (`openrouter/auto`; used by `openrouter` and `claymation.generate_model`) |
| | `POLLY_USE_IAM_ROLE` | Plaintext | Set `true` to use the attached Amplify IAM role for Amazon Polly instead of static keys |
| | `POLLY_BRIDGE_ACCESS_KEY_ID`, `POLLY_BRIDGE_SECRET_ACCESS_KEY` | **Secret** | Narrow IAM credentials for `polly` (when `POLLY_USE_IAM_ROLE` is not set) |
| | `BEDROCK_REGION`, `BEDROCK_BRIDGE_ACCESS_KEY_ID`, `BEDROCK_BRIDGE_SECRET_ACCESS_KEY` | Plaintext / **Secret** | Bedrock region (`us-east-1`) and optional bridge keys |
| | `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN` | **Secret** | YouTube Data API v3 OAuth credentials for `youtube-upload` |
| | `MOCK_AWS_BRIDGE` | Plaintext | Set `true` for offline/mock Polly & Bedrock |
| | `DAILY_SPEND_CAP_USD`, `MONTHLY_SPEND_CAP_USD` | Plaintext | Spend guard caps (defaults `5` / `25`) |
| | `SHIM_QUARANTINE_HOURS` | Plaintext | Cooldown hours after upstream quota errors (default `3`) |
| | `SHIM_PAID_TIER_DEFAULT` | Plaintext | `enabled` (default) or `disabled` |
| | `REQUIRE_PAID_CLIENT_FOR_PAID_SHIMS` | Plaintext | Set `true` to require a paid client for paid shim tasks |
| | `CHROMIUM_PACK_URL`, `PLAYWRIGHT_FFMPEG_SHA256` | Plaintext | Optional Chromium pack HTTPS URL / ffmpeg SHA-256 pin |

## Cognito Hosted UI Setup

When enabling Amazon Cognito authentication (default for both Studio sign-in and MCP OAuth):
- **Callback URL:** `https://<your-origin>/api/mcp/oauth/cognito/callback`
- **Sign-out URL:** `https://<your-origin>/`
- **Groups matching default `public.oauth_principals` rows:** `shim-viewer`, `shim-free`, `shim-paid`, `shim-protected`, `shim-admin` (`shim-admin` unlocks Studio management).

### Create OAuth Users & Set Permanent Passwords

Use the AWS Cognito Users API (`aws cognito-idp`) to provision users, assign their RBAC group, and replace each user's expiring temporary password with a permanent password so they start in `CONFIRMED` status:

1. **Create the RBAC groups** in your User Pool (at minimum `shim-admin`, plus any of `shim-viewer`, `shim-free`, `shim-paid`, `shim-protected` you plan to assign):
   ```bash
   aws cognito-idp create-group \
     --user-pool-id <USER_POOL_ID> \
     --region us-east-1 \
     --group-name shim-admin
   ```

2. **Create each OAuth user** (`--message-action SUPPRESS` skips sending a temporary-password email):
   ```bash
   aws cognito-idp admin-create-user \
     --user-pool-id <USER_POOL_ID> \
     --region us-east-1 \
     --username <user@example.com> \
     --user-attributes Name=email,Value=<user@example.com> Name=email_verified,Value=true \
     --message-action SUPPRESS
   ```

3. **Assign the user to a group** (`shim-admin` for Studio management and full MCP access, or `shim-free` / `shim-paid` / `shim-protected` / `shim-viewer` for scoped clients):
   ```bash
   aws cognito-idp admin-add-user-to-group \
     --user-pool-id <USER_POOL_ID> \
     --region us-east-1 \
     --username <user@example.com> \
     --group-name shim-admin
   ```

4. **Convert the temporary password to a permanent password** using `AdminSetUserPassword` (`--permanent`). Newly created Cognito users start in `FORCE_CHANGE_PASSWORD` status with an expiring temporary password; `--permanent` moves them directly to `CONFIRMED` so OAuth and Studio sign-in work immediately without a forced password-change prompt:
   ```bash
   aws cognito-idp admin-set-user-password \
     --user-pool-id <USER_POOL_ID> \
     --region us-east-1 \
     --username <user@example.com> \
     --password '<STRONG_PASSWORD>' \
     --permanent
   ```
   - Keep the password in single quotes so shell characters such as `!` or `$` are passed literally, and ensure it satisfies the pool password policy (default: at least 8 characters with uppercase, lowercase, a number, and a symbol).
   - If your pool assigns UUID usernames (`sub`), look up the exact `Username` and confirm every user now shows `"UserStatus": "CONFIRMED"` and `"Enabled": true`:
     ```bash
     aws cognito-idp list-users \
       --user-pool-id <USER_POOL_ID> \
       --region us-east-1
     ```

## Deploy, Monitor & Smoke Test

Always verify locally first, then deploy (`-e production` **requires explicit user confirmation**):

```bash
npm run lint:rules
npm run verify

# Preview (default)
aws amplifygen3 deploy

# Production (explicit user confirmation required!)
aws amplifygen3 deploy -e production --region us-east-1
```

Inspect status, migrations, and logs:

```bash
aws amplifygen3 deployment get -e production
aws amplifygen3 migration list -e production --region us-east-1
aws amplifygen3 logs get -e production
aws amplifygen3 logs get --log-type build -d <deployment-id> -e production
aws amplifygen3 logs get --log-type database -d <deployment-id> -e production
```

Post-deploy smoke checks (replace origin if using a preview URL or custom domain):

```bash
curl -sSI https://shim.amplify.app/health
curl -sf https://shim.amplify.app/.well-known/oauth-protected-resource
curl -sf https://shim.amplify.app/.well-known/oauth-authorization-server
curl -sf -X POST https://shim.amplify.app/api/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0"}}}'
```
