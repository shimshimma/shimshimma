// lib/envelope-normalizer.ts
// Forgiving pre-validation normalizer for incoming protocol_version "1.0"
// envelopes so minor formatting differences from chat clients (plain-object
// inputs, client ID aliases, missing default fields, non-UUID keys) self-heal
// automatically before strict Zod validation runs.
import crypto from "node:crypto";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQ_ID_RE = /^req_[0-9A-Za-z]+$/;

export const CLIENT_ID_ALIASES: Record<string, string> = {
  "aws-quick": "quick",
  aws_quick: "quick",
  "aws quick": "quick",
  "amazon-quick": "quick",
  "paid quick": "quick-paid",
  "paid-quick": "quick-paid",
  "quick paid": "quick-paid",
  quick_paid: "quick-paid",
  "aws-quick-paid": "quick-paid",
  "aws quick paid": "quick-paid",
  "google-gemini": "gemini",
  "gemini-web": "gemini",
  "gemini-chat": "gemini",
  "paid gemini": "gemini-paid",
  "paid-gemini": "gemini-paid",
  paid_gemini: "gemini-paid",
  "gemini paid": "gemini-paid",
  gemini_paid: "gemini-paid",
  "gemini-pro": "gemini-paid",
  "gemini-advanced": "gemini-paid",
  "gemini-plus": "gemini-paid",
  "google-gemini-paid": "gemini-paid",
  "muse-ai": "muse",
  "paid muse": "muse-paid",
  "paid-muse": "muse-paid",
  "muse paid": "muse-paid",
  muse_paid: "muse-paid",
  "openai-codex": "codex",
  "paid codex": "codex-paid",
  "paid-codex": "codex-paid",
  "codex paid": "codex-paid",
  codex_paid: "codex-paid",
  "paid antigravity": "antigravity-paid",
  "paid-antigravity": "antigravity-paid",
  "antigravity paid": "antigravity-paid",
  antigravity_paid: "antigravity-paid",
  "microsoft-copilot": "copilot",
  "ms-copilot": "copilot",
  "m365-copilot": "copilot",
  "copilot-365": "copilot",
  "paid copilot": "copilot-paid",
  "paid-copilot": "copilot-paid",
  "copilot paid": "copilot-paid",
  copilot_paid: "copilot-paid",
  "copilot-pro": "copilot-paid",
  "claude-web": "claude",
  "claude-ai": "claude",
  "anthropic-claude": "claude",
  "paid claude": "claude-paid",
  "paid-claude": "claude-paid",
  "claude paid": "claude-paid",
  claude_paid: "claude-paid",
  "claude-pro": "claude-paid",
  "claude-max": "claude-paid",
};

