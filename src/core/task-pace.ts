// lib/task-pace.ts
// Client-safe 3-pace task classification shared across the MCP server and
// Studio UI (WorkshopPanel). Zero Node/DB imports.

export type TaskPace = "fast" | "medium" | "later";
export type TaskExecutionMode = "auto" | TaskPace;

export interface TaskPaceInfo {
  pace: TaskPace;
  label: string;
  estimated_duration: string;
  default_wait_sec: number;
  poll_after_sec: number;
}

const MEDIUM_TASKS = new Set([
  "playwright:record_script",
  "playwright:record_url",
  "openrouter:compare_models",
  "cloudflare-ai:compare_models",
  "claymation:generate_model",
  "bedrock:compare_models",
  "youtube-upload:upload_video",
  // Legacy slug fallback
  "cloudflare-workers:compare_models",
  "youtube:upload_video",
]);

function normalizeBaseShim(shimNameOrId: string): string {
  return shimNameOrId.split("@")[0]?.trim().toLowerCase() ?? "";
}

export function classifyTaskPace(args: {
  shimName: string;
  taskName: string;
  approvalRule?: string | null;
  runtime?: string | null;
  explicitMode?: TaskExecutionMode | null;
}): TaskPaceInfo {
  const baseShim = normalizeBaseShim(args.shimName);
  const task = args.taskName.trim().toLowerCase();
  const explicit =
    args.explicitMode === "fast" ||
    args.explicitMode === "medium" ||
    args.explicitMode === "later"
      ? args.explicitMode
      : null;

  if (
    explicit === "later" ||
    args.approvalRule === "operator_required" ||
    args.runtime === "client_shim" ||
    baseShim === "delegate"
  ) {
    return {
      pace: "later",
      label: "Come back later",
      estimated_duration: "Async (check back later)",
      default_wait_sec: 1,
      poll_after_sec: 60,
    };
  }

  if (explicit === "medium" || (explicit !== "fast" && MEDIUM_TASKS.has(`${baseShim}:${task}`))) {
    return {
      pace: "medium",
      label: "Medium (1–2 min)",
      estimated_duration: "1–2 minutes",
      default_wait_sec: 25,
      poll_after_sec: 15,
    };
  }

  return {
    pace: "fast",
    label: "Fast",
    estimated_duration: "Instant (<15s)",
    default_wait_sec: 55,
    poll_after_sec: 5,
  };
}

export function friendlyPaceLabel(pace: TaskPace): string {
  switch (pace) {
    case "medium":
      return "1–2 min";
    case "later":
      return "Come back later";
    default:
      return "Fast";
  }
}
