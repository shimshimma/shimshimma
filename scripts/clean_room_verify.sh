#!/usr/bin/env bash
set -euo pipefail

# Clean-room verification gate for self-contained ShimShimma v1.0.0 (AWS Amplify Gen 3).
# Supports optional overrides:
#   PORT=${PORT:-4000}
#   SKIP_BUILD=1   (skip Next.js build for fast hygiene/typecheck/lint checks)

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "== 1/6 Secret & PII hygiene scan =="
if find . -maxdepth 4 \( -name '.env' -o -name '.env.local' -o -name '.env.*.local' \) \
  -not -path './node_modules/*' -not -path './.next/*' -not -path './.next-dev/*' \
  -not -path './.amplify/*' -not -path './.git/*' | grep -q .; then
  echo "FAIL: Found local .env file(s) in workspace!" >&2
  exit 1
fi

SECRET_REGEX='(GOCSPX-[A-Za-z0-9_-]{10,}|1//0[A-Za-z0-9_-]{20,}|csk_[A-Za-z0-9_-]{16,}|sk-or-v1-[A-Za-z0-9_-]{16,}|cfut_[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY)'
if grep -rnE --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.next --exclude-dir=.next-dev --exclude-dir=.amplify \
  --exclude='clean_room_verify.sh' "$SECRET_REGEX" .; then
  echo "FAIL: Potential secret/token detected in repository files!" >&2
  exit 1
fi
echo "PASS: No leaked secrets or .env files detected."

echo "== 2/6 Migration naming & RLS check =="
MIG_DIR="$ROOT/migrations"
if [[ ! -d "$MIG_DIR" ]]; then
  echo "FAIL: Missing $MIG_DIR" >&2
  exit 1
fi
shopt -s nullglob
MIG_FILES=("$MIG_DIR"/*.sql)
shopt -u nullglob
if [[ ${#MIG_FILES[@]} -eq 0 ]]; then
  echo "FAIL: No SQL migrations found in $MIG_DIR" >&2
  exit 1
fi
for f in "${MIG_FILES[@]}"; do
  base="$(basename "$f")"
  if [[ ! "$base" =~ ^[0-9]{14}_[a-z0-9_]+\.sql$ ]]; then
    echo "FAIL: Migration '$base' must match <14-digit UTC timestamp>_<description>.sql" >&2
    exit 1
  fi
  if grep -Eiq 'CREATE[[:space:]]+TABLE([[:space:]]+IF[[:space:]]+NOT[[:space:]]+EXISTS)?[[:space:]]+public\.' "$f" \
    && ! grep -qi "ENABLE ROW LEVEL SECURITY" "$f"; then
    echo "FAIL: Migration '$base' creates a public table without enabling row-level security" >&2
    exit 1
  fi
done
echo "PASS: ${#MIG_FILES[@]} migration file(s) follow Amplify Gen 3 naming & RLS checks."

echo "== 3/6 Shim v2.0 structure, registry parity, catalog, migration parity & skill check =="
node scripts/verify_shims.mjs

echo "== 4/6 Ahead-of-time precompilation & hard contract verification =="
npm run precompile

echo "== 5/6 Unit tests =="
npm test

echo "== 6/6 Strict typecheck, type-aware lint & build (PORT=${PORT:-4000}) =="
npm run typecheck
npm run lint
if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  npm run build
fi
echo "PASS: Clean-room verification complete!"
