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

## Interactive / Programmatic AWS Setup (`./setup.sh`)

After running `aws login`, you can provision AWS infrastructure and wire the minimal Amplify Gen 3 variables/secrets from one zero-dependency bash script (`./setup.sh`, also aliased as `npm run setup`):

```bash
./setup.sh status      # Inspect live Amplify vars & shim readiness (flags redundant vars)
./setup.sh core        # Recommended baseline: S3 bucket + Cognito pool/groups/admin + MCP_OAUTH_SECRET
./setup.sh s3          # Create/reuse encrypted TLS-only S3 bucket & connect integration
./setup.sh cognito     # Invite-only User Pool, Hosted UI, App Client, 5 RBAC groups & shim-admin
./setup.sh cognito-user # Add/update an OAuth user with a permanent password (alias: add-user)
                        # Supports --email, --group/--groups (auto-created), --replace-groups, --pool-id
./setup.sh bedrock     # Connect first-party Bedrock integration (zero static IAM keys) + probe
./setup.sh cloudflare  # Set CLOUDFLARE_API_TOKEN & CLOUDFLARE_ACCOUNT_ID (secrets)
./setup.sh polly       # Enable Polly through the Amplify execution role (no static keys)
./setup.sh polly --iam-user-keys # Explicitly create dedicated IAM keys only when role credentials are unavailable
./setup.sh openrouter  # Set OPENROUTER_API_KEY (secret) & optional default model
./setup.sh youtube     # Set YOUTUBE_CLIENT_ID / SECRET / REFRESH_TOKEN (secrets)
```

Useful flags: `--dry-run` (prints every `aws` / `aws amplifygen3` command without mutating), `--config setup.local.env` (sources a gitignored `KEY=VALUE` file), `--non-interactive`, `--app <name>`, `--env <env>`, `--region <region>`, `--origin <https://...>`. Setup commands run only when named; `core` configures the S3 and Cognito baseline, while third-party API secrets require their own explicit command. Polly uses the Amplify execution role by default; `--iam-user-keys` opts into static credentials. Run `./setup.sh --help` for the full list of described variables. The script never deploys automatically — run `aws amplifygen3 deploy -e <env> --region <region>` afterward so new variables take effect.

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
| | `MCP_UNAUTHENTICATED_ROLE` | Plaintext | Role granted when `MCP_REQUIRE_AUTH=false` (`member` default in `amplify`, `admin` in `aistudio`) |
| | `MCP_OAUTH_SECRET` | **Secret** | Signing secret for `/mcp` OAuth 2.1 + PKCE (`S256`) |
| | `MCP_BEARER_TOKEN` | **Secret** | Optional static Bearer token for CLI/test MCP clients |
| | `MCP_ALLOWED_REDIRECT_ORIGINS` | Plaintext | Optional extra comma-separated redirect origins (primary list in `oauth_settings`) |
| | `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`, `COGNITO_DOMAIN`, `COGNITO_REGION` | Plaintext | Enables Cognito Hosted UI AuthN + RS256 JWKS (`cognito:groups`) for both MCP OAuth and Studio "Sign in to manage" |
| | `COGNITO_CLIENT_SECRET` | **Secret** | Only needed if the Cognito App Client is confidential |
| **Cloud Bridges & Guardrails** | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_DEFAULT_MODEL` | **Secret** / **Secret** / Plaintext | Cloudflare Workers AI token, account ID & optional default model (used by `cloudflare-ai`; `./setup.sh cloudflare`) |
| | `OPENROUTER_API_KEY`, `OPENROUTER_DEFAULT_MODEL` | **Secret** / Plaintext | OpenRouter key & default model (`openrouter/auto`; used by `openrouter` and `claymation.generate_model`) |
| | `POLLY_USE_IAM_ROLE` | Plaintext | Set `true` to use the attached Amplify IAM role for Amazon Polly instead of static keys |
| | `POLLY_BRIDGE_ACCESS_KEY_ID`, `POLLY_BRIDGE_SECRET_ACCESS_KEY` | **Secret** | Narrow IAM credentials for `polly` (when `POLLY_USE_IAM_ROLE` is not set) |
| | `BEDROCK_REGION`, `BEDROCK_BRIDGE_ACCESS_KEY_ID`, `BEDROCK_BRIDGE_SECRET_ACCESS_KEY` | Plaintext / **Secret** | Bedrock region (`us-east-1`) and optional bridge keys |
| | `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN` | **Secret** | YouTube Data API v3 OAuth credentials for `youtube-upload` |
| | `MOCK_AWS_BRIDGE` | Plaintext | Set `true` for offline/mock Polly & Bedrock |
| | `SHIM_QUARANTINE_HOURS` | Plaintext | Cooldown hours after upstream quota errors (default `3`) |
| | `CHROMIUM_PACK_URL`, `PLAYWRIGHT_FFMPEG_SHA256` | Plaintext | Optional Chromium pack HTTPS URL / ffmpeg SHA-256 pin |

## Cognito Infrastructure Setup (One-Shot AWS CLI)

Run this single block to provision an invite-only Amazon Cognito User Pool, Hosted UI domain, confidential OAuth App Client, all 4 RBAC groups (`shim-viewer`, `shim-member`, `shim-protected`, `shim-admin`), and your initial `shim-admin` user with a permanent password (`CONFIRMED` status), then wire all variables and secrets directly into Amplify Gen 3. Works in both `bash` and `zsh` with no `jq` dependency:

```bash
set -euo pipefail

