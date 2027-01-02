#!/usr/bin/env bash
# setup.sh — Zero-dependency AWS infrastructure & Amplify Gen 3 setup CLI for Shim Shimma.
# Works in bash 3.2+ (macOS default) and bash 5.x (Linux) with no jq dependency.
#
# Run `./setup.sh --help` for subcommands, flags, and config variables.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ACTIVE_APP_FILE="${ROOT_DIR}/.shimshimma.active"
LEGACY_PREFIX_FILE="${ROOT_DIR}/.shimshimma.prefix"

read_saved_prefix() {
  local f
  for f in "${ACTIVE_APP_FILE}" "${LEGACY_PREFIX_FILE}"; do
    if [[ -f "${f}" ]]; then
      local saved
      saved="$(tr -d '[:space:]' < "${f}" | tr '[:upper:]' '[:lower:]')"
      if [[ -n "${saved}" ]]; then
        printf '%s' "${saved}"
        return
      fi
    fi
  done
  printf ''
}

read_default_app_name() {
  local saved
  saved="$(read_saved_prefix)"
  if [[ -n "${saved}" ]]; then
    printf '%s' "${saved}"
    return
  fi
  local cfg="${ROOT_DIR}/amplify.jsonc"
  if [[ -f "${cfg}" ]]; then
    local found
    found="$(sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${cfg}" | head -n 1 || true)"
    if [[ -n "${found}" ]]; then
      printf '%s' "${found}"
      return
    fi
  fi
  printf ''
}

save_app_prefix() {
  local prefix="$1"
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    printf '  [dry-run] Set active Amplify app "%s" in %s\n' "${prefix}" "${ACTIVE_APP_FILE}"
    return
  fi
  printf '%s\n' "${prefix}" > "${ACTIVE_APP_FILE}"
}


auto_detect_single_amplify_app() {
  if ! command -v aws >/dev/null 2>&1; then
    return
  fi
  local region="${CLI_AWS_REGION:-${AWS_REGION:-us-east-1}}"
  local raw
  raw="$(aws amplify list-apps --region "${region}" --query 'apps[*].name' --output text 2>/dev/null || true)"
  [[ -z "${raw}" || "${raw}" == "None" ]] && return
  local count=0
  local only_app=""
  local token
  for token in ${raw}; do
    [[ -z "${token}" || "${token}" == "None" ]] && continue
    count=$((count + 1))
    only_app="${token}"
  done
  if [[ "${count}" -eq 1 && -n "${only_app}" ]]; then
    printf '%s' "${only_app}"
  fi
}

usage() {
  cat <<'EOF'
Shim Shimma — AWS Setup CLI (./setup.sh)

Usage:
  ./setup.sh <command> [options]

Subcommands:
  servers        Discover and list all Amplify servers in your AWS account (alias: list-servers)
  use <app>      Switch the active Amplify server (saved in .shimshimma.active; auto-selected if only 1 app exists)
  deploy         Deploy the active Amplify server (`aws amplifygen3 deploy`; pass --verify to run npm run verify first)
  core           Private server baseline: runs 's3' then 'cognito'
  public-core    Public demo baseline: runs 's3' + MCP_OAUTH_ENABLED=false + RUN_RETENTION_DAYS=3 (no Cognito)
  s3             Create/reuse encrypted TLS-only S3 bucket & connect Amplify S3 integration
  cognito        Create/reuse invite-only Cognito User Pool, Hosted UI domain, confidential
                 App Client, 5 RBAC groups, initial shim-admin user (permanent password),
                 and wire minimal Cognito + MCP_OAUTH_SECRET vars into Amplify Gen 3
  cognito-user   Add/update an OAuth user in an existing Cognito pool with a permanent password
                 (alias: add-user; auto-creates missing group(s))
  bedrock        Connect Amplify first-party Bedrock integration (no static IAM keys) and probe access
  codebuild      Create/reuse isolated AWS CodeBuild project (<app>-verify) for zip verification
  agentcore      Create/reuse PUBLIC Bedrock AgentCore Code Interpreter for python_venv shims
  cloudflare     Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID secrets (+ optional default model)
  polly          Enable Polly with the Amplify execution role (or explicitly create IAM user keys)
  openrouter     Set OPENROUTER_API_KEY (secret) and optional OPENROUTER_DEFAULT_MODEL
  youtube        Set YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN (secrets)
  cleanup-runs   Immediately purge runs & S3 artifacts older than --days N (default 3) directly in DB + S3
  schedule-cleanup Configure AWS EventBridge Scheduler (every 3 days) + CRON_SECRET + RUN_RETENTION_DAYS=3
  install-shim   Install a local shim directory or .zip directly into DB + S3 (no HTTP upload)
  clone-shim     Pull a shim from a source server and publish it directly into this DB + S3
  status         Inspect live Amplify vars and report readiness for Core + every aws_bridge shim

Global options:
  --prefix <prefix>     App prefix for Amplify app, S3, Cognito, Bedrock, Polly (saved in .shimshimma.prefix)
  --app <name>          Amplify app name (default: APP_PREFIX or amplify.jsonc)
  --env <env>           Amplify environment (default: production)
  --region <region>     AWS region (default: us-east-1)
  --origin <https://..> Public app origin with no trailing slash (default: https://<app>.amplify.app)
  --config <file>       Source a local KEY=VALUE file (e.g. setup.local.env, gitignored)
  --verify              Run `npm run verify` locally before deploying (for 'deploy')
  --dry-run             Print every AWS/Amplify command without mutating anything
  --non-interactive     Never prompt; require values via flags, env vars, or --config
  -h, --help            Show this help message

Subcommand options:
  --bucket <name>       Override S3 bucket name (default: <app>-uploads-<account-id>)
  --model-arn <arn>     Pin a Bedrock model/inference profile ARN (for 'bedrock')
  --iam-role            Use the Amplify execution role for Polly (default; for 'polly')
  --iam-user-keys       Create a dedicated Polly IAM user and store its keys (for 'polly'; less preferred)
  --pool-id <id>        Cognito User Pool ID (for 'cognito' / 'cognito-user')
  --email <email>       User email (for 'cognito-user' / 'add-user')
  --password <pass>     Permanent password (for 'cognito-user'; prefer USER_PASSWORD env var)
  --group <name>        Target Cognito group or comma-separated list (alias: --groups)
  --replace-groups      Remove user from any other Cognito groups so only --group remains

Described environment / setup.local.env variables:
  APP_PREFIX               Prefix applied to all AWS resources & Amplify app (saved in .shimshimma.prefix)
  APP_NAME                 Amplify Gen 3 app name (defaults to APP_PREFIX)
  AMPLIFY_ENV              Amplify environment (default: production)
  AWS_REGION               AWS region (default: us-east-1)
  APP_ORIGIN               Public HTTPS origin (no trailing slash)
  S3_BUCKET_NAME           S3 bucket name for uploads/media/backups
  S3_INTEGRATION_NAME      Amplify S3 integration name (default: <app>_uploads)
  COGNITO_USER_POOL_ID     Existing Cognito User Pool ID (auto-created by 'cognito' if unset)
  ADMIN_EMAIL              Initial shim-admin email (for 'cognito')
  ADMIN_PASSWORD           Initial shim-admin permanent password (for 'cognito'; >=8 chars, Aa1!)
  MCP_OAUTH_SECRET         OAuth signing secret (auto-generated via openssl if unset)
  USER_EMAIL               New user email (for 'cognito-user')
  USER_PASSWORD            New user permanent password (for 'cognito-user')
  USER_GROUP               RBAC group for new user (default: shim-paid)
  BEDROCK_INTEGRATION_NAME Amplify Bedrock integration name (default: <app>_bedrock)
  BEDROCK_MODEL_ARN        Optional Bedrock foundation model / inference profile ARN
  POLLY_IAM_USER_NAME      IAM user name for Polly bridge (default: <app>-polly-bridge)
  CLOUDFLARE_API_TOKEN     Cloudflare API token with Workers AI permission (stored as secret)
  CLOUDFLARE_ACCOUNT_ID    Cloudflare Account ID (stored as secret)
  CLOUDFLARE_DEFAULT_MODEL Optional default Workers AI model (e.g. @cf/meta/llama-3.3-70b-instruct-fp8-fast)
  OPENROUTER_API_KEY       OpenRouter API key (stored as secret)
  OPENROUTER_DEFAULT_MODEL Optional default OpenRouter model (e.g. openrouter/auto)
  YOUTUBE_CLIENT_ID        Google OAuth Client ID (stored as secret)
  YOUTUBE_CLIENT_SECRET    Google OAuth Client Secret (stored as secret)
  YOUTUBE_REFRESH_TOKEN    Google OAuth Refresh Token (stored as secret)

Examples:
  ./setup.sh status
  ./setup.sh core --dry-run
  ./setup.sh core
  ./setup.sh bedrock --model-arn arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-lite-v1:0
  ./setup.sh cloudflare
  ./setup.sh polly --iam-role
  ./setup.sh cognito-user --email user@example.com --group shim-protected --replace-groups
EOF
}