export const SHIM_NAME_ALIASES: Record<string, string> = {
  "amplify-kb": "amplify-knowledge-base",
  notes: "amplify-knowledge-base",
  "bedrock-model-tester": "bedrock",
  "playwright-recorder": "playwright",
  "polly-tts": "polly",
  youtube: "youtube-upload",
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

export function normalizeClientIdAlias(raw: string): string {
  const trimmed = raw.trim();
  const key = trimmed.toLowerCase();
  return CLIENT_ID_ALIASES[key] ?? trimmed;
}

export function normalizeShimNameAlias(raw: string): string {
  const trimmed = raw.trim();
  const atIdx = trimmed.indexOf("@");
  if (atIdx > 0) {
    const base = trimmed.slice(0, atIdx).toLowerCase();
    const version = trimmed.slice(atIdx + 1);
    const mapped = SHIM_NAME_ALIASES[base];
    return mapped ? `${mapped}@${version}` : trimmed;
  }
  const key = trimmed.toLowerCase();
  return SHIM_NAME_ALIASES[key] ?? trimmed;
}

function deterministicUuid(seed: string): string {
  const hex = crypto.createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function buildEnvelopeRepairExample(operation = "submit_job"): Record<string, unknown> {
  if (operation === "complete_delegation") {
    return {
      protocol_version: "1.0",
      message_type: "request",
      request_id: "req_01reply",
      idempotency_key: "11111111-1111-4111-8111-111111111111",
      operation: "complete_delegation",
      namespace: "demo",
      payload: {
        job_id: "job_<job_id>",
        delegation_token: "<delegation_token>",
        outcome: "succeeded",
        summary: "Completed task",
        outputs: [{ name: "reply", mode: "inline", mime_type: "text/plain", value: "Result here" }],
      },
    };
  }
  return {
    protocol_version: "1.0",
    message_type: "request",
    request_id: "req_01example",
    idempotency_key: "11111111-1111-4111-8111-111111111111",
    operation: "submit_job",
    namespace: "demo",
    payload: {
      shim: "delegate",
      version: "1.0.0",
      task: "delegate_task",
      inputs: [
        { name: "target_client_id", mode: "inline", value: "muse" },
        { name: "capability", mode: "inline", value: "skill" },
        { name: "action_type", mode: "inline", value: "skill" },
        { name: "target_action", mode: "inline", value: "research-brief" },
        { name: "action_inputs", mode: "inline", value: { topic: "Example" } },
        { name: "execution_mode", mode: "inline", value: "passthrough" },
        { name: "prompt", mode: "inline", value: "Run your native skill 'research-brief' with topic: 'Example'." },
      ],
    },
  };
}

export function normalizeIncomingEnvelope(raw: unknown): {
  normalized: unknown;
  repairsApplied: string[];
} {
  if (!isPlainObject(raw)) {
    return { normalized: raw, repairsApplied: [] };
  }

  const repairs: string[] = [];
  const out: Record<string, unknown> = { ...raw };

  if (out.protocol_version === undefined) {
    out.protocol_version = "1.0";
    repairs.push("defaulted protocol_version to '1.0'");
  }
  if (out.message_type === undefined) {
    out.message_type = "request";
    repairs.push("defaulted message_type to 'request'");
  }
  if (out.namespace === undefined || (typeof out.namespace === "string" && !out.namespace.trim())) {
    out.namespace = "demo";
    repairs.push("defaulted namespace to 'demo'");
  }

  if (typeof out.request_id !== "string" || !out.request_id.trim()) {
    const suffix = crypto
      .createHash("sha256")
      .update(JSON.stringify(out.payload ?? {}))
      .digest("hex")
      .slice(0, 12);
    out.request_id = `req_${suffix}`;
    repairs.push("generated missing request_id");
  } else if (!REQ_ID_RE.test(out.request_id.trim())) {
    const cleaned = out.request_id
      .trim()
      .replace(/^req[_-]*/i, "")
      .replace(/[^0-9A-Za-z]/g, "");
    out.request_id = `req_${cleaned || crypto.randomBytes(6).toString("hex")}`;
    repairs.push("normalized request_id prefix/format");
  }

  if (typeof out.idempotency_key !== "string" || !UUID_RE.test(out.idempotency_key.trim())) {
    out.idempotency_key = deterministicUuid(
      `${String(out.request_id)}:${String(out.operation ?? "")}:${JSON.stringify(out.payload ?? {})}`,
    );
    repairs.push("derived deterministic UUID idempotency_key");
  }

  if (isPlainObject(out.payload)) {
    const payload: Record<string, unknown> = { ...out.payload };
    let payloadChanged = false;

    if (typeof payload.shim === "string") {
      const aliased = normalizeShimNameAlias(payload.shim);
      if (aliased !== payload.shim) {
        repairs.push(`mapped shim alias '${payload.shim}' to '${aliased}'`);
        payload.shim = aliased;
        payloadChanged = true;
      }
    }
    if (typeof payload.shim_version_id === "string") {
      const aliased = normalizeShimNameAlias(payload.shim_version_id);
      if (aliased !== payload.shim_version_id) {
        repairs.push(`mapped shim_version_id alias '${payload.shim_version_id}' to '${aliased}'`);
        payload.shim_version_id = aliased;
        payloadChanged = true;
      }
    }

    if (out.operation === "submit_job") {
      const shimName =
        typeof payload.shim === "string"
          ? payload.shim.trim().toLowerCase()
          : "";

      if (isPlainObject(payload.inputs)) {
        payload.inputs = Object.entries(payload.inputs).map(([name, value]) => ({
          name,
          mode: "inline",
          value,
        }));
        repairs.push("converted plain-object payload.inputs to array format");
        payloadChanged = true;
      }

      if (Array.isArray(payload.inputs)) {
        payload.inputs = payload.inputs.map((entry) => {
          if (!isPlainObject(entry)) return entry;
          const item: Record<string, unknown> = { ...entry };
          if (item.mode === undefined) {
            item.mode = "inline";
            repairs.push(`defaulted inputs[${String(item.name ?? "")}].mode to 'inline'`);
          }
          if (shimName === "delegate") {
            if (item.name === "target_client") {
              item.name = "target_client_id";
              repairs.push("mapped delegate input 'target_client' to 'target_client_id'");
            }
            if (item.name === "target_client_id" && typeof item.value === "string") {
              const aliased = normalizeClientIdAlias(item.value);
              if (aliased !== item.value) {
                repairs.push(`mapped client alias '${item.value}' to '${aliased}'`);
                item.value = aliased;
              }
            }
            if (item.name === "targets" && Array.isArray(item.value)) {
              let changed = false;
              item.value = item.value.map((t) => {
                if (typeof t !== "string") return t;
                const aliased = normalizeClientIdAlias(t);
                if (aliased !== t) changed = true;
                return aliased;
              });
              if (changed) {
                repairs.push("normalized delegate targets[] client aliases");
              }
            }
          }
          return item;
        });
        payloadChanged = true;
      }
    }

    if (payloadChanged) {
      out.payload = payload;
    }
  }

  return { normalized: out, repairsApplied: repairs };
}
