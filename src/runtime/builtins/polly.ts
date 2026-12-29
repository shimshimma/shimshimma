// lib/shims/builtins/polly.ts
import crypto from "node:crypto";
import { isPollyBridgeConfigured, synthesizePollySync } from "@/aws/bridge";
import {
  ShimConfigError,
  ShimValidationError,
  type BuiltInShimDefinition,
} from "@/runtime/types";

const POLLY_STANDARD_USD_PER_CHAR = 0.000004;
const POLLY_CHUNK_MAX_CHARS = 2600;
const POLLY_TOTAL_MAX_CHARS = 20000;

function splitScriptIntoChunks(text: string, maxChars = POLLY_CHUNK_MAX_CHARS): string[] {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;
  while (remaining.length > maxChars) {
    const slice = remaining.slice(0, maxChars);
    let cut = Math.max(
      slice.lastIndexOf("\n\n"),
      slice.lastIndexOf(". "),
      slice.lastIndexOf("! "),
      slice.lastIndexOf("? "),
      slice.lastIndexOf("\n"),
      slice.lastIndexOf(" "),
    );
    if (cut < Math.floor(maxChars * 0.4)) cut = maxChars;
    else if (slice[cut] === "." || slice[cut] === "!" || slice[cut] === "?") cut += 1;

    const part = remaining.slice(0, cut).trim();
    if (part) chunks.push(part);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export const pollyShim: BuiltInShimDefinition = {
  name: "polly",
  tasks: ["synthesize"],
  timeoutMs: 90_000,

  normalizeInputs(_taskName, inputs) {
    const out = { ...inputs };
    if (typeof out.voice_id !== "string" || !out.voice_id.trim()) {
      out.voice_id = "Joanna";
    }
    return out;
  },

  validate(_taskName, inputs) {
    const script = typeof inputs.script === "string" ? inputs.script.trim() : "";
    if (!script) {
      throw new ShimValidationError("Missing required inline input 'script'", {
        fieldPath: "script",
        hint: "Pass plain text to narrate in the 'script' field.",
      });
    }
    if (script.length > POLLY_TOTAL_MAX_CHARS) {
      throw new ShimValidationError(
        `Script length ${script.length} exceeds limit (${POLLY_TOTAL_MAX_CHARS} characters).`,
        {
          fieldPath: "script",
          hint: "Split long scripts into separate synthesize calls under 20,000 characters each.",
        },
      );
    }
  },

  async probeReadiness() {
    const ok = isPollyBridgeConfigured();
    return {
      state: ok ? "ready" : "needs_secrets",
      summary: ok ? "AWS Polly bridge is ready." : "Missing AWS Polly IAM bridge secrets.",
      checks: [
        {
          name: "polly_credentials",
          ok,
          detail: ok
            ? "Polly bridge configured."
            : "Missing POLLY_BRIDGE_ACCESS_KEY_ID / POLLY_BRIDGE_SECRET_ACCESS_KEY.",
        },
      ],
      extraMissingSecrets: ok
        ? []
        : ["POLLY_BRIDGE_ACCESS_KEY_ID", "POLLY_BRIDGE_SECRET_ACCESS_KEY"],
    };
  },

  async execute(ctx) {
    if (process.env.MOCK_AWS_BRIDGE !== "true" && !isPollyBridgeConfigured()) {
      throw new ShimConfigError("Amazon Polly credentials are not configured.", {
        hint: "Set POLLY_BRIDGE_ACCESS_KEY_ID and POLLY_BRIDGE_SECRET_ACCESS_KEY in Amplify secrets, then redeploy.",
      });
    }

    const script = String(ctx.inputs.script ?? "").trim();
    const voiceId =
      typeof ctx.inputs.voice_id === "string" && ctx.inputs.voice_id.trim()
        ? ctx.inputs.voice_id.trim()
        : "Joanna";
    const languageCode =
      typeof ctx.inputs.language_code === "string" ? ctx.inputs.language_code : undefined;
    const engineRaw = typeof ctx.inputs.engine === "string" ? ctx.inputs.engine : "auto";
    const engine: "neural" | "standard" | "auto" =
      engineRaw === "neural" || engineRaw === "standard" || engineRaw === "auto"
        ? engineRaw
        : "auto";

    const chunks = splitScriptIntoChunks(script);
    const estimatedCost = Number((script.length * POLLY_STANDARD_USD_PER_CHAR).toFixed(4));
    const spendEntryId = await ctx.debitSpend(estimatedCost);

    const audioParts: Buffer[] = [];
    let totalChars = 0;
    let mock = false;
    let effectiveEngine: string = engine;
    let effectiveLang: string | undefined = languageCode;
    let contentType = "audio/mpeg";

    for (const chunk of chunks) {
      const synth = await synthesizePollySync({
        text: chunk,
        voiceId,
        languageCode,
        engine,
      });
      audioParts.push(Buffer.from(synth.audioBase64, "base64"));
      totalChars += synth.requestCharacters;
      mock = mock || synth.mock;
      effectiveEngine = synth.engine;
      effectiveLang = synth.languageCode ?? effectiveLang;
      contentType = synth.contentType || contentType;
    }

    const assetBytes = Buffer.concat(audioParts);
    const sha256 = crypto.createHash("sha256").update(assetBytes).digest("hex");
    const actualCost = Number((totalChars * POLLY_STANDARD_USD_PER_CHAR).toFixed(4));

    const art = await ctx.saveArtifact({
      name: "narration.mp3",
      contentType,
      bytes: assetBytes,
      meta: {
        voice_id: voiceId,
        language_code: effectiveLang,
        engine: effectiveEngine,
        chunks_synthesized: chunks.length,
      },
    });

    await ctx.settleSpend(spendEntryId, actualCost);

    const chunkNote = chunks.length > 1 ? `, ${chunks.length} chunks` : "";
    const summary = mock
      ? `Mock Polly MP3 generated (${assetBytes.length} bytes, voice=${voiceId}, engine=${effectiveEngine}${chunkNote})`
      : `Polly ${effectiveEngine} MP3 ready (${assetBytes.length} bytes, voice=${voiceId}, lang=${effectiveLang ?? "default"}${chunkNote})`;

    return {
      state: "succeeded",
      summary,
      result: {
        artifact_id: art.artifact_id,
        download_url: art.download_url,
        s3_backup_key: art.s3_backup_key,
        sha256,
        mock,
        engine: effectiveEngine,
        voice_id: voiceId,
        language_code: effectiveLang,
        request_characters: totalChars,
        chunks_synthesized: chunks.length,
        audio_bytes: assetBytes.length,
        content_type: contentType,
        status: "succeeded",
      },
      backupExtras: {
        inputs: ctx.rawInputs,
        s3_asset_backup_key: art.s3_backup_key,
      },
    };
  },
};