# Switch active Amplify server (saved in .shimshimma.active)
if [[ "${1:-}" == "use" ]]; then
  TARGET_APP="$(printf '%s' "${2:-}" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9-]//g')"
  if [[ -z "${TARGET_APP}" ]]; then
    echo "Usage: ./setup.sh use <amplify-app-name>" >&2
    exit 1
  fi
  printf '%s\n' "${TARGET_APP}" > "${ACTIVE_APP_FILE}"
  printf 'Active Amplify server switched to: %s (https://%s.amplify.app)\n' "${TARGET_APP}" "${TARGET_APP}"
  exit 0
fi

# Direct DB + S3 shim commands (bypass HTTP upload endpoints completely)
if [[ "${1:-}" == "install-shim" || "${1:-}" == "clone-shim" || "${1:-}" == "cleanup-runs" ]]; then
  SUBCMD="$1"
  shift
  if ! command -v node >/dev/null 2>&1; then
    echo "Error: Node.js 22+ is required for './setup.sh ${SUBCMD}'." >&2
    exit 1
  fi
  exec node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
    --import "${ROOT_DIR}/tests/support/register-ts.mjs" \
    "${ROOT_DIR}/scripts/shim_db_ctl.mjs" "${SUBCMD}" "$@"
fi

COMMAND=""
CONFIG_FILE=""
DRY_RUN=0
NON_INTERACTIVE=0
IAM_ROLE_MODE=1
REPLACE_GROUPS=0
RUN_VERIFY=0
SINGLE_SERVER_AUTO=0

CLI_APP_PREFIX=""
CLI_APP_NAME=""
CLI_AMPLIFY_ENV=""
CLI_AWS_REGION=""
CLI_APP_ORIGIN=""
CLI_BUCKET=""
CLI_MODEL_ARN=""
CLI_POOL_ID=""
CLI_USER_EMAIL=""
CLI_USER_PASSWORD=""
CLI_USER_GROUP=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    servers|list-servers|deploy|core|public-core|s3|cognito|cognito-user|add-user|bedrock|codebuild|agentcore|cloudflare|polly|openrouter|youtube|schedule-cleanup|status)
      if [[ -n "${COMMAND}" ]]; then
        echo "Error: Unexpected extra command '$1' (already saw '${COMMAND}')." >&2
        exit 1
      fi
      if [[ "$1" == "add-user" ]]; then
        COMMAND="cognito-user"
      elif [[ "$1" == "list-servers" ]]; then
        COMMAND="servers"
      else
        COMMAND="$1"
      fi
      shift
      ;;
    --prefix) CLI_APP_PREFIX="${2:?Missing value for --prefix}"; shift 2 ;;
    --prefix=*) CLI_APP_PREFIX="${1#*=}"; shift ;;
    --app) CLI_APP_NAME="${2:?Missing value for --app}"; shift 2 ;;
    --app=*) CLI_APP_NAME="${1#*=}"; shift ;;
    --env|-e) CLI_AMPLIFY_ENV="${2:?Missing value for --env}"; shift 2 ;;
    --env=*) CLI_AMPLIFY_ENV="${1#*=}"; shift ;;
    --region) CLI_AWS_REGION="${2:?Missing value for --region}"; shift 2 ;;
    --region=*) CLI_AWS_REGION="${1#*=}"; shift ;;
    --origin) CLI_APP_ORIGIN="${2:?Missing value for --origin}"; shift 2 ;;
    --origin=*) CLI_APP_ORIGIN="${1#*=}"; shift ;;
    --config) CONFIG_FILE="${2:?Missing value for --config}"; shift 2 ;;
    --config=*) CONFIG_FILE="${1#*=}"; shift ;;
    --bucket) CLI_BUCKET="${2:?Missing value for --bucket}"; shift 2 ;;
    --bucket=*) CLI_BUCKET="${1#*=}"; shift ;;
    --model-arn) CLI_MODEL_ARN="${2:?Missing value for --model-arn}"; shift 2 ;;
    --model-arn=*) CLI_MODEL_ARN="${1#*=}"; shift ;;
    --pool-id) CLI_POOL_ID="${2:?Missing value for --pool-id}"; shift 2 ;;
    --pool-id=*) CLI_POOL_ID="${1#*=}"; shift ;;
    --email) CLI_USER_EMAIL="${2:?Missing value for --email}"; shift 2 ;;
    --email=*) CLI_USER_EMAIL="${1#*=}"; shift ;;
    --password) CLI_USER_PASSWORD="${2:?Missing value for --password}"; shift 2 ;;
    --password=*) CLI_USER_PASSWORD="${1#*=}"; shift ;;
    --group|--groups) CLI_USER_GROUP="${2:?Missing value for $1}"; shift 2 ;;
    --group=*|--groups=*) CLI_USER_GROUP="${1#*=}"; shift ;;
    --replace-groups) REPLACE_GROUPS=1; shift ;;
    --iam-role) IAM_ROLE_MODE=1; shift ;;
    --iam-user-keys) IAM_ROLE_MODE=0; shift ;;
    --verify) RUN_VERIFY=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --non-interactive) NON_INTERACTIVE=1; shift ;;
    -h|--help|help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown argument '$1'. Run './setup.sh --help' for usage." >&2
      exit 1
      ;;
  esac
done

if [[ -z "${COMMAND}" ]]; then
  usage
  exit 1
fi

if [[ -n "${CONFIG_FILE}" ]]; then
  if [[ ! -f "${CONFIG_FILE}" ]]; then
    echo "Error: Config file not found: ${CONFIG_FILE}" >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  source "${CONFIG_FILE}"
fi

SAVED_PREFIX="$(read_saved_prefix)"
APP_PREFIX="${CLI_APP_PREFIX:-${CLI_APP_NAME:-${APP_PREFIX:-${SAVED_PREFIX:-}}}}"
if [[ "${COMMAND}" != "servers" ]]; then
  if [[ -z "${APP_PREFIX}" ]]; then
    detected_single="$(auto_detect_single_amplify_app)"
    if [[ -n "${detected_single}" ]]; then
      APP_PREFIX="${detected_single}"
      SINGLE_SERVER_AUTO=1
      printf 'Auto-selected the only Amplify server in %s: %s\n' "${CLI_AWS_REGION:-${AWS_REGION:-us-east-1}}" "${APP_PREFIX}"
    fi
  fi
  if [[ -z "${APP_PREFIX}" && "${NON_INTERACTIVE}" -eq 0 ]]; then
    default_prefix="$(read_default_app_name)"
    if [[ -n "${default_prefix}" ]]; then
      read -r -p "Amplify app / prefix [${default_prefix}]: " prompted_prefix || true
      APP_PREFIX="${prompted_prefix:-${default_prefix}}"
    else
      read -r -p "Amplify app / prefix (e.g. shim, shimma): " prompted_prefix || true
      APP_PREFIX="${prompted_prefix:-}"
    fi
  fi
  APP_PREFIX="$(printf '%s' "${APP_PREFIX:-$(read_default_app_name)}" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9-]//g')"
  if [[ -z "${APP_PREFIX}" ]]; then
    echo "Error: No active Amplify app set. Run './setup.sh servers' to list apps, './setup.sh use <app>' to pick one, or pass --app <name>." >&2
    exit 1
  fi
  if [[ "${APP_PREFIX}" != "${SAVED_PREFIX}" && "${COMMAND}" != "status" ]]; then
    save_app_prefix "${APP_PREFIX}"
  fi
fi
APP_NAME="${CLI_APP_NAME:-${APP_NAME:-${APP_PREFIX}}}"
AMPLIFY_ENV="${CLI_AMPLIFY_ENV:-${AMPLIFY_ENV:-production}}"
AWS_REGION="${CLI_AWS_REGION:-${AWS_REGION:-us-east-1}}"
APP_ORIGIN="${CLI_APP_ORIGIN:-${APP_ORIGIN:-https://${APP_NAME}.amplify.app}}"
APP_ORIGIN="${APP_ORIGIN%/}"
S3_BUCKET_NAME="${CLI_BUCKET:-${S3_BUCKET_NAME:-}}"
S3_INTEGRATION_NAME="${S3_INTEGRATION_NAME:-${APP_NAME}_uploads}"
BEDROCK_INTEGRATION_NAME="${BEDROCK_INTEGRATION_NAME:-${APP_NAME}_bedrock}"
BEDROCK_MODEL_ARN="${CLI_MODEL_ARN:-${BEDROCK_MODEL_ARN:-}}"
POLLY_IAM_USER_NAME="${POLLY_IAM_USER_NAME:-${APP_NAME}-polly-bridge}"
COGNITO_USER_POOL_ID="${CLI_POOL_ID:-${COGNITO_USER_POOL_ID:-}}"
USER_EMAIL="${CLI_USER_EMAIL:-${USER_EMAIL:-}}"
USER_PASSWORD="${CLI_USER_PASSWORD:-${USER_PASSWORD:-}}"
USER_GROUP="${CLI_USER_GROUP:-${USER_GROUP:-shim-paid}}"

# --- Helpers ---

log_step() {
  printf '\n==> %s\n' "$1"
}

log_warn() {
  printf 'WARNING: %s\n' "$1" >&2
}

die() {
  printf 'ERROR: %s\n' "$1" >&2
  exit 1
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    die "Required command '$1' is not installed or not in PATH."
  fi
}

