#!/usr/bin/env node
// scripts/configure_app.mjs
// Helper to retarget amplify.jsonc to a different AWS Amplify Gen 3 app name
// and print the exact env var / secret / Cognito callback checklist.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP_NAME_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const amplifyConfigPath = path.join(root, "amplify.jsonc");

function parseArgs(argv) {
  const out = {
    name: "",
    region: "us-east-1",
    env: "production",
    origin: "",
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      out.dryRun = true;
    } else if (arg === "--name" && argv[i + 1]) {
      out.name = argv[i + 1].trim();
      i += 1;
    } else if (arg === "--region" && argv[i + 1]) {
      out.region = argv[i + 1].trim();
      i += 1;
    } else if (arg === "--env" && argv[i + 1]) {
      out.env = argv[i + 1].trim();
      i += 1;
    } else if (arg === "--origin" && argv[i + 1]) {
      out.origin = argv[i + 1].trim().replace(/\/+$/, "");
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: npm run configure -- --name <app-name> [--region us-east-1] [--env production] [--origin https://...] [--dry-run]",
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.name) {
  console.error("Error: --name <app-name> is required.");
  process.exit(1);
}
if (!APP_NAME_RE.test(args.name)) {
  console.error(
    `Error: Invalid app name '${args.name}'. Use 2-63 lowercase letters, digits, or hyphens, starting with a letter or digit.`,
  );
  process.exit(1);
}

let origin = args.origin;
if (origin) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    console.error(`Error: Invalid --origin URL '${origin}'.`);
    process.exit(1);
  }
  if (parsed.protocol !== "https:") {
    console.error("Error: --origin must use https://");
    process.exit(1);
  }
  origin = parsed.origin;
} else {
  origin = `https://${args.name}.amplify.app`;
}

const raw = fs.readFileSync(amplifyConfigPath, "utf-8");
const config = JSON.parse(raw);
const previousName = config.name;
config.name = args.name;

if (args.dryRun) {
  console.log(`[dry-run] Would update amplify.jsonc name: '${previousName}' -> '${args.name}'`);
} else {
  fs.writeFileSync(amplifyConfigPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
  console.log(`Updated amplify.jsonc name: '${previousName}' -> '${args.name}'`);
}

const callbackUrl = `${origin}/api/mcp/oauth/cognito/callback`;
const appFlag = `--app ${args.name} -e ${args.env} --region ${args.region}`;

console.log(`
Next steps for '${args.name}' (${args.region}, env: ${args.env}):

1. Target URLs
   App Origin:           ${origin}
   MCP Connector URL:    ${origin}/api/mcp
   Cognito Callback URL: ${callbackUrl}
   Cognito Sign-Out URL: ${origin}/

2. Core variables & secrets (redeploy after changing)
   aws amplifygen3 var set AMPLIFY_APP_ORIGIN ${origin} ${appFlag}
   aws amplifygen3 var set SHIMSHIMMA_APP_NAME ${args.name} ${appFlag}
   aws amplifygen3 var set PUBLIC_SHARE_LINKS true ${appFlag}
   printf %s "$MCP_OAUTH_SECRET" | aws amplifygen3 var set MCP_OAUTH_SECRET --secret ${appFlag}
   # Optional: only if opting in to legacy password/Basic Auth instead of Cognito:
   # aws amplifygen3 var set OPERATOR_PASSWORD_AUTH_ENABLED true ${appFlag}
   # printf %s "$OPERATOR_AUTH_PASSWORD" | aws amplifygen3 var set OPERATOR_AUTH_PASSWORD --secret ${appFlag}

3. Cognito OAuth (default for Studio admin sign-in & MCP OAuth; RBAC stays in Postgres)
   aws amplifygen3 var set COGNITO_USER_POOL_ID <pool-id> ${appFlag}
   aws amplifygen3 var set COGNITO_CLIENT_ID <client-id> ${appFlag}
   aws amplifygen3 var set COGNITO_DOMAIN <prefix.auth.${args.region}.amazoncognito.com> ${appFlag}
   aws amplifygen3 var set COGNITO_REGION ${args.region} ${appFlag}
   # Only if your Cognito app client is confidential:
   printf %s "$COGNITO_CLIENT_SECRET" | aws amplifygen3 var set COGNITO_CLIENT_SECRET --secret ${appFlag}

4. Optional S3 & Bedrock integrations
   aws amplifygen3 integration connect s3 --name shim_uploads --id <bucket-name> -e ${args.env} --app ${args.name} --region ${args.region}
   aws amplifygen3 integration connect bedrock --name shim_bedrock -e ${args.env} --app ${args.name} --region ${args.region}

5. Deploy (or connect GitHub in Amplify Console UI)
   npm run verify
   aws amplifygen3 deploy -e ${args.env} --region ${args.region}
`);
