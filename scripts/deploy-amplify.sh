#!/usr/bin/env bash
set -euo pipefail
: "${AMPLIFY_APP_NAME:?Set AMPLIFY_APP_NAME to the target app name}"
REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"
ENVIRONMENT="${AMPLIFY_ENV:-production}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

python3 "$ROOT/scripts/package-codebuild.py" "$STAGE/source.zip" >/dev/null
mkdir "$STAGE/app"
unzip -q "$STAGE/source.zip" -d "$STAGE/app"
cp "$ROOT/.amplifyignore" "$STAGE/app/.amplifyignore"
cp "$ROOT/scripts/deploy-amplify.sh" "$STAGE/app/scripts/deploy-amplify.sh"
export AMPLIFY_APP_NAME ENVIRONMENT
python3 - "$STAGE/app/amplify.jsonc" <<'PY'
import json
import os
import sys
from pathlib import Path
path = Path(sys.argv[1])
config = json.loads(path.read_text())
config["name"] = os.environ["AMPLIFY_APP_NAME"]
config.setdefault("env", {}).setdefault(os.environ["ENVIRONMENT"], {})
path.write_text(json.dumps(config, indent=2) + "\n")
PY
cd "$STAGE/app"
AWS_PAGER="" aws amplifygen3 deploy --app "$AMPLIFY_APP_NAME" --env "$ENVIRONMENT" --region "$REGION" --no-cli-pager "$@"