print_cmd() {
  printf '  [dry-run]'
  local arg
  for arg in "$@"; do
    printf ' %q' "${arg}"
  done
  printf '\n'
}

prompt_var() {
  local var_name="$1"
  local prompt_text="$2"
  local default_val="${3:-}"
  local current_val="${!var_name:-}"

  if [[ -n "${current_val}" ]]; then
    return 0
  fi
  if [[ "${NON_INTERACTIVE}" -eq 1 ]]; then
    if [[ -n "${default_val}" ]]; then
      printf -v "${var_name}" '%s' "${default_val}"
      return 0
    fi
    die "Missing required variable '${var_name}' in --non-interactive mode."
  fi

  local input=""
  if [[ -n "${default_val}" ]]; then
    read -r -p "${prompt_text} [${default_val}]: " input
    input="${input:-${default_val}}"
  else
    read -r -p "${prompt_text}: " input
  fi
  if [[ -z "${input}" ]]; then
    die "'${var_name}' cannot be empty."
  fi
  printf -v "${var_name}" '%s' "${input}"
}

prompt_secret() {
  local var_name="$1"
  local prompt_text="$2"
  local current_val="${!var_name:-}"

  if [[ -n "${current_val}" ]]; then
    return 0
  fi
  if [[ "${NON_INTERACTIVE}" -eq 1 ]]; then
    die "Missing required secret '${var_name}' in --non-interactive mode."
  fi

  local input=""
  read -r -s -p "${prompt_text}: " input
  printf '\n'
  if [[ -z "${input}" ]]; then
    die "'${var_name}' cannot be empty."
  fi
  printf -v "${var_name}" '%s' "${input}"
}

set_amplify_var() {
  local key="$1"
  local val="$2"
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    print_cmd aws amplifygen3 var set "${key}" "${val}" --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"
    return 0
  fi
  aws amplifygen3 var set "${key}" "${val}" --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}" >/dev/null
  printf '  Set %s\n' "${key}"
}

set_amplify_secret() {
  local key="$1"
  local val="$2"
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    printf '  [dry-run] printf %%s <redacted> | aws amplifygen3 var set %s --secret --app %s -e %s --region %s\n' \
      "${key}" "${APP_NAME}" "${AMPLIFY_ENV}" "${AWS_REGION}"
    return 0
  fi
  printf '%s' "${val}" | aws amplifygen3 var set "${key}" --secret --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}" >/dev/null
  printf '  Set %s (secret)\n' "${key}"
}

AWS_ACCOUNT_ID=""
ensure_aws_session() {
  require_cmd aws
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    AWS_ACCOUNT_ID="000000000000"
    return 0
  fi
  AWS_ACCOUNT_ID="$(aws sts get-caller-identity --query 'Account' --output text 2>/dev/null || true)"
  if [[ -z "${AWS_ACCOUNT_ID}" || "${AWS_ACCOUNT_ID}" == "None" ]]; then
    die "No active AWS credentials found. Run 'aws login' first and retry."
  fi
  printf 'AWS session active (account %s, region %s, app %s, env %s)\n' \
    "${AWS_ACCOUNT_ID}" "${AWS_REGION}" "${APP_NAME}" "${AMPLIFY_ENV}"
}

print_deploy_reminder() {
  cat <<EOF

Next step — deploy so Amplify picks up the updated variables/integrations:
  aws amplifygen3 deploy -e ${AMPLIFY_ENV} --region ${AWS_REGION}
EOF
}

# --- Subcommands ---

setup_s3() {
  log_step "Setting up Amazon S3 (${APP_NAME} / ${AMPLIFY_ENV} / ${AWS_REGION})"
  local bucket="${S3_BUCKET_NAME:-${APP_NAME}-uploads-${AWS_ACCOUNT_ID}}"
  if [[ "${NON_INTERACTIVE}" -eq 0 && "${SINGLE_SERVER_AUTO}" -eq 0 && -z "${S3_BUCKET_NAME}" ]]; then
    local typed=""
    read -r -p "S3 bucket name [${bucket}]: " typed
    bucket="${typed:-${bucket}}"
  fi

  local policy_json
  policy_json="{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"DenyInsecureTransport\",\"Effect\":\"Deny\",\"Principal\":\"*\",\"Action\":\"s3:*\",\"Resource\":[\"arn:aws:s3:::${bucket}\",\"arn:aws:s3:::${bucket}/*\"],\"Condition\":{\"Bool\":{\"aws:SecureTransport\":\"false\"}}}]}"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    if [[ "${AWS_REGION}" == "us-east-1" ]]; then
      print_cmd aws s3api create-bucket --bucket "${bucket}" --region "${AWS_REGION}"
    else
      print_cmd aws s3api create-bucket --bucket "${bucket}" --region "${AWS_REGION}" \
        --create-bucket-configuration "LocationConstraint=${AWS_REGION}"
    fi
    print_cmd aws s3api put-public-access-block --bucket "${bucket}" --region "${AWS_REGION}" \
      --public-access-block-configuration "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"
    print_cmd aws s3api put-bucket-encryption --bucket "${bucket}" --region "${AWS_REGION}" \
      --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
    print_cmd aws s3api put-bucket-policy --bucket "${bucket}" --region "${AWS_REGION}" --policy "${policy_json}"
    print_cmd aws amplifygen3 integration connect s3 --name "${S3_INTEGRATION_NAME}" --id "${bucket}" \
      --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"
    return 0
  fi

  if aws s3api head-bucket --bucket "${bucket}" --region "${AWS_REGION}" >/dev/null 2>&1; then
    printf '  Reusing existing S3 bucket: %s\n' "${bucket}"
  else
    printf '  Creating S3 bucket: %s\n' "${bucket}"
    if [[ "${AWS_REGION}" == "us-east-1" ]]; then
      aws s3api create-bucket --bucket "${bucket}" --region "${AWS_REGION}" >/dev/null
    else
      aws s3api create-bucket --bucket "${bucket}" --region "${AWS_REGION}" \
        --create-bucket-configuration "LocationConstraint=${AWS_REGION}" >/dev/null
    fi
  fi

  aws s3api put-public-access-block --bucket "${bucket}" --region "${AWS_REGION}" \
    --public-access-block-configuration "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"
  aws s3api put-bucket-encryption --bucket "${bucket}" --region "${AWS_REGION}" \
    --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
  aws s3api put-bucket-policy --bucket "${bucket}" --region "${AWS_REGION}" --policy "${policy_json}"
  aws amplifygen3 integration connect s3 --name "${S3_INTEGRATION_NAME}" --id "${bucket}" \
    --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"
  printf '  Connected Amplify S3 integration "%s" -> %s (injects BUCKET_NAME, BUCKET_REGION)\n' \
    "${S3_INTEGRATION_NAME}" "${bucket}"
}

ensure_cognito_group() {
  local pool_id="$1"
  local group="$2"
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    print_cmd aws cognito-idp create-group --region "${AWS_REGION}" --user-pool-id "${pool_id}" --group-name "${group}"
    return 0
  fi
  if ! aws cognito-idp get-group --region "${AWS_REGION}" --user-pool-id "${pool_id}" --group-name "${group}" >/dev/null 2>&1; then
    aws cognito-idp create-group --region "${AWS_REGION}" --user-pool-id "${pool_id}" --group-name "${group}" >/dev/null
    printf '  Created Cognito group: %s\n' "${group}"
  fi
}

warn_if_custom_group() {
  local group="$1"
  case "${group}" in
    shim-viewer|shim-free|shim-paid|shim-protected|shim-admin|shim:*)
      ;;
    *)
      log_warn "Group '${group}' is not a default DB principal group (shim-viewer, shim-free, shim-paid, shim-protected, shim-admin, or shim:<slug>). Add/verify a matching 'group' rule in Settings -> Access & OAuth permissions so it does not fall back to the DB default role."
      ;;
  esac
}

