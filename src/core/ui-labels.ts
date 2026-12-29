// lib/ui-labels.ts
// Plain-English display names, operational tool descriptions, canonical companion list,
// and formatting helpers so screens read clearly without exposing raw internal enums.

export interface CompanionOption {
  id: string;
  label: string;
}

export interface ConnectionOriginPreset {
  id: string;
  label: string;
  url: string;
}

export const INITIAL_CONNECTION_PRESETS: readonly ConnectionOriginPreset[] = [
  { id: "amazon", label: "Amazon", url: "https://console.aws.amazon.com" },
  { id: "muse", label: "Muse", url: "https://muse.amazon.com" },
  { id: "gemini", label: "Gemini", url: "https://gemini.google.com" },
  { id: "quick", label: "AWS Quick", url: "https://quicksight.aws.amazon.com" },
  { id: "claude", label: "Claude", url: "https://claude.ai" },
  { id: "chatgpt", label: "ChatGPT", url: "https://chatgpt.com" },
] as const;

export const INITIAL_CONNECTION_ORIGINS: readonly string[] = [
  "https://amazon.com",
  "https://console.aws.amazon.com",
  "https://muse.amazon.com",
  "https://muse.ai",
  "https://gemini.google.com",
  "https://aistudio.google.com",
  "https://quicksight.aws.amazon.com",
  "https://quick.aws.amazon.com",
  "https://claude.ai",
  "https://claude.com",
  "https://chatgpt.com",
  "https://chat.openai.com",
  "https://copilot.microsoft.com",
  "http://localhost",
  "http://127.0.0.1",
] as const;

export const CANONICAL_COMPANIONS: readonly CompanionOption[] = [
  { id: "amazon", label: "Amazon" },
  { id: "muse", label: "Muse" },
  { id: "gemini", label: "Gemini" },
  { id: "gemini-paid", label: "Gemini (Paid)" },
  { id: "quick", label: "AWS Quick" },
  { id: "claude", label: "Claude" },
  { id: "chatgpt", label: "ChatGPT" },
  { id: "copilot", label: "Copilot" },
  { id: "codex", label: "Codex" },
  { id: "antigravity", label: "Antigravity" },
] as const;

export type ShimCategoryId =
  | "web_research"
  | "documents_media"
  | "ai_routing"
  | "custom";

export interface ShimCategoryMeta {
  id: ShimCategoryId;
  label: string;
  description: string;
}

export const SHIM_CATEGORIES: readonly ShimCategoryMeta[] = [
  {
    id: "ai_routing",
    label: "AI & Routing",
    description: "Compare cloud models or delegate tasks across connected assistants.",
  },
  {
    id: "custom",
    label: "Custom Tools",
    description: "Custom shims published directly here.",
  },
  {
    id: "documents_media",
    label: "Documents & Media",
    description: "Create 3D claymation models, synthesize audio, and manage YouTube uploads.",
  },
  {
    id: "web_research",
    label: "Web & Research",
    description: "Record live websites and search the shared knowledge base.",
  },
] as const;

const SHIM_CATEGORY_MAP: Record<string, ShimCategoryId> = {
  playwright: "web_research",
  "amplify-knowledge-base": "web_research",
  claymation: "documents_media",
  polly: "documents_media",
  "youtube-upload": "documents_media",
  bedrock: "ai_routing",
  openrouter: "ai_routing",
  delegate: "ai_routing",
  // Legacy slug fallbacks
  "playwright-recorder": "web_research",
  "amplify-kb": "web_research",
  notes: "web_research",
  "polly-tts": "documents_media",
  youtube: "documents_media",
  "bedrock-model-tester": "ai_routing",
};

export function classifyShimCategory(shimNameOrId: string): ShimCategoryId {
  const baseName = shimNameOrId.split("@")[0]?.trim().toLowerCase() ?? "";
  return SHIM_CATEGORY_MAP[baseName] ?? "custom";
}

export function friendlyShimCategoryLabel(shimNameOrId: string): string {
  const id = classifyShimCategory(shimNameOrId);
  return SHIM_CATEGORIES.find((c) => c.id === id)?.label ?? "Custom Tools";
}

export const FRIENDLY_SHIM_NAMES: Record<string, string> = {
  "amplify-knowledge-base": "Amplify Knowledge Base",
  bedrock: "Bedrock",
  claymation: "Claymation",
  delegate: "Delegate",
  openrouter: "OpenRouter",
  playwright: "Playwright",
  polly: "Polly",
  "youtube-upload": "YouTube Upload",
  // Legacy slug fallbacks for historical job/artifact rows
  "bedrock-model-tester": "Bedrock",
  "amplify-kb": "Amplify Knowledge Base",
  notes: "Amplify Knowledge Base",
  "playwright-recorder": "Playwright",
  "polly-tts": "Polly",
  youtube: "YouTube Upload",
};

