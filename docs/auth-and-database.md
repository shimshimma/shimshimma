# Auth, Database & Write-Only Secrets

## Authentication & RBAC

* **MCP Endpoint (`/mcp`):** Supports OAuth 2.1 with Dynamic Client Registration (`/mcp/oauth/register`, `/mcp/oauth/authorize`, `/mcp/oauth/token`), Amazon Cognito brokered login (`/mcp/oauth/cognito/callback`), and optional static `MCP_BEARER_TOKEN`.
* **RBAC Roles:** `viewer`, `member`, `protected`, `admin` (anonymous MCP access is permanently disabled) (mapped from Cognito groups `shim-admin`, `shim-protected`, `shim-paid`, `shim-member`, `shim-viewer`).
* **Operator Console:** Protected by Amazon Cognito admin session cookies (or opt-in password auth when `OPERATOR_PASSWORD_AUTH_ENABLED=true`).

## Database (PostgreSQL 17)

* **Production:** Connects via AWS Amplify Gen 3 `@aws-amplifygen3/db-js` short-lived IAM tokens (auto-rotated every 40 minutes) or `DATABASE_URL`.
* **Cold-Wake Resilience (`src/aws/db.ts`):** `pool.query` and `pool.connect` automatically retry transient serverless wake errors (`57P03`, `57P01`, `ECONNRESET`, `ETIMEDOUT`, HTTP `503`), honoring `Retry-After` headers.
* **Row-Level Security:** Every `public.*` table enables RLS; server-side queries execute exclusively through the trusted backend pool.

## Write-Only Encrypted Keys (`public.app_secrets`)

Admins can configure provider and custom shim keys in **Settings -> Keys** without redeploying Amplify:

* **Encryption:** AES-256-GCM with random 12-byte IV, 16-byte auth tag, and `${tenantId}:${secretName}` AAD binding. The master key is derived from `SECRET_ENCRYPTION_KEY` (falling back to `MCP_OAUTH_SECRET` / `OPERATOR_SESSION_SECRET`).
* **Strict Write-Only Policy:** Plaintext values are never returned to any UI, API response, or log. Listing keys returns only `{ name, configured, source: "database" | "env" | "missing", updated_at, updated_by }`.
* **Resolution Order:** Database (`public.app_secrets`) overrides environment variables (`process.env`). Rotating YouTube keys automatically invalidates the cached OAuth access token.
* **Protected Platform Secrets:** Internal infrastructure secrets (`DATABASE_URL`, `MCP_OAUTH_SECRET`, `AWS_SECRET_ACCESS_KEY`, `SECRET_ENCRYPTION_KEY`, etc.) are blocked from UI/DB storage and must remain server-only environment variables.
