#!/usr/bin/env bash
set -euo pipefail

# Provision a dedicated S3-backed CodeBuild project using the current AWS identity.
REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
PROJECT="${CODEBUILD_PROJECT_NAME:-shim-verify}"
BUCKET="${CODEBUILD_SOURCE_BUCKET:-shim-codebuild-uploads-${ACCOUNT}-${REGION}}"
ROLE="${PROJECT}-service-role"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if ! aws s3api head-bucket --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" 2>/dev/null; then
  if [[ "$REGION" == us-east-1 ]]; then
    aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" >/dev/null
  else
    aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" --create-bucket-configuration "LocationConstraint=$REGION" >/dev/null
  fi
fi
aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-encryption --bucket "$BUCKET" --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
cat > "$TMP/trust.json" <<POLICY
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"codebuild.amazonaws.com"},"Action":"sts:AssumeRole","Condition":{"StringEquals":{"aws:SourceAccount":"$ACCOUNT"},"ArnEquals":{"aws:SourceArn":"arn:aws:codebuild:$REGION:$ACCOUNT:project/$PROJECT"}}}]}
POLICY
if ! aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  aws iam create-role --role-name "$ROLE" --assume-role-policy-document "file://$TMP/trust.json" >/dev/null
else
  echo "Reusing existing role $ROLE"
fi
cat > "$TMP/permissions.json" <<POLICY
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:GetObject","s3:GetObjectVersion"],"Resource":"arn:aws:s3:::$BUCKET/uploads/*"},{"Effect":"Allow","Action":["s3:GetBucketLocation","s3:ListBucket"],"Resource":"arn:aws:s3:::$BUCKET"},{"Effect":"Allow","Action":["logs:CreateLogGroup","logs:CreateLogStream","logs:PutLogEvents"],"Resource":"arn:aws:logs:$REGION:$ACCOUNT:log-group:/aws/codebuild/$PROJECT:*"}]}
POLICY
aws iam put-role-policy --role-name "$ROLE" --policy-name "$PROJECT-access" --policy-document "file://$TMP/permissions.json"
ROLE_ARN="$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text)"
if [[ "$(aws codebuild batch-get-projects --region "$REGION" --names "$PROJECT" --query 'length(projects)' --output text)" == 0 ]]; then
  sleep 10
  aws codebuild create-project --region "$REGION" --name "$PROJECT" \
    --source "type=S3,location=$BUCKET/uploads/chatsim.zip,buildspec=buildspec.yml" \
    --artifacts type=NO_ARTIFACTS \
    --environment type=LINUX_CONTAINER,image=aws/codebuild/standard:7.0,computeType=BUILD_GENERAL1_MEDIUM \
    --service-role "$ROLE_ARN" --timeout-in-minutes 30 >/dev/null
  echo "Created project $PROJECT"
else
  echo "Reusing existing project $PROJECT"
fi
echo "Source: s3://$BUCKET/uploads/chatsim.zip"