export const FRIENDLY_SHIM_DESCRIPTIONS: Record<string, string> = {
  "amplify-knowledge-base": "Shared searchable knowledge base that all your connected chats can read and update.",
  bedrock: "Ask Amazon Bedrock models a question or compare their answers side by side.",
  claymation: "Turn a picture and animation note into an interactive 3D stop-motion claymation model using OpenRouter and fournarin/claymation.",
  delegate: "Pass a prompt, skill, or AWS Quick flow straight to another connected chat.",
  openrouter: "Try and compare replies from hundreds of AI models with one key.",
  playwright: "Open a webpage, run interactive steps, and record a smooth video.",
  polly: "Turn written text into natural spoken MP3 audio with Amazon Polly.",
  "youtube-upload": "Check your YouTube channel, list videos, upload new ones, or edit metadata.",
  // Legacy slug fallbacks for historical job/artifact rows
  "bedrock-model-tester": "Ask Amazon Bedrock models a question or compare their answers side by side.",
  "amplify-kb": "Shared searchable knowledge base that all your connected chats can read and update.",
  notes: "Shared searchable knowledge base that all your connected chats can read and update.",
  "playwright-recorder": "Open a webpage, run interactive steps, and record a smooth video.",
  "polly-tts": "Turn written text into natural spoken MP3 audio with Amazon Polly.",
  youtube: "Check your YouTube channel, list videos, upload new ones, or edit metadata.",
};

const FRIENDLY_TASK_NAMES: Record<string, string> = {
  delegate_task: "Hand off a task",
  delegate_fanout: "Ask multiple chats",
  synthesize: "Generate voice audio",
  upload_video: "Upload video",
  update_video: "Update video details",
  list_videos: "List videos",
  channel_info: "Check channel",
  list_models: "Browse AI models",
  ask_model: "Ask an AI model",
  compare_models: "Compare AI models",
  key_status: "Check connection",
  write_kb: "Save entry",
  query_kb: "Search knowledge base",
  get_kb: "Open entry",
  list_kb: "Browse knowledge base",
  delete_kb: "Remove entry",
  record_script: "Record website actions",
  record_url: "Record a webpage",
  browser_info: "Check browser",
  generate_model: "Generate claymation model",
  build_model: "Build model from JSON",
  skill_guide: "Claymation skill guide",
};

const FRIENDLY_CLIENT_NAMES: Record<string, string> = {
  gemini: "Gemini",
  "gemini-paid": "Gemini (Paid)",
  muse: "Muse",
  "muse-paid": "Muse (Paid)",
  amazon: "Amazon",
  "amazon-paid": "Amazon (Paid)",
  quick: "AWS Quick",
  "quick-paid": "AWS Quick (Paid)",
  codex: "Codex",
  "codex-paid": "Codex (Paid)",
  antigravity: "Antigravity",
  "antigravity-paid": "Antigravity (Paid)",
  copilot: "Copilot",
  "copilot-paid": "Copilot (Paid)",
  claude: "Claude",
  "claude-paid": "Claude (Paid)",
  chatgpt: "ChatGPT",
  "chatgpt-paid": "ChatGPT (Paid)",
  amplify_ui: "Studio",
  assistant: "Assistant",
};

const FRIENDLY_STATE_LABELS: Record<string, string> = {
  succeeded: "Done",
  completed: "Done",
  completed_ok: "Done",
  delegated: "Waiting on chat",
  failed: "Needs attention",
  error: "Needs attention",
  held: "Needs approval",
  running: "Running",
  leased: "Running",
  queued: "Queued",
  expired: "Timed out",
  cancelled: "Cancelled",
};

function titleCaseWords(raw: string): string {
  return raw
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function friendlyShimName(shimNameOrId: string): string {
  const baseName = shimNameOrId.split("@")[0]?.trim().toLowerCase() ?? "";
  return FRIENDLY_SHIM_NAMES[baseName] ?? titleCaseWords(baseName || shimNameOrId);
}

export function friendlyShimDescription(shimNameOrId: string, fallback?: string | null): string {
  const baseName = shimNameOrId.split("@")[0]?.trim().toLowerCase() ?? "";
  return FRIENDLY_SHIM_DESCRIPTIONS[baseName] ?? fallback?.trim() ?? "Custom shim.";
}

export function friendlyTaskName(taskName: string): string {
  const key = taskName.trim().toLowerCase();
  return FRIENDLY_TASK_NAMES[key] ?? titleCaseWords(taskName);
}

export function friendlyClientName(clientId: string): string {
  const key = clientId.trim().toLowerCase();
  const direct = FRIENDLY_CLIENT_NAMES[key];
  if (direct) return direct;
  if (/[-_]paid$/.test(key) || /^paid[-_]/.test(key)) {
    const base = key.replace(/[-_]paid$/, "").replace(/^paid[-_]/, "");
    if (base) {
      const baseLabel = FRIENDLY_CLIENT_NAMES[base] ?? titleCaseWords(base);
      return `${baseLabel} (Paid)`;
    }
  }
  return titleCaseWords(clientId);
}

export function friendlyStateLabel(state: string): string {
  const key = state.trim().toLowerCase();
  return FRIENDLY_STATE_LABELS[key] ?? titleCaseWords(state);
}

export function friendlyReadinessLabel(status: string): string {
  switch (status.trim().toLowerCase()) {
    case "ready":
      return "Ready";
    case "needs_secrets":
      return "Needs key";
    case "quarantined":
      return "Quarantined";
    case "failed":
      return "Not ready";
    case "unsupported_runtime":
      return "Incompatible";
    default:
      return "Unchecked";
  }
}

export function formatQuarantineCountdown(isoUntil: string | null | undefined): string {
  if (!isoUntil) return "soon";
  const ms = Date.parse(isoUntil) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes < 2) return "in <1m";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `in ${minutes}m`;
  if (minutes === 0) return `in ${hours}h`;
  return `in ${hours}h ${minutes}m`;
}