add_cognito_user_to_pool() {
  local pool_id="$1"
  local email="$2"
  local password="$3"
  local groups_csv="$4"
  local replace_groups="${5:-0}"

  local raw_groups=()
  local target_groups=()
  local requested_set=" "
  local g=""
  IFS=',' read -r -a raw_groups <<< "${groups_csv}"
  for g in "${raw_groups[@]}"; do
    g="$(printf '%s' "${g}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    if [[ -n "${g}" && "${requested_set}" != *" ${g} "* ]]; then
      target_groups+=("${g}")
      requested_set="${requested_set}${g} "
    fi
  done
  if [[ ${#target_groups[@]} -eq 0 ]]; then
    die "At least one Cognito group name is required."
  fi

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    for g in "${target_groups[@]}"; do
      ensure_cognito_group "${pool_id}" "${g}"
      warn_if_custom_group "${g}"
    done
    print_cmd aws cognito-idp admin-create-user --region "${AWS_REGION}" --user-pool-id "${pool_id}" \
      --username "${email}" --user-attributes "Name=email,Value=${email}" "Name=email_verified,Value=true" \
      --message-action SUPPRESS
    if [[ "${replace_groups}" -eq 1 ]]; then
      print_cmd aws cognito-idp admin-list-groups-for-user --region "${AWS_REGION}" --user-pool-id "${pool_id}" \
        --username "${email}" --query 'Groups[].GroupName' --output text
      printf '  [dry-run] Remove user from any existing Cognito group not in: %s\n' "${groups_csv}"
    fi
    for g in "${target_groups[@]}"; do
      print_cmd aws cognito-idp admin-add-user-to-group --region "${AWS_REGION}" --user-pool-id "${pool_id}" \
        --username "${email}" --group-name "${g}"
    done
    printf '  [dry-run] aws cognito-idp admin-set-user-password --region %s --user-pool-id %s --username %s --password <redacted> --permanent\n' \
      "${AWS_REGION}" "${pool_id}" "${email}"
    return 0
  fi

  for g in "${target_groups[@]}"; do
    ensure_cognito_group "${pool_id}" "${g}"
    warn_if_custom_group "${g}"
  done

  local username=""
  username="$(aws cognito-idp admin-get-user \
    --region "${AWS_REGION}" --user-pool-id "${pool_id}" --username "${email}" \
    --query 'Username' --output text 2>/dev/null || true)"
  if [[ -z "${username}" || "${username}" == "None" ]]; then
    username="$(aws cognito-idp admin-create-user \
      --region "${AWS_REGION}" \
      --user-pool-id "${pool_id}" \
      --username "${email}" \
      --user-attributes "Name=email,Value=${email}" "Name=email_verified,Value=true" \
      --message-action SUPPRESS \
      --query 'User.Username' --output text)"
    printf '  Created user: %s (%s)\n' "${email}" "${username}"
  else
    printf '  Reusing existing user: %s (%s)\n' "${email}" "${username}"
  fi

  if [[ "${replace_groups}" -eq 1 ]]; then
    local existing_groups_raw=""
    existing_groups_raw="$(aws cognito-idp admin-list-groups-for-user \
      --region "${AWS_REGION}" --user-pool-id "${pool_id}" --username "${username}" \
      --query 'Groups[].GroupName' --output text 2>/dev/null || true)"
    local existing=""
    for existing in ${existing_groups_raw}; do
      if [[ "${existing}" != "None" && "${requested_set}" != *" ${existing} "* ]]; then
        aws cognito-idp admin-remove-user-from-group \
          --region "${AWS_REGION}" --user-pool-id "${pool_id}" \
          --username "${username}" --group-name "${existing}"
        printf '  Removed user from group: %s\n' "${existing}"
      fi
    done
  fi

  for g in "${target_groups[@]}"; do
    aws cognito-idp admin-add-user-to-group \
      --region "${AWS_REGION}" \
      --user-pool-id "${pool_id}" \
      --username "${username}" \
      --group-name "${g}"
  done

  aws cognito-idp admin-set-user-password \
    --region "${AWS_REGION}" \
    --user-pool-id "${pool_id}" \
    --username "${username}" \
    --password "${password}" \
    --permanent
  printf '  Set permanent password & assigned group(s) "%s" (UserStatus=CONFIRMED)\n' "${groups_csv}"
}

setup_cognito() {
  log_step "Setting up Amazon Cognito & MCP OAuth (${APP_NAME} / ${AMPLIFY_ENV} / ${AWS_REGION})"
  require_cmd openssl

  prompt_var ADMIN_EMAIL "Initial shim-admin email"
  prompt_secret ADMIN_PASSWORD "Initial shim-admin permanent password (>=8 chars, upper/lower/number/symbol)"

  local pool_id="${COGNITO_USER_POOL_ID:-}"
  local domain_prefix=""
  local domain=""
  local client_id=""
  local client_secret=""
  local oauth_secret="${MCP_OAUTH_SECRET:-$(openssl rand -hex 32)}"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    pool_id="${pool_id:-<USER_POOL_ID>}"
    domain_prefix="$(printf '%s' "${pool_id}" | tr '[:upper:]' '[:lower:]' | tr -d '_-')"
    domain="${domain_prefix}.auth.${AWS_REGION}.amazoncognito.com"
    client_id="<CLIENT_ID>"
    client_secret="<CLIENT_SECRET>"

    print_cmd aws cognito-idp create-user-pool --region "${AWS_REGION}" --pool-name "${APP_NAME}" \
      --username-attributes email --auto-verified-attributes email \
      --username-configuration CaseSensitive=false \
      --admin-create-user-config AllowAdminCreateUserOnly=true,UnusedAccountValidityDays=7 \
      --deletion-protection ACTIVE \
      --policies "PasswordPolicy={MinimumLength=8,RequireUppercase=true,RequireLowercase=true,RequireNumbers=true,RequireSymbols=true,TemporaryPasswordValidityDays=7}"
    print_cmd aws cognito-idp create-user-pool-domain --region "${AWS_REGION}" \
      --user-pool-id "${pool_id}" --domain "${domain_prefix}"
    print_cmd aws cognito-idp create-user-pool-client --region "${AWS_REGION}" \
      --user-pool-id "${pool_id}" --client-name "${APP_NAME}-mcp" --generate-secret \
      --allowed-o-auth-flows-user-pool-client --allowed-o-auth-flows code \
      --allowed-o-auth-scopes openid email profile \
      --supported-identity-providers COGNITO \
      --explicit-auth-flows ALLOW_REFRESH_TOKEN_AUTH ALLOW_USER_AUTH ALLOW_USER_SRP_AUTH \
      --callback-urls "${APP_ORIGIN}/mcp/oauth/cognito/callback" \
      --logout-urls "${APP_ORIGIN}/"
    local g
    for g in shim-viewer shim-free shim-paid shim-protected shim-admin; do
      print_cmd aws cognito-idp create-group --region "${AWS_REGION}" --user-pool-id "${pool_id}" --group-name "${g}"
    done
    add_cognito_user_to_pool "${pool_id}" "${ADMIN_EMAIL}" "${ADMIN_PASSWORD}" "shim-admin"
    set_amplify_var AMPLIFY_APP_ORIGIN "${APP_ORIGIN}"
    set_amplify_var SHIMSHIMMA_APP_PREFIX "${APP_PREFIX}"
  set_amplify_var COGNITO_USER_POOL_ID "${pool_id}"
    set_amplify_var COGNITO_CLIENT_ID "${client_id}"
    set_amplify_var COGNITO_DOMAIN "${domain}"
    set_amplify_secret COGNITO_CLIENT_SECRET "${client_secret}"
    set_amplify_secret MCP_OAUTH_SECRET "${oauth_secret}"
    return 0
  fi

  # 1. User Pool
  if [[ -z "${pool_id}" ]]; then
    pool_id="$(aws cognito-idp list-user-pools --region "${AWS_REGION}" --max-results 60 \
      --query "UserPools[?Name=='${APP_NAME}'].Id | [0]" --output text 2>/dev/null || true)"
    if [[ "${pool_id}" == "None" ]]; then
      pool_id=""
    fi
  fi
  if [[ -z "${pool_id}" ]]; then
    pool_id="$(aws cognito-idp create-user-pool \
      --region "${AWS_REGION}" \
      --pool-name "${APP_NAME}" \
      --username-attributes email \
      --auto-verified-attributes email \
      --username-configuration CaseSensitive=false \
      --admin-create-user-config AllowAdminCreateUserOnly=true,UnusedAccountValidityDays=7 \
      --deletion-protection ACTIVE \
      --policies "PasswordPolicy={MinimumLength=8,RequireUppercase=true,RequireLowercase=true,RequireNumbers=true,RequireSymbols=true,TemporaryPasswordValidityDays=7}" \
      --query 'UserPool.Id' --output text)"
    printf '  Created User Pool: %s\n' "${pool_id}"
  else
    printf '  Reusing User Pool: %s\n' "${pool_id}"
  fi

  # 2. Hosted UI Domain
  domain_prefix="$(aws cognito-idp describe-user-pool --region "${AWS_REGION}" --user-pool-id "${pool_id}" \
    --query 'UserPool.Domain' --output text 2>/dev/null || true)"
  if [[ -z "${domain_prefix}" || "${domain_prefix}" == "None" ]]; then
    domain_prefix="$(printf '%s' "${pool_id}" | tr '[:upper:]' '[:lower:]' | tr -d '_-')"
    aws cognito-idp create-user-pool-domain \
      --region "${AWS_REGION}" \
      --user-pool-id "${pool_id}" \
      --domain "${domain_prefix}" >/dev/null
    printf '  Created Hosted UI domain prefix: %s\n' "${domain_prefix}"
  else
    printf '  Reusing Hosted UI domain prefix: %s\n' "${domain_prefix}"
  fi
  domain="${domain_prefix}.auth.${AWS_REGION}.amazoncognito.com"

  # 3. Confidential OAuth App Client
  client_id="$(aws cognito-idp list-user-pool-clients --region "${AWS_REGION}" --user-pool-id "${pool_id}" \
    --query "UserPoolClients[?ClientName=='${APP_NAME}-mcp'].ClientId | [0]" --output text 2>/dev/null || true)"
  if [[ -z "${client_id}" || "${client_id}" == "None" ]]; then
    client_id="$(aws cognito-idp create-user-pool-client \
      --region "${AWS_REGION}" \
      --user-pool-id "${pool_id}" \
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
    printf '  Created App Client: %s\n' "${client_id}"
  else
    printf '  Reusing App Client: %s\n' "${client_id}"
  fi

  client_secret="$(aws cognito-idp describe-user-pool-client \
    --region "${AWS_REGION}" \
    --user-pool-id "${pool_id}" \
    --client-id "${client_id}" \
    --query 'UserPoolClient.ClientSecret' --output text)"

  # 4. RBAC groups
  local g
  for g in shim-viewer shim-free shim-paid shim-protected shim-admin; do
    if ! aws cognito-idp get-group --region "${AWS_REGION}" --user-pool-id "${pool_id}" --group-name "${g}" >/dev/null 2>&1; then
      aws cognito-idp create-group --region "${AWS_REGION}" --user-pool-id "${pool_id}" --group-name "${g}" >/dev/null
    fi
  done
  printf '  Ensured RBAC groups: shim-viewer, shim-free, shim-paid, shim-protected, shim-admin\n'

  # 5. Initial admin user
  add_cognito_user_to_pool "${pool_id}" "${ADMIN_EMAIL}" "${ADMIN_PASSWORD}" "shim-admin"

  # 6. Wire minimal Amplify env vars (COGNITO_REGION is inferred automatically from COGNITO_USER_POOL_ID)
  set_amplify_var AMPLIFY_APP_ORIGIN "${APP_ORIGIN}"
  set_amplify_var SHIMSHIMMA_APP_PREFIX "${APP_PREFIX}"
  set_amplify_var COGNITO_USER_POOL_ID "${pool_id}"
  set_amplify_var COGNITO_CLIENT_ID "${client_id}"
  set_amplify_var COGNITO_DOMAIN "${domain}"
  if [[ -n "${client_secret}" && "${client_secret}" != "None" ]]; then
    set_amplify_secret COGNITO_CLIENT_SECRET "${client_secret}"
  fi
  set_amplify_secret MCP_OAUTH_SECRET "${oauth_secret}"
}

discover_cognito_pool_id() {
  if [[ -n "${COGNITO_USER_POOL_ID:-}" ]]; then
    printf '%s' "${COGNITO_USER_POOL_ID}"
    return 0
  fi
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    printf '%s' "<USER_POOL_ID>"
    return 0
  fi
  local found=""
  found="$(aws amplifygen3 var get COGNITO_USER_POOL_ID --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}" 2>/dev/null || true)"
  if [[ -z "${found}" || "${found}" == "None" ]]; then
    found="$(aws cognito-idp list-user-pools --region "${AWS_REGION}" --max-results 60 \
      --query "UserPools[?Name=='${APP_NAME}'].Id | [0]" --output text 2>/dev/null || true)"
  fi
  if [[ -z "${found}" || "${found}" == "None" ]]; then
    die "Could not find COGNITO_USER_POOL_ID. Pass COGNITO_USER_POOL_ID=... or run './setup.sh cognito' first."
  fi
  printf '%s' "${found}"
}

setup_cognito_user() {
  log_step "Adding Cognito OAuth user (${APP_NAME} / ${AMPLIFY_ENV} / ${AWS_REGION})"
  local pool_id
  pool_id="$(discover_cognito_pool_id)"
  prompt_var USER_EMAIL "User email"
  prompt_var USER_GROUP "RBAC group(s), comma-separated (e.g. shim-paid, shim-protected)" "${USER_GROUP}"
  prompt_secret USER_PASSWORD "Permanent password (>=8 chars, upper/lower/number/symbol)"

  add_cognito_user_to_pool "${pool_id}" "${USER_EMAIL}" "${USER_PASSWORD}" "${USER_GROUP}" "${REPLACE_GROUPS}"
}

setup_bedrock() {
  log_step "Setting up Amazon Bedrock (${APP_NAME} / ${AMPLIFY_ENV} / ${AWS_REGION})"
  local args=(amplifygen3 integration connect bedrock --name "${BEDROCK_INTEGRATION_NAME}" --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}")
  if [[ -n "${BEDROCK_MODEL_ARN}" ]]; then
    args+=(--arn "${BEDROCK_MODEL_ARN}")
  fi

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    print_cmd aws "${args[@]}"
    print_cmd aws bedrock list-foundation-models --region "${AWS_REGION}" --by-output-modality TEXT --query 'length(modelSummaries)' --output text
    return 0
  fi

  aws "${args[@]}"
  printf '  Connected Amplify Bedrock integration "%s" (injects BEDROCK_REGION)\n' "${BEDROCK_INTEGRATION_NAME}"

  local model_count=""
  model_count="$(aws bedrock list-foundation-models --region "${AWS_REGION}" --by-output-modality TEXT \
    --query 'length(modelSummaries)' --output text 2>/dev/null || true)"
  if [[ -n "${model_count}" && "${model_count}" != "None" ]]; then
    printf '  Bedrock probe OK: %s text foundation models listed in %s.\n' "${model_count}" "${AWS_REGION}"
    printf '  Note: invoke any AWS Marketplace-backed model once in the Bedrock console playground if needed.\n'
  else
    log_warn "Could not list Bedrock models in ${AWS_REGION}. Verify account-level Bedrock model access in the AWS Console."
  fi
}

setup_polly() {
  log_step "Setting up Amazon Polly (${APP_NAME} / ${AMPLIFY_ENV} / ${AWS_REGION})"
  local policy_doc='{"Version":"2012-10-17","Statement":[{"Sid":"ShimShimmaPollyBridge","Effect":"Allow","Action":["polly:SynthesizeSpeech","polly:DescribeVoices"],"Resource":"*"}]}'

  if [[ "${IAM_ROLE_MODE}" -eq 1 ]]; then
    set_amplify_var POLLY_USE_IAM_ROLE "true"
    cat <<EOF
  Enabled POLLY_USE_IAM_ROLE=true (no IAM user or static keys created).
  Attach this least-privilege policy to the Amplify execution role used by the deployed app:
    ${policy_doc}
EOF
    return 0
  fi

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    print_cmd aws iam create-user --user-name "${POLLY_IAM_USER_NAME}"
    print_cmd aws iam put-user-policy --user-name "${POLLY_IAM_USER_NAME}" \
      --policy-name ShimShimmaPollyBridge --policy-document "${policy_doc}"
    print_cmd aws iam create-access-key --user-name "${POLLY_IAM_USER_NAME}"
    set_amplify_secret POLLY_BRIDGE_ACCESS_KEY_ID "<ACCESS_KEY_ID>"
    set_amplify_secret POLLY_BRIDGE_SECRET_ACCESS_KEY "<SECRET_ACCESS_KEY>"
    return 0
  fi

  if aws iam get-user --user-name "${POLLY_IAM_USER_NAME}" >/dev/null 2>&1; then
    printf '  Reusing IAM user: %s\n' "${POLLY_IAM_USER_NAME}"
  else
    aws iam create-user --user-name "${POLLY_IAM_USER_NAME}" >/dev/null
    printf '  Created IAM user: %s\n' "${POLLY_IAM_USER_NAME}"
  fi

  aws iam put-user-policy --user-name "${POLLY_IAM_USER_NAME}" \
    --policy-name ShimShimmaPollyBridge --policy-document "${policy_doc}"

  local key_pair=""
  key_pair="$(aws iam create-access-key --user-name "${POLLY_IAM_USER_NAME}" \
    --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text)"
  local access_key_id=""
  local secret_access_key=""
  read -r access_key_id secret_access_key <<< "${key_pair}"
  if [[ -z "${access_key_id}" || -z "${secret_access_key}" ]]; then
    die "Failed to create IAM access key for ${POLLY_IAM_USER_NAME}."
  fi

  set_amplify_secret POLLY_BRIDGE_ACCESS_KEY_ID "${access_key_id}"
  set_amplify_secret POLLY_BRIDGE_SECRET_ACCESS_KEY "${secret_access_key}"
}

setup_cloudflare() {
  log_step "Setting up Cloudflare Workers AI (${APP_NAME} / ${AMPLIFY_ENV})"
  prompt_secret CLOUDFLARE_API_TOKEN "Cloudflare API token"
  prompt_secret CLOUDFLARE_ACCOUNT_ID "Cloudflare Account ID"
  CLOUDFLARE_API_TOKEN="$(printf '%s' "${CLOUDFLARE_API_TOKEN}" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  CLOUDFLARE_ACCOUNT_ID="$(printf '%s' "${CLOUDFLARE_ACCOUNT_ID}" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  if [[ -z "${CLOUDFLARE_API_TOKEN}" ]]; then
    die "'CLOUDFLARE_API_TOKEN' cannot be empty."
  fi
  if [[ -z "${CLOUDFLARE_ACCOUNT_ID}" ]]; then
    die "'CLOUDFLARE_ACCOUNT_ID' cannot be empty."
  fi
  set_amplify_secret CLOUDFLARE_API_TOKEN "${CLOUDFLARE_API_TOKEN}"
  set_amplify_secret CLOUDFLARE_ACCOUNT_ID "${CLOUDFLARE_ACCOUNT_ID}"
  if [[ -n "${CLOUDFLARE_DEFAULT_MODEL:-}" ]]; then
    set_amplify_var CLOUDFLARE_DEFAULT_MODEL "${CLOUDFLARE_DEFAULT_MODEL}"
  fi
}

setup_openrouter() {
  log_step "Setting up OpenRouter (${APP_NAME} / ${AMPLIFY_ENV})"
  prompt_secret OPENROUTER_API_KEY "OpenRouter API key"
  set_amplify_secret OPENROUTER_API_KEY "${OPENROUTER_API_KEY}"
  if [[ -n "${OPENROUTER_DEFAULT_MODEL:-}" ]]; then
    set_amplify_var OPENROUTER_DEFAULT_MODEL "${OPENROUTER_DEFAULT_MODEL}"
  fi
}

setup_youtube() {
  log_step "Setting up YouTube Data API v3 (${APP_NAME} / ${AMPLIFY_ENV})"
  if [[ "${NON_INTERACTIVE}" -eq 0 && -z "${YOUTUBE_CLIENT_ID:-}" ]]; then
    cat <<'EOF'
  Note: Google Cloud Console is only needed for the optional youtube-upload shim.
  1. Enable YouTube Data API v3 in Google Cloud Console.
  2. Configure the OAuth consent screen and add yourself as a test user.
  3. Create an OAuth Client ID and mint a refresh token with youtube.upload scope.
EOF
  fi
  prompt_secret YOUTUBE_CLIENT_ID "YOUTUBE_CLIENT_ID"
  prompt_secret YOUTUBE_CLIENT_SECRET "YOUTUBE_CLIENT_SECRET"
  prompt_secret YOUTUBE_REFRESH_TOKEN "YOUTUBE_REFRESH_TOKEN"
  set_amplify_secret YOUTUBE_CLIENT_ID "${YOUTUBE_CLIENT_ID}"
  set_amplify_secret YOUTUBE_CLIENT_SECRET "${YOUTUBE_CLIENT_SECRET}"
  set_amplify_secret YOUTUBE_REFRESH_TOKEN "${YOUTUBE_REFRESH_TOKEN}"
}

show_status() {
  log_step "Amplify Gen 3 readiness status (${APP_NAME} / ${AMPLIFY_ENV} / ${AWS_REGION})"
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    print_cmd aws amplifygen3 var list --all --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"
    return 0
  fi

  local var_dump=""
  var_dump="$(aws amplifygen3 var list --all --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}")"

  has_var() {
    printf '%s\n' "${var_dump}" | grep -q "^$1="
  }
  report_line() {
    local label="$1"
    local ok="$2"
    local detail="$3"
    if [[ "${ok}" == "1" ]]; then
      printf '  [OK]      %-26s %s\n' "${label}" "${detail}"
    else
      printf '  [MISSING] %-26s %s\n' "${label}" "${detail}"
    fi
  }

  local ok_origin=0 ok_s3=0 ok_cognito=0 ok_oauth=0 ok_bedrock=0 ok_cloudflare=0 ok_polly=0 ok_openrouter=0 ok_youtube=0
  has_var AMPLIFY_APP_ORIGIN && ok_origin=1
  has_var BUCKET_NAME && ok_s3=1
  if has_var COGNITO_USER_POOL_ID && has_var COGNITO_CLIENT_ID && has_var COGNITO_DOMAIN; then
    ok_cognito=1
  fi
  has_var MCP_OAUTH_SECRET && ok_oauth=1
  local ok_codebuild=0 ok_agentcore=0
  has_var BEDROCK_REGION && ok_bedrock=1
  has_var CODEBUILD_PROJECT_NAME && ok_codebuild=1
  has_var AGENTCORE_CODE_INTERPRETER_ID && ok_agentcore=1
  if has_var CLOUDFLARE_API_TOKEN && has_var CLOUDFLARE_ACCOUNT_ID; then
    ok_cloudflare=1
  fi
  if has_var POLLY_USE_IAM_ROLE || { has_var POLLY_BRIDGE_ACCESS_KEY_ID && has_var POLLY_BRIDGE_SECRET_ACCESS_KEY; }; then
    ok_polly=1
  fi
  has_var OPENROUTER_API_KEY && ok_openrouter=1
  if has_var YOUTUBE_CLIENT_ID && has_var YOUTUBE_CLIENT_SECRET && has_var YOUTUBE_REFRESH_TOKEN; then
    ok_youtube=1
  fi

  printf 'Core baseline:\n'
  report_line "App origin" "${ok_origin}" "AMPLIFY_APP_ORIGIN"
  report_line "Amazon S3" "${ok_s3}" "BUCKET_NAME (./setup.sh s3)"
  report_line "Amazon Cognito" "${ok_cognito}" "COGNITO_USER_POOL_ID/CLIENT_ID/DOMAIN (./setup.sh cognito)"
  report_line "MCP OAuth secret" "${ok_oauth}" "MCP_OAUTH_SECRET (./setup.sh cognito)"

  printf '\naws_bridge shims:\n'
  report_line "playwright" "1" "No AWS keys required"
  report_line "amplify-knowledge-base" "1" "Uses Postgres (+ S3 if configured)"
  report_line "bedrock" "${ok_bedrock}" "BEDROCK_REGION (./setup.sh bedrock)"
  report_line "codebuild-verify" "${ok_codebuild}" "CODEBUILD_PROJECT_NAME (./setup.sh codebuild)"
  report_line "python_venv (AgentCore)" "${ok_agentcore}" "AGENTCORE_CODE_INTERPRETER_ID (./setup.sh agentcore)"
  report_line "cloudflare-ai" "${ok_cloudflare}" "CLOUDFLARE_API_TOKEN/ACCOUNT_ID (./setup.sh cloudflare)"
  report_line "polly" "${ok_polly}" "POLLY_USE_IAM_ROLE or bridge keys (./setup.sh polly)"
  report_line "openrouter" "${ok_openrouter}" "OPENROUTER_API_KEY (./setup.sh openrouter)"
  report_line "youtube-upload" "${ok_youtube}" "YOUTUBE_* OAuth secrets (./setup.sh youtube)"

  local stale=""
  has_var OPERATOR_AUTH_USERNAME && stale="${stale} OPERATOR_AUTH_USERNAME"
  has_var OPERATOR_AUTH_PASSWORD && stale="${stale} OPERATOR_AUTH_PASSWORD"
  has_var COGNITO_REGION && stale="${stale} COGNITO_REGION"
  if printf '%s\n' "${var_dump}" | grep -q '^MOCK_AWS_BRIDGE=false'; then
    stale="${stale} MOCK_AWS_BRIDGE=false"
  fi
  if [[ -n "${stale}" ]]; then
    printf '\nRedundant / legacy vars detected (safe to delete if unused):%s\n' "${stale}"
  fi
}


setup_schedule_cleanup() {
  log_step "Scheduling 3-day demo run cleanup via AWS EventBridge (${APP_NAME} / ${AMPLIFY_ENV} / ${AWS_REGION})"
  local retention_days="${RUN_RETENTION_DAYS:-3}"
  local cron_secret="${CRON_SECRET:-}"
  if [[ -z "${cron_secret}" ]]; then
    cron_secret="$(openssl rand -hex 24 2>/dev/null || head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi

  set_amplify_var RUN_RETENTION_DAYS "${retention_days}"
  set_amplify_secret CRON_SECRET "${cron_secret}"

  local conn_name="${APP_NAME}-cleanup-conn"
  local dest_name="${APP_NAME}-cleanup-dest"
  local rule_name="${APP_NAME}-cleanup-3d"
  local endpoint="${APP_ORIGIN}/api/cron/cleanup?days=${retention_days}"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    print_cmd aws events create-connection --region "${AWS_REGION}" --name "${conn_name}" --authorization-type API_KEY --auth-parameters "ApiKeyAuthParameters={ApiKeyName=x-cron-secret,ApiKeyValue=<redacted>}"
    print_cmd aws events create-api-destination --region "${AWS_REGION}" --name "${dest_name}" --connection-arn "<conn-arn>" --invocation-endpoint "${endpoint}" --http-method POST
    print_cmd aws events put-rule --region "${AWS_REGION}" --name "${rule_name}" --schedule-expression "rate(${retention_days} days)" --state ENABLED
    printf '  [dry-run] Target %s every %s days (lazy in-app cleanup also active via RUN_RETENTION_DAYS=%s)\n' "${endpoint}" "${retention_days}" "${retention_days}"
    return
  fi

  local conn_arn
  conn_arn="$(aws events describe-connection --region "${AWS_REGION}" --name "${conn_name}" --query 'ConnectionArn' --output text 2>/dev/null || true)"
  if [[ -z "${conn_arn}" || "${conn_arn}" == "None" ]]; then
    conn_arn="$(aws events create-connection --region "${AWS_REGION}" --name "${conn_name}" \
      --authorization-type API_KEY \
      --auth-parameters "ApiKeyAuthParameters={ApiKeyName=x-cron-secret,ApiKeyValue=${cron_secret}}" \
      --query 'ConnectionArn' --output text)"
  else
    aws events update-connection --region "${AWS_REGION}" --name "${conn_name}" \
      --authorization-type API_KEY \
      --auth-parameters "ApiKeyAuthParameters={ApiKeyName=x-cron-secret,ApiKeyValue=${cron_secret}}" >/dev/null
  fi

  local dest_arn
  dest_arn="$(aws events describe-api-destination --region "${AWS_REGION}" --name "${dest_name}" --query 'ApiDestinationArn' --output text 2>/dev/null || true)"
  if [[ -z "${dest_arn}" || "${dest_arn}" == "None" ]]; then
    dest_arn="$(aws events create-api-destination --region "${AWS_REGION}" --name "${dest_name}" \
      --connection-arn "${conn_arn}" \
      --invocation-endpoint "${endpoint}" \
      --http-method POST \
      --query 'ApiDestinationArn' --output text)"
  else
    aws events update-api-destination --region "${AWS_REGION}" --name "${dest_name}" \
      --connection-arn "${conn_arn}" \
      --invocation-endpoint "${endpoint}" \
      --http-method POST >/dev/null
  fi

  aws events put-rule --region "${AWS_REGION}" --name "${rule_name}" \
    --schedule-expression "rate(${retention_days} days)" --state ENABLED >/dev/null

  printf '  Configured EventBridge rule "%s" (rate(%s days)) -> %s\n' "${rule_name}" "${retention_days}" "${endpoint}"
  printf '  Note: Attach an IAM role with events:InvokeApiDestination to rule "%s" if your account does not already have one, or rely on built-in lazy housekeeping (RUN_RETENTION_DAYS=%s).\n' "${rule_name}" "${retention_days}"
}


list_servers() {
  log_step "Discovering AWS Amplify servers in ${AWS_REGION}"
  local active
  active="$(read_saved_prefix)"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    print_cmd aws amplify list-apps --region "${AWS_REGION}" --query 'apps[*].[name,defaultDomain]' --output text
    printf '  Active server (.shimshimma.active): %s\n' "${active:-<none>}"
    return
  fi

  local apps_raw
  apps_raw="$(aws amplify list-apps --region "${AWS_REGION}" --query 'apps[*].[name,defaultDomain]' --output text 2>/dev/null || true)"
  if [[ -z "${apps_raw}" ]]; then
    printf '  No Amplify apps found in %s.\n' "${AWS_REGION}"
    printf '  Tip: create one with `aws amplifygen3 create --app <name>` or specify `--region <region>`.\n'
    return
  fi

  printf '%-2s %-20s %-38s %s\n' "" "APP" "URL" "MODE"
  while IFS=$'\t' read -r app_name domain; do
    [[ -z "${app_name}" || "${app_name}" == "None" ]] && continue
    local marker=" "
    if [[ "${app_name}" == "${active}" ]]; then
      marker="*"
    fi
    local url="https://${app_name}.amplify.app"
    if [[ -n "${domain}" && "${domain}" != "None" ]]; then
      url="https://${domain}"
    fi
    local mode="unknown"
    local vars
    vars="$(aws amplifygen3 var list --all --app "${app_name}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}" 2>/dev/null || true)"
    if [[ -n "${vars}" ]]; then
      if printf '%s\n' "${vars}" | grep -q '^MCP_OAUTH_ENABLED=false'; then
        mode="public (OAuth off, read-only UI)"
      elif printf '%s\n' "${vars}" | grep -q '^COGNITO_USER_POOL_ID='; then
        mode="private (Cognito OAuth)"
      else
        mode="configured"
      fi
    fi
    printf '%-2s %-20s %-38s %s\n' "${marker}" "${app_name}" "${url}" "${mode}"
  done <<< "${apps_raw}"
  printf '\nSwitch active server: ./setup.sh use <app>\n'
}

setup_public_core() {
  log_step "Setting up public demo server (${APP_NAME} / ${AMPLIFY_ENV} / ${AWS_REGION})"
  setup_s3
  set_amplify_var MCP_OAUTH_ENABLED "false"
  set_amplify_var RUN_RETENTION_DAYS "${RUN_RETENTION_DAYS:-3}"
  printf '  Configured public demo mode: MCP_OAUTH_ENABLED=false, RUN_RETENTION_DAYS=%s (Cognito skipped).\n' "${RUN_RETENTION_DAYS:-3}"
  printf '  Runtime autofills AMPLIFY_APP_NAME (%s), Postgres, and S3 automatically on deploy.\n' "${APP_NAME}"
}


setup_deploy() {
  log_step "Deploying ${APP_NAME} (${AMPLIFY_ENV} / ${AWS_REGION})"
  if [[ "${RUN_VERIFY}" -eq 1 ]]; then
    if [[ "${DRY_RUN}" -eq 1 ]]; then
      print_cmd npm run verify
    else
      (cd "${ROOT_DIR}" && npm run verify)
    fi
  fi
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    print_cmd aws amplifygen3 deploy --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}"
    return
  fi
  (cd "${ROOT_DIR}" && aws amplifygen3 deploy --app "${APP_NAME}" -e "${AMPLIFY_ENV}" --region "${AWS_REGION}")
  printf '  Deployed %s -> %s\n' "${APP_NAME}" "${APP_ORIGIN}"
}

