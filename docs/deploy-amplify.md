# Deploying to AWS Amplify Gen 3

## 0. Multi-Server Discovery & Switching (Live from Amplify)

`amplify.jsonc` does not hardcode an app name, so one checkout can manage multiple Amplify apps (for example, a private `shim` server and a public `shimma` demo server):

```bash
./setup.sh servers                  # Auto-discovers all Amplify apps in your AWS account
./setup.sh use shimma               # Switches active app (.shimshimma.active)
./setup.sh public-core              # S3 + MCP_OAUTH_ENABLED=false + 3-day cleanup (no Cognito)
./setup.sh codebuild                # Provision isolated AWS CodeBuild zip verifier
./setup.sh agentcore                # Provision PUBLIC Bedrock AgentCore Code Interpreter for python_venv shims
./setup.sh deploy                   # One-command deploy (auto-selects if you only have 1 Amplify app)
./setup.sh clone-shim claymation@1.0.0 --from shim
```

## 1. Configure App Prefix & Core AWS Resources

Run `./setup.sh core` to interactively choose your **App Prefix** (persisted locally in gitignored `.shimshimma.prefix`, or pass `--prefix <name>`):

```bash
./setup.sh core --prefix myshim --region us-east-1
```

All AWS resources inherit `<prefix>` automatically:
* **Amplify App Name:** `<prefix>` (sets `SHIMSHIMMA_APP_PREFIX`)
* **S3 Bucket & Integration:** `<prefix>-uploads-<account-id>` / `<prefix>_uploads`
* **Cognito User Pool, Client & Domain:** `<prefix>`, `<prefix>-mcp`, `<prefix>-<account-id>.auth.<region>.amazoncognito.com`
* **Bedrock Integration:** `<prefix>_bedrock` (`./setup.sh bedrock`)
* **Polly IAM Role/User:** `POLLY_USE_IAM_ROLE=true` or `<prefix>-polly-bridge` (`./setup.sh polly`)

## 2. Optional Provider Keys

You can configure provider keys either via `./setup.sh` or directly in the admin web UI (**Settings -> Keys**) as write-only AES-256-GCM encrypted database secrets:

* YouTube OAuth: `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN`
* OpenRouter: `OPENROUTER_API_KEY`
* Cloudflare Workers AI: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
* AWS Bridge Keys: `POLLY_BRIDGE_*`, `BEDROCK_BRIDGE_*`
* Any custom `UPPER_SNAKE_CASE` secret declared in a JS or Python shim manifest.

## 3. Database Migrations & Verification

Apply migrations in `migrations/` (including `20270101090000_app_secrets_python_and_ioc_fixes.sql`), then check live readiness:

```bash
./setup.sh status
npm run verify
```

## CodeBuild repository verification

The standalone verifier uses Node.js 22 and runs `npm ci` followed by
`npm run verify` using the root `buildspec.yml`. It reads a private S3 zip
and writes logs to CloudWatch. The project uses billable CodeBuild compute.

Provision or reuse the dedicated project using an AWS identity permitted to
manage the required S3 bucket, IAM role, and CodeBuild project.

```bash
AWS_REGION=us-east-1 bash scripts/setup-codebuild.sh
python3 scripts/package-codebuild.py /tmp/chatsim-codebuild.zip
aws s3 cp /tmp/chatsim-codebuild.zip s3://<source-bucket>/uploads/chatsim.zip
aws codebuild start-build --region us-east-1 --project-name shim-verify
```

The setup command prints the source bucket. The packaging script includes
tracked working-tree files and the CodeBuild configuration, excluding local
environment files. Set `CODEBUILD_PROJECT_NAME` and `CODEBUILD_SOURCE_BUCKET`
to customize the project and bucket before provisioning. Use the same region
for provisioning, uploading, and starting builds.

The standalone project reads its dedicated source bucket. To use the
`codebuild-verify` MCP shim with the application's S3 bucket, grant the
CodeBuild service role read access to that bucket's `uploads/*` objects and
configure the application's `CODEBUILD_PROJECT_NAME` and IAM role access.