export const ZERO_CREDENTIAL_SHIMS = new Set([
  "amplify-knowledge-base",
  "delegate",
  "playwright",
]);

export function isZeroCredentialShim(shimNameOrId: string): boolean {
  const base = shimNameOrId.split("@")[0]?.trim().toLowerCase() ?? "";
  return ZERO_CREDENTIAL_SHIMS.has(base);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function formatDuration(durationMs: number | null | undefined): string | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const sec = durationMs / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

export function formatFriendlyTime(iso: string | null): string {
  if (!iso) return "not yet";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "not yet";
  const diffSec = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
  if (diffSec < 45) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  if (diffHr < 48) return "Yesterday";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function extractExampleInputsObject(
  manifestJson: Record<string, unknown> | undefined,
  taskName: string,
): Record<string, unknown> {
  const tasks = Array.isArray(manifestJson?.tasks)
    ? (manifestJson.tasks as Array<Record<string, unknown>>)
    : [];
  const taskDef = tasks.find((t) => t.name === taskName);
  const examples = Array.isArray(taskDef?.example_inputs)
    ? (taskDef.example_inputs as Array<{ name?: string; value?: unknown }>)
    : [];
  const obj: Record<string, unknown> = {};
  for (const ex of examples) {
    if (ex && typeof ex.name === "string" && "value" in ex) {
      obj[ex.name] = ex.value;
    }
  }
  return obj;
}

export function buildMcpSubmitTaskPayload(input: {
  shimName: string;
  taskName: string;
  inputs?: Record<string, unknown>;
}): string {
  return JSON.stringify(
    {
      tool: "submit_task",
      arguments: {
        shim: input.shimName,
        task: input.taskName,
        inputs: input.inputs ?? {},
      },
    },
    null,
    2,
  );
}

export function buildChatPromptExample(input: {
  shimName: string;
  taskName: string;
  inputs?: Record<string, unknown>;
}): string {
  const entries = Object.entries(input.inputs ?? {})
    .slice(0, 3)
    .map(([key, val]) => {
      const rendered =
        typeof val === "string"
          ? JSON.stringify(val.length > 60 ? `${val.slice(0, 57)}...` : val)
          : JSON.stringify(val);
      return `${key}=${rendered}`;
    });
  if (entries.length === 0) {
    return `Use ShimShimma to run ${input.shimName}.${input.taskName}.`;
  }
  return `Use ShimShimma to run ${input.shimName}.${input.taskName} with ${entries.join(", ")}.`;
}

export function formatBadgeFromMime(mimeType: string, category: string): string {
  const mime = mimeType.toLowerCase();
  if (mime.includes("pdf")) return "PDF";
  if (mime.includes("svg")) return "SVG";
  if (mime.includes("png")) return "PNG";
  if (mime.includes("jpeg") || mime.includes("jpg")) return "JPG";
  if (mime.includes("webp")) return "WEBP";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "MP3";
  if (mime.includes("wav")) return "WAV";
  if (mime.includes("ogg")) return "OGG";
  if (mime.includes("mp4")) return "MP4";
  if (mime.includes("webm")) return "WEBM";
  if (mime.includes("markdown")) return "MD";
  if (mime.includes("json")) return "JSON";
  if (mime.includes("text/plain")) return "TXT";
  if (mime.includes("html")) return "HTML";
  if (mime.includes("zip")) return "ZIP";
  switch (category) {
    case "document":
      return "DOC";
    case "audio":
      return "AUDIO";
    case "video":
      return "VIDEO";
    case "image":
      return "IMG";
    case "note":
      return "NOTE";
    default:
      return "FILE";
  }
}

export function formatMemoryBytes(rawBytes: number): string {
  const bytes = Number.isFinite(rawBytes) && rawBytes >= 0 ? rawBytes : 0;
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes >= gib) {
    return `${(bytes / gib).toFixed(1)} GB`;
  }
  return `${Math.max(1, Math.round(bytes / mib))} MB`;
}

export function formatUptime(rawSeconds: number): string {
  const totalSec = Number.isFinite(rawSeconds) && rawSeconds > 0 ? Math.floor(rawSeconds) : 0;
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m`;
  return `${totalSec}s`;
}
