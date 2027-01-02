// src/core/secrets-catalog.ts
// Browser-safe catalog of managed write-only secrets and status types.
// Contains ZERO Node.js or database imports so client components can import it safely.

export interface ManagedSecretDefinition {
  name: string;
  group: string;
  label: string;
  description: string;
}

export interface AppSecretStatus {
  name: string;
  configured: boolean;
  source: "database" | "env" | "missing";
  updated_at: string | null;
  updated_by: string | null;
}

export const MANAGED_SECRET_DEFINITIONS: readonly ManagedSecretDefinition[] = [
  {
    name: "YOUTUBE_CLIENT_ID",
    group: "YouTube Upload",
    label: "YouTube OAuth Client ID",
    description: "Google OAuth 2.0 Client ID for YouTube Data API v3 uploads.",
  },
  {
    name: "YOUTUBE_CLIENT_SECRET",
    group: "YouTube Upload",
    label: "YouTube OAuth Client Secret",
    description: "Google OAuth 2.0 Client Secret paired with YOUTUBE_CLIENT_ID.",
  },
  {
    name: "YOUTUBE_REFRESH_TOKEN",
    group: "YouTube Upload",
    label: "YouTube OAuth Refresh Token",
    description: "Offline refresh token with youtube.upload scope.",
  },
  {
    name: "OPENROUTER_API_KEY",
    group: "AI Providers",
    label: "OpenRouter API Key",
    description: "API key for OpenRouter and hybrid IoC external rollouts.",
  },
  {
    name: "CLOUDFLARE_API_TOKEN",
    group: "AI Providers",
    label: "Cloudflare API Token",
    description: "API token for Cloudflare Workers AI inference.",
  },
  {
    name: "CLOUDFLARE_ACCOUNT_ID",
    group: "AI Providers",
    label: "Cloudflare Account ID",
    description: "Account ID for Cloudflare Workers AI endpoints.",
  },
  {
    name: "POLLY_BRIDGE_ACCESS_KEY_ID",
    group: "AWS Bridges",
    label: "Polly Bridge Access Key ID",
    description: "Optional narrow IAM access key for Amazon Polly TTS.",
  },
  {
    name: "POLLY_BRIDGE_SECRET_ACCESS_KEY",
    group: "AWS Bridges",
    label: "Polly Bridge Secret Access Key",
    description: "Optional narrow IAM secret key for Amazon Polly TTS.",
  },
  {
    name: "BEDROCK_BRIDGE_ACCESS_KEY_ID",
    group: "AWS Bridges",
    label: "Bedrock Bridge Access Key ID",
    description: "Optional narrow IAM access key for Amazon Bedrock.",
  },
  {
    name: "BEDROCK_BRIDGE_SECRET_ACCESS_KEY",
    group: "AWS Bridges",
    label: "Bedrock Bridge Secret Access Key",
    description: "Optional narrow IAM secret key for Amazon Bedrock.",
  },
  {
    name: "CODEBUILD_BRIDGE_ACCESS_KEY_ID",
    group: "AWS Bridges",
    label: "CodeBuild Bridge Access Key ID",
    description: "Optional narrow IAM access key for AWS CodeBuild verification (if not using Amplify IAM role).",
  },
  {
    name: "CODEBUILD_BRIDGE_SECRET_ACCESS_KEY",
    group: "AWS Bridges",
    label: "CodeBuild Bridge Secret Access Key",
    description: "Optional narrow IAM secret key for AWS CodeBuild verification.",
  },
  {
    name: "AGENTCORE_BRIDGE_ACCESS_KEY_ID",
    group: "AWS Bridges",
    label: "AgentCore Bridge Access Key ID",
    description: "Optional narrow IAM access key for Bedrock AgentCore Code Interpreter (if not using Amplify IAM role).",
  },
  {
    name: "AGENTCORE_BRIDGE_SECRET_ACCESS_KEY",
    group: "AWS Bridges",
    label: "AgentCore Bridge Secret Access Key",
    description: "Optional narrow IAM secret key for Bedrock AgentCore Code Interpreter.",
  },
] as const;
