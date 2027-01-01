// src/shims/registry.ts
// Authoritative registry of all built-in (aws_bridge) shims executed inside Amplify Gen 3.
import { amplifyKnowledgeBaseShim } from "@/runtime/builtins/amplify-knowledge-base";
import { bedrockShim } from "@/runtime/builtins/bedrock";
import { cloudflareAiShim } from "@/runtime/builtins/cloudflare-ai";
import { codeBuildVerifyShim } from "@/runtime/builtins/codebuild-verify";
import { openRouterShim } from "@/runtime/builtins/openrouter";
import { playwrightShim } from "@/runtime/builtins/playwright";
import { pollyShim } from "@/runtime/builtins/polly";
import { youtubeUploadShim } from "@/runtime/builtins/youtube-upload";
import type { BuiltInShimDefinition } from "@/runtime/types";

const BUILTIN_SHIMS: readonly BuiltInShimDefinition[] = [
  amplifyKnowledgeBaseShim,
  bedrockShim,
  cloudflareAiShim,
  codeBuildVerifyShim,
  openRouterShim,
  playwrightShim,
  pollyShim,
  youtubeUploadShim,
];

const BUILTIN_SHIM_MAP: ReadonlyMap<string, BuiltInShimDefinition> = new Map(
  BUILTIN_SHIMS.map((shim) => [shim.name, shim]),
);

export function getBuiltInShim(name: string): BuiltInShimDefinition | undefined {
  return BUILTIN_SHIM_MAP.get(name);
}

export function listBuiltInShimNames(): string[] {
  return BUILTIN_SHIMS.map((s) => s.name);
}