# --- Edit these 6 values before running ---
APP_NAME="shim"
AWS_REGION="us-east-1"
AMPLIFY_ENV="production"
APP_ORIGIN="https://${APP_NAME}.amplify.app"
ADMIN_EMAIL="admin@example.com"
ADMIN_PASSWORD='<STRONG_PASSWORD>'   # >=8 chars: upper, lower, number, symbol (keep single quotes)
# ------------------------------------------

# 1. Create invite-only User Pool (email sign-in, deletion protection on)
COGNITO_USER_POOL_ID="$(aws cognito-idp create-user-pool \
  --region "${AWS_REGION}" \
  --pool-name "${APP_NAME}" \
  --username-attributes email \
  --auto-verified-attributes email \
  --username-configuration CaseSensitive=false \
  --admin-create-user-config AllowAdminCreateUserOnly=true,UnusedAccountValidityDays=7 \
  --deletion-protection ACTIVE \
  --policies "PasswordPolicy={MinimumLength=8,RequireUppercase=true,RequireLowercase=true,RequireNumbers=true,RequireSymbols=true,TemporaryPasswordValidityDays=7}" \
  --query 'UserPool.Id' --output text)"
echo "Created User Pool: ${COGNITO_USER_POOL_ID}"

# 2. Create Hosted UI domain prefix derived from the pool ID
COGNITO_DOMAIN_PREFIX="$(printf '%s' "${COGNITO_USER_POOL_ID}" | tr '[:upper:]' '[:lower:]' | tr -d '_-')"
aws cognito-idp create-user-pool-domain \
  --region "${AWS_REGION}" \
  --user-pool-id "${COGNITO_USER_POOL_ID}" \
  --domain "${COGNITO_DOMAIN_PREFIX}" >/dev/null
COGNITO_DOMAIN="${COGNITO_DOMAIN_PREFIX}.auth.${AWS_REGION}.amazoncognito.com"
echo "Created Domain: ${COGNITO_DOMAIN}"

# 3. Create confidential OAuth App Client (Authorization Code + PKCE, OIDC scopes)
COGNITO_CLIENT_ID="$(aws cognito-idp create-user-pool-client \
  --region "${AWS_REGION}" \
  --user-pool-id "${COGNITO_USER_POOL_ID}" \
  --client-name "${APP_NAME}-mcp" \
  --generate-secret \
  --allowed-o-auth-flows-user-pool-client \
  --allowed-o-auth-flows code \
  --allowed-o-auth-scopes openid email profile \
  --supported-identity-providers COGNITO \
  --explicit-auth-flows ALLOW_REFRESH_TOKEN_AUTH ALLOW_USER_AUTH ALLOW_USER_SRP_AUTH \
  --callback-urls "${APP_ORIGIN}/mcp/oauth/cognito/callback" \
  --logout-urls "${APP_ORIGIN}/" \
  --query 'UserPoolClient.ClientId' --output text)"

COGNITO_CLIENT_SECRET="$(aws cognito-idp describe-user-pool-client \
  --region "${AWS_REGION}" \
  --user-pool-id "${COGNITO_USER_POOL_ID}" \
  --client-id "${COGNITO_CLIENT_ID}" \
  --query 'UserPoolClient.ClientSecret' --output text)"
echo "Created App Client: ${COGNITO_CLIENT_ID}"

# 4. Create the 5 RBAC groups matching public.oauth_principals
for GROUP in shim-viewer shim-free shim-paid shim-protected shim-admin; do
  aws cognito-idp create-group \
    --region "${AWS_REGION}" \
    --user-pool-id "${COGNITO_USER_POOL_ID}" \
    --group-name "${GROUP}" >/dev/null