setup_codebuild() {
  log_step "Setting up AWS CodeBuild zip verifier (${APP_NAME} / ${AMPLIFY_ENV} / ${AWS_REGION})"
  local project_name="${CODEBUILD_PROJECT_NAME:-${APP_NAME}-verify}"
  local role_name="${APP_NAME}-codebuild-service-role"
  local bucket="${S3_BUCKET_NAME:-${APP_NAME}-uploads-${AWS_ACCOUNT_ID}}"
  local cb_iam_user="${APP_NAME}-codebuild-bridge"

  local trust_policy='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"codebuild.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
  local service_policy="{"Version":"2012-10-17","Statement":[{"Sid":"ReadUploadedZipsOnly","Effect":"Allow","Action":["s3:GetObject","s3:GetObjectVersion"],"Resource":"arn:aws:s3:::${bucket}/uploads/*"},{"Sid":"WriteBuildLogs","Effect":"Allow","Action":["logs:CreateLogGroup","logs:CreateLogStream","logs:PutLogEvents"],"Resource":"arn:aws:logs:${AWS_REGION}:${AWS_ACCOUNT_ID}:log-group:/aws/codebuild/${project_name}:*"}]}"
  local caller_policy="{"Version":"2012-10-17","Statement":[{"Sid":"RunCodeBuildVerify","Effect":"Allow","Action":["codebuild:StartBuild","codebuild:BatchGetBuilds"],"Resource":"arn:aws:codebuild:${AWS_REGION}:${AWS_ACCOUNT_ID}:project/${project_name}"},{"Sid":"ReadVerifyLogs","Effect":"Allow","Action":["logs:GetLogEvents"],"Resource":"arn:aws:logs:${AWS_REGION}:${AWS_ACCOUNT_ID}:log-group:/aws/codebuild/${project_name}:*"}]}"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    print_cmd aws iam create-role --role-name "${role_name}" --assume-role-policy-document "${trust_policy}"
    print_cmd aws iam put-role-policy --role-name "${role_name}" --policy-name "${project_name}-policy" --policy-document "${service_policy}"
    print_cmd aws codebuild create-project --region "${AWS_REGION}" --name "${project_name}" --source "type=S3,location=${bucket}/uploads/" --artifacts "type=NO_ARTIFACTS" --environment "type=LINUX_CONTAINER,image=aws/codebuild/standard:7.0,computeType=BUILD_GENERAL1_SMALL" --service-role "arn:aws:iam::${AWS_ACCOUNT_ID}:role/${role_name}" --timeout-in-minutes 10
    set_amplify_var CODEBUILD_PROJECT_NAME "${project_name}"
    if [[ "${IAM_ROLE_MODE}" -eq 1 ]]; then
      set_amplify_var CODEBUILD_USE_IAM_ROLE "true"
    else
      print_cmd aws iam create-user --user-name "${cb_iam_user}"
      print_cmd aws iam put-user-policy --user-name "${cb_iam_user}" --policy-name "${project_name}-caller" --policy-document "${caller_policy}"
      set_amplify_secret CODEBUILD_BRIDGE_ACCESS_KEY_ID "<ACCESS_KEY_ID>"
      set_amplify_secret CODEBUILD_BRIDGE_SECRET_ACCESS_KEY "<SECRET_ACCESS_KEY>"
    fi
    return
  fi

  local role_arn
  role_arn="$(aws iam get-role --role-name "${role_name}" --query 'Role.Arn' --output text 2>/dev/null || true)"
  if [[ -z "${role_arn}" || "${role_arn}" == "None" ]]; then
    role_arn="$(aws iam create-role --role-name "${role_name}" --assume-role-policy-document "${trust_policy}" --query 'Role.Arn' --output text)"
    printf '  Created CodeBuild service role: %s\n' "${role_name}"
    sleep 5
  fi
  aws iam put-role-policy --role-name "${role_name}" --policy-name "${project_name}-policy" --policy-document "${service_policy}" >/dev/null

  local existing_proj
  existing_proj="$(aws codebuild batch-get-projects --region "${AWS_REGION}" --names "${project_name}" --query 'projects[0].name' --output text 2>/dev/null || true)"
  if [[ -z "${existing_proj}" || "${existing_proj}" == "None" ]]; then
    aws codebuild create-project --region "${AWS_REGION}" \
      --name "${project_name}" \
      --source "type=S3,location=${bucket}/uploads/" \
      --artifacts "type=NO_ARTIFACTS" \
      --environment "type=LINUX_CONTAINER,image=aws/codebuild/standard:7.0,computeType=BUILD_GENERAL1_SMALL" \
      --service-role "${role_arn}" \
      --timeout-in-minutes 10 >/dev/null
    printf '  Created CodeBuild project: %s (BUILD_GENERAL1_SMALL, Node 22)\n' "${project_name}"
  else
    printf '  Reusing existing CodeBuild project: %s\n' "${project_name}"
  fi

  set_amplify_var CODEBUILD_PROJECT_NAME "${project_name}"
  if [[ "${IAM_ROLE_MODE}" -eq 1 ]]; then
    set_amplify_var CODEBUILD_USE_IAM_ROLE "true"
    printf '  Enabled CODEBUILD_USE_IAM_ROLE=true (attach codebuild:StartBuild/BatchGetBuilds + logs:GetLogEvents to Amplify role if needed).\n'
  else
    if ! aws iam get-user --user-name "${cb_iam_user}" >/dev/null 2>&1; then
      aws iam create-user --user-name "${cb_iam_user}" >/dev/null
    fi
    aws iam put-user-policy --user-name "${cb_iam_user}" --policy-name "${project_name}-caller" --policy-document "${caller_policy}" >/dev/null
    local key_pair
    key_pair="$(aws iam create-access-key --user-name "${cb_iam_user}" --query '[AccessKey.AccessKeyId,AccessKey.SecretAccessKey]' --output text)"
    local access_key_id secret_access_key
    read -r access_key_id secret_access_key <<< "${key_pair}"
    set_amplify_secret CODEBUILD_BRIDGE_ACCESS_KEY_ID "${access_key_id}"
    set_amplify_secret CODEBUILD_BRIDGE_SECRET_ACCESS_KEY "${secret_access_key}"
  fi
}

setup_agentcore() {
  log_step "Setting up Bedrock AgentCore Code Interpreter (${APP_NAME} / ${AMPLIFY_ENV} / ${AWS_REGION})"
  # AgentCore interpreter names match [a-zA-Z][a-zA-Z0-9_]{0,47}
  local safe_app
  safe_app="$(printf '%s' "${APP_NAME}" | tr '-' '_' | sed 's/[^a-zA-Z0-9_]//g')"
  [[ -z "${safe_app}" ]] && safe_app="shimshimma"
  local interp_name="${AGENTCORE_INTERPRETER_NAME:-${safe_app}_python_public}"
  interp_name="${interp_name:0:48}"
  local role_name="${APP_NAME}-agentcore-code-role"
  local bridge_user="${APP_NAME}-agentcore-bridge"

  local trust_policy="{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"bedrock-agentcore.amazonaws.com\"},\"Action\":\"sts:AssumeRole\",\"Condition\":{\"StringEquals\":{\"aws:SourceAccount\":\"${AWS_ACCOUNT_ID}\"}}}]}"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    print_cmd aws iam create-role --role-name "${role_name}" --assume-role-policy-document "${trust_policy}"
    print_cmd aws bedrock-agentcore-control create-code-interpreter --region "${AWS_REGION}" --name "${interp_name}" --execution-role-arn "arn:aws:iam::${AWS_ACCOUNT_ID}:role/${role_name}" --network-configuration '{"networkMode":"PUBLIC"}'
    set_amplify_var AGENTCORE_CODE_INTERPRETER_ID "<INTERPRETER_ID>"
    set_amplify_var AGENTCORE_REGION "${AWS_REGION}"
    if [[ "${IAM_ROLE_MODE}" -eq 1 ]]; then
      set_amplify_var AGENTCORE_USE_IAM_ROLE "true"
    else
      print_cmd aws iam create-user --user-name "${bridge_user}"
      print_cmd aws iam put-user-policy --user-name "${bridge_user}" --policy-name "${interp_name}-invoke" --policy-document "<scoped bedrock-agentcore invoke policy>"
      set_amplify_secret AGENTCORE_BRIDGE_ACCESS_KEY_ID "<ACCESS_KEY_ID>"
      set_amplify_secret AGENTCORE_BRIDGE_SECRET_ACCESS_KEY "<SECRET_ACCESS_KEY>"
    fi
    return
  fi

  local role_arn
  role_arn="$(aws iam get-role --role-name "${role_name}" --query 'Role.Arn' --output text 2>/dev/null || true)"
  if [[ -z "${role_arn}" || "${role_arn}" == "None" ]]; then
    role_arn="$(aws iam create-role --role-name "${role_name}" --assume-role-policy-document "${trust_policy}" --query 'Role.Arn' --output text)"
    printf '  Created AgentCore execution role (zero AWS permissions): %s\n' "${role_name}"
    sleep 10
  else
    printf '  Reusing existing AgentCore execution role: %s\n' "${role_name}"
  fi

  local interp_id interp_arn
  interp_id="$(aws bedrock-agentcore-control list-code-interpreters --region "${AWS_REGION}" --query "codeInterpreterSummaries[?name=='${interp_name}'].codeInterpreterId | [0]" --output text 2>/dev/null || true)"
  if [[ -z "${interp_id}" || "${interp_id}" == "None" ]]; then
    local created_out
    created_out="$(aws bedrock-agentcore-control create-code-interpreter \
      --region "${AWS_REGION}" \
      --name "${interp_name}" \
      --description "ShimShimma isolated Python venv runtime with PUBLIC PyPI egress" \
      --execution-role-arn "${role_arn}" \
      --network-configuration '{"networkMode":"PUBLIC"}' \
      --query '[codeInterpreterId,codeInterpreterArn]' \
      --output text)"
    read -r interp_id interp_arn <<< "${created_out}"
    printf '  Created AgentCore Code Interpreter: %s (%s, networkMode=PUBLIC)\n' "${interp_name}" "${interp_id}"
  else
    interp_arn="$(aws bedrock-agentcore-control get-code-interpreter --region "${AWS_REGION}" --code-interpreter-id "${interp_id}" --query 'codeInterpreterArn' --output text)"
    printf '  Reusing existing AgentCore Code Interpreter: %s (%s)\n' "${interp_name}" "${interp_id}"
  fi

  set_amplify_var AGENTCORE_CODE_INTERPRETER_ID "${interp_id}"
  set_amplify_var AGENTCORE_REGION "${AWS_REGION}"
  if [[ "${IAM_ROLE_MODE}" -eq 1 ]]; then
    set_amplify_var AGENTCORE_USE_IAM_ROLE "true"
    printf '  Enabled AGENTCORE_USE_IAM_ROLE=true (attach Start/Invoke/StopCodeInterpreterSession on %s to Amplify role if needed).\n' "${interp_arn}"
  else
    local caller_policy="{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"InvokeAgentCoreCodeInterpreter\",\"Effect\":\"Allow\",\"Action\":[\"bedrock-agentcore:StartCodeInterpreterSession\",\"bedrock-agentcore:InvokeCodeInterpreter\",\"bedrock-agentcore:StopCodeInterpreterSession\"],\"Resource\":\"${interp_arn}\"}]}"
    if ! aws iam get-user --user-name "${bridge_user}" >/dev/null 2>&1; then
      aws iam create-user --user-name "${bridge_user}" >/dev/null
    fi
    aws iam put-user-policy --user-name "${bridge_user}" --policy-name "${interp_name}-invoke" --policy-document "${caller_policy}" >/dev/null
    local key_pair
    key_pair="$(aws iam create-access-key --user-name "${bridge_user}" --query '[AccessKey.AccessKeyId,AccessKey.SecretAccessKey]' --output text)"
    local access_key_id secret_access_key
    read -r access_key_id secret_access_key <<< "${key_pair}"
    set_amplify_var AGENTCORE_USE_IAM_ROLE "false"
    set_amplify_secret AGENTCORE_BRIDGE_ACCESS_KEY_ID "${access_key_id}"
    set_amplify_secret AGENTCORE_BRIDGE_SECRET_ACCESS_KEY "${secret_access_key}"
  fi
}

# --- Dispatch ---

ensure_aws_session

case "${COMMAND}" in
  servers)
    list_servers
    ;;
  core)
    setup_s3
    setup_cognito
    print_deploy_reminder
    ;;
  public-core)
    setup_public_core
    print_deploy_reminder
    ;;
  s3)
    setup_s3
    print_deploy_reminder
    ;;
  cognito)
    setup_cognito
    print_deploy_reminder
    ;;
  cognito-user)
    setup_cognito_user
    ;;
  deploy)
    setup_deploy
    ;;
  bedrock)
    setup_bedrock
    print_deploy_reminder
    ;;
  codebuild)
    setup_codebuild
    print_deploy_reminder
    ;;
  agentcore)
    setup_agentcore
    print_deploy_reminder
    ;;
  cloudflare)
    setup_cloudflare
    print_deploy_reminder
    ;;
  polly)
    setup_polly
    print_deploy_reminder
    ;;
  openrouter)
    setup_openrouter
    print_deploy_reminder
    ;;
  youtube)
    setup_youtube
    print_deploy_reminder
    ;;
  schedule-cleanup)
    setup_schedule_cleanup
    print_deploy_reminder
    ;;
  status)
    show_status
    ;;
esac