done
echo "Created RBAC groups: shim-viewer, shim-free, shim-paid, shim-protected, shim-admin"

# 5. Create initial admin user, assign shim-admin, and set a permanent password
ADMIN_USERNAME="$(aws cognito-idp admin-create-user \
  --region "${AWS_REGION}" \
  --user-pool-id "${COGNITO_USER_POOL_ID}" \
  --username "${ADMIN_EMAIL}" \
  --user-attributes Name=email,Value="${ADMIN_EMAIL}" Name=email_verified,Value=true \
  --message-action SUPPRESS \
  --query 'User.Username' --output text)"

aws cognito-idp admin-add-user-to-group \
  --region "${AWS_REGION}" \
  --user-pool-id "${COGNITO_USER_POOL_ID}" \
  --username "${ADMIN_USERNAME}" \
  --group-name shim-admin

aws cognito-idp admin-set-user-password \
  --region "${AWS_REGION}" \
  --user-pool-id "${COGNITO_USER_POOL_ID}" \
  --username "${ADMIN_USERNAME}" \
  --password "${ADMIN_PASSWORD}" \
  --permanent

# 6. Wire Cognito + MCP OAuth env vars & secrets into Amplify Gen 3
MCP_OAUTH_SECRET="$(openssl rand -hex 32)"
aws amplifygen3 var set AMPLIFY_APP_ORIGIN "${APP_ORIGIN}" --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"
aws amplifygen3 var set COGNITO_USER_POOL_ID "${COGNITO_USER_POOL_ID}" --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"
aws amplifygen3 var set COGNITO_CLIENT_ID "${COGNITO_CLIENT_ID}" --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"
aws amplifygen3 var set COGNITO_DOMAIN "${COGNITO_DOMAIN}" --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"
aws amplifygen3 var set COGNITO_REGION "${AWS_REGION}" --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"
printf %s "${COGNITO_CLIENT_SECRET}" | aws amplifygen3 var set COGNITO_CLIENT_SECRET --secret --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"
printf %s "${MCP_OAUTH_SECRET}" | aws amplifygen3 var set MCP_OAUTH_SECRET --secret --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"

# 7. Verify user shows UserStatus=CONFIRMED and Enabled=true
aws cognito-idp list-users \
  --region "${AWS_REGION}" \
  --user-pool-id "${COGNITO_USER_POOL_ID}" \
  --query 'Users[].{Username:Username,Status:UserStatus,Enabled:Enabled,Email:Attributes[?Name==`email`].Value|[0]}'

echo "Done. Deploy to apply the new env vars/secrets: aws amplifygen3 deploy -e ${AMPLIFY_ENV} --region ${AWS_REGION}"
```

> **Notes:**
> - Keep `ADMIN_PASSWORD` in single quotes so characters like `!` or `$` are passed literally.
> - Variables and secrets take effect on the **next deploy**. Re-setting a secret without `--secret` downgrades it to plaintext.
> - If you already have a User Pool and only want to add `shim-admin` or rotate credentials, run only steps 4–6 against your existing `COGNITO_USER_POOL_ID`.

### Add Additional OAuth Users Later

To add more users to an existing pool (use `shim-admin` for Studio management, or `shim-viewer` / `shim-free` / `shim-paid` / `shim-protected` for scoped MCP access) and skip the expiring `FORCE_CHANGE_PASSWORD` prompt:

```bash
NEW_USER_EMAIL="teammate@example.com"
NEW_USER_PASSWORD='<STRONG_PASSWORD>'
NEW_USER_GROUP="shim-paid"

NEW_USERNAME="$(aws cognito-idp admin-create-user \
  --region "${AWS_REGION}" --user-pool-id "${COGNITO_USER_POOL_ID}" \
  --username "${NEW_USER_EMAIL}" \
  --user-attributes Name=email,Value="${NEW_USER_EMAIL}" Name=email_verified,Value=true \
  --message-action SUPPRESS --query 'User.Username' --output text)"
aws cognito-idp admin-add-user-to-group \
  --region "${AWS_REGION}" --user-pool-id "${COGNITO_USER_POOL_ID}" \
  --username "${NEW_USERNAME}" --group-name "${NEW_USER_GROUP}"
aws cognito-idp admin-set-user-password \
  --region "${AWS_REGION}" --user-pool-id "${COGNITO_USER_POOL_ID}" \
  --username "${NEW_USERNAME}" --password "${NEW_USER_PASSWORD}" --permanent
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
curl -sf -X POST https://shim.amplify.app/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0"}}}'
```
