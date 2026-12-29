import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { executeAiStudioQuery, resetAiStudioStateForTests } from "@/aistudio/store";
import { extensionForContentType } from "@/aws/s3";
import { precheckJsShimSource } from "@/runtime/js-runner";
import { handleMcpJsonRpcMessage } from "@/mcp/server";
import { getSupportedTiersForShim, resolveShimTaskTier } from "@/runtime/tiers";
import { classifyTaskPace } from "@/core/task-pace";
import { UploadShimManifestSchema } from "@/core/zod-schemas";

const ROOT = process.cwd();
const MANIFEST_PATH = path.join(ROOT, "shims", "claymation", "shim.json");
const SOURCE_PATH = path.join(ROOT, "shims", "claymation", "index.mjs");

// Valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

interface McpToolPayload {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function parseToolText(res: { body?: Record<string, unknown> | null }): {
  raw: McpToolPayload;
  json: Record<string, unknown>;
} {
  const raw = ((res.body as { result?: unknown } | null | undefined)?.result ?? {}) as McpToolPayload;
  if (raw.structuredContent && typeof raw.structuredContent === "object") {
    return { raw, json: raw.structuredContent };
  }
  const text = raw.content?.[0]?.text ?? "{}";
  try {
    return { raw, json: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { raw, json: { text } };
  }
}

const ADMIN_CTX = {
  tenantId: "default",
  clientId: "codex-admin",
  clientName: "Codex Admin",
  authMode: "oauth" as const,
  role: "admin" as const,
  origin: "http://localhost:3000",
};

describe("claymation shim manifest, sandbox, and metadata", () => {
  it("passes UploadShimManifestSchema and precheckJsShimSource cleanly", () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf-8")) as Record<string, unknown>;
    const sourceCode = fs.readFileSync(SOURCE_PATH, "utf-8");

    const parsed = UploadShimManifestSchema.safeParse(manifest);
    assert.equal(parsed.success, true, parsed.success ? undefined : JSON.stringify(parsed.error.issues));
    assert.equal(manifest.name, "claymation");
    assert.equal(manifest.runtime, "amplify_js");
    assert.equal(manifest.ai_policy, "hosted_api");
    assert.deepEqual(manifest.network, ["https://openrouter.ai"]);
    assert.deepEqual(manifest.secrets, ["OPENROUTER_API_KEY"]);

    const precheck = precheckJsShimSource(sourceCode, "index.mjs");
    assert.equal(precheck.ok, true, precheck.ok ? undefined : precheck.errors.join("; "));
  });

  it("registers claymation pace, dual-tier routing, and backup file extensions", () => {
    assert.equal(classifyTaskPace({ shimName: "claymation", taskName: "generate_model" }).pace, "medium");
    assert.equal(classifyTaskPace({ shimName: "claymation", taskName: "build_model" }).pace, "fast");
    assert.deepEqual(getSupportedTiersForShim("claymation"), { free: true, paid: true });
    assert.equal(resolveShimTaskTier({ shimName: "claymation", taskName: "skill_guide", inputs: {} }), "free");
    assert.equal(resolveShimTaskTier({ shimName: "claymation", taskName: "build_model", inputs: {} }), "free");
    assert.equal(resolveShimTaskTier({ shimName: "claymation", taskName: "generate_model", inputs: { model: "google/gemini-2.5-flash" } }), "paid");
    assert.equal(resolveShimTaskTier({ shimName: "claymation", taskName: "generate_model", inputs: { model: "meta-llama/llama-4-maverick:free" } }), "free");
    assert.equal(extensionForContentType("text/html; charset=utf-8"), "html");
    assert.equal(extensionForContentType("text/javascript; charset=utf-8"), "mjs");
  });
});

describe("claymation shim end-to-end via MCP in AI Studio mode", () => {
  let prevMode: string | undefined;
  let prevOpenRouterKey: string | undefined;

  beforeEach(() => {
    prevMode = process.env.SHIMSHIMMA_MODE;
    prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
    process.env.SHIMSHIMMA_MODE = "aistudio";
    delete process.env.OPENROUTER_API_KEY;
    resetAiStudioStateForTests();
  });

  afterEach(() => {
    if (prevMode === undefined) delete process.env.SHIMSHIMMA_MODE;
    else process.env.SHIMSHIMMA_MODE = prevMode;
    if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
    resetAiStudioStateForTests();
  });

  it("completes get_shim_format -> try_shim_draft -> publish_shim -> upload_file -> submit_task -> get_result", async () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf-8")) as Record<string, unknown>;
    const sourceCode = fs.readFileSync(SOURCE_PATH, "utf-8");

    // 1. get_shim_format
    const formatRes = await handleMcpJsonRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_shim_format", arguments: { include_blueprints: false } } },
      ADMIN_CTX,
    );
    assert.equal(formatRes.status, 200);
    assert.equal(parseToolText(formatRes).raw.isError, false);

    // 2. try_shim_draft with variants[] (skill_guide + build_model)
    const draftRes = await handleMcpJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "try_shim_draft",
          arguments: {
            manifest,
            entrypoint: "index.mjs",
            source_code: sourceCode,
            variants: [
              { label: "guide", task: "skill_guide", inputs: {} },
              {
                label: "build",
                task: "build_model",
                inputs: {
                  scene_spec: {
                    title: "Clay Test Robot",
                    fps: 12,
                    duration_sec: 2,
                    boil_intensity: 0.4,
                    background: "#26211e",
                    ground_color: "#3a312c",
                    parts: [
                      {
                        id: "body",
                        shape: "roundedBox",
                        color: "#c86d51",
                        position: [0, 0.7, 0],
                        scale: [0.8, 0.9, 0.6],
                        animation: { bob_amp: 0.04, bob_hz: 1 },
                      },
                    ],
                  },
                },
              },
            ],
          },
        },
      },
      ADMIN_CTX,
    );
    assert.equal(draftRes.status, 200);
    const draftParsed = parseToolText(draftRes);
    assert.equal(draftParsed.raw.isError, false, JSON.stringify(draftParsed.json));

    // 3. publish_shim dry_run then live
    const dryRunRes = await handleMcpJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "publish_shim",
          arguments: {
            manifest,
            entrypoint: "index.mjs",
            source_code: sourceCode,
            reason: "Dry-run validation",
            dry_run: true,
          },
        },
      },
      ADMIN_CTX,
    );
    assert.equal(dryRunRes.status, 200);
    assert.equal(parseToolText(dryRunRes).raw.isError, false);

    const publishRes = await handleMcpJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "publish_shim",
          arguments: {
            manifest,
            entrypoint: "index.mjs",
            source_code: sourceCode,
            reason: "Initial claymation shim",
          },
        },
      },
      ADMIN_CTX,
    );
    assert.equal(publishRes.status, 200);
    const publishParsed = parseToolText(publishRes);
    assert.equal(publishParsed.raw.isError, false, JSON.stringify(publishParsed.json));

    // 4. skill_guide
    const guideRes = await handleMcpJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "submit_task",
          arguments: { shim: "claymation", task: "skill_guide", inputs: {}, mode: "fast" },
        },
      },
      ADMIN_CTX,
    );
    assert.equal(guideRes.status, 200);
    const guideParsed = parseToolText(guideRes);
    assert.equal(guideParsed.raw.isError, false, JSON.stringify(guideParsed.json));
    assert.match(JSON.stringify(guideParsed.json), /fournarin\/claymation/);

    // 5. build_model with XSS title payload + fuzzy parts & secondary_animation -> produces 3 escaped artifacts
    const buildRes = await handleMcpJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "submit_task",
          arguments: {
            shim: "claymation",
            task: "build_model",
            mode: "fast",
            inputs: {
              scene_spec: {
                title: "Fox </script><script>alert(1)</script>",
                fps: 12,
                duration_sec: 2.5,
                boil_intensity: 0.45,
                background: "#241f1c",
                ground_color: "#382f29",
                parts: [
                  {
                    id: "torso",
                    shape: "capsule",
                    color: "#f5eedc",
                    fuzzy: true,
                    fuzziness: 0.9,
                    position: [0, 0.5, 0],
                    scale: [0.6, 0.7, 0.6],
                    animation: { type: "jaunt", axis: "y", amplitude: 0.2, speed: 1 },
                    secondary_animation: { type: "dance", axis: "y", amplitude: 0.14, speed: 1 },
                  },
                  {
                    id: "eye_l",
                    shape: "sphere",
                    color: "#1c1917",
                    position: [-0.14, 0.8, 0.3],
                    scale: [0.06, 0.06, 0.06],
                    glossy: true,
                    parent: "torso",
                    animation: { type: "blink", axis: "y", amplitude: 0.1, speed: 1 },
                  },
                  {
                    id: "ear_l",
                    shape: "capsule",
                    color: "#f5eedc",
                    fuzzy: true,
                    position: [-0.26, 0.92, 0.02],
                    scale: [0.1, 0.2, 0.08],
                    parent: "torso",
                    animation: { type: "wiggle", axis: "z", amplitude: 0.25, speed: 1 },
                  },
                ],
              },
            },
          },
        },
      },
      ADMIN_CTX,
    );
    assert.equal(buildRes.status, 200);
    const buildParsed = parseToolText(buildRes);
    assert.equal(buildParsed.raw.isError, false, JSON.stringify(buildParsed.json));

    const jobId = String(
      (buildParsed.json.job as { job_id?: string } | undefined)?.job_id ??
      buildParsed.json.job_id ??
      "",
    );
    assert.ok(jobId.startsWith("job_"), `expected job_id, got: ${JSON.stringify(buildParsed.json)}`);

    // 6. get_result confirms 3 artifacts & download URLs
    const resultRes = await handleMcpJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "get_result", arguments: { job_id: jobId } },
      },
      ADMIN_CTX,
    );
    assert.equal(resultRes.status, 200);
    const resultParsed = parseToolText(resultRes);
    assert.equal(resultParsed.raw.isError, false, JSON.stringify(resultParsed.json));
    const artifacts = (
      (resultParsed.json.artifacts as Array<{ artifact_id?: string; mime_type?: string; byte_size?: number; download_url?: string }>) ??
      []
    );
    assert.equal(artifacts.length, 3, `expected 3 artifacts, got: ${JSON.stringify(resultParsed.json)}`);
    assert.deepEqual(
      artifacts.map((a) => a.mime_type).sort(),
      ["application/json", "text/html", "text/javascript"],
    );
    assert.ok(artifacts.every((a) => typeof a.download_url === "string" && a.download_url.includes("/download")));

    // Verify XSS-safe escaping in persisted HTML viewer
    const htmlArt = artifacts.find((a) => a.mime_type === "text/html");
    assert.ok(htmlArt?.artifact_id);
    const blobRes = await executeAiStudioQuery<{ data_base64: string | null }>(
      `SELECT a.artifact_id, a.mime_type, a.s3_backup_key, b.content_type, b.data_base64
       FROM public.artifacts a
       LEFT JOIN public.artifact_blobs b ON b.artifact_id = a.artifact_id
       WHERE a.artifact_id = $1 AND a.tenant_id = $2`,
      [htmlArt.artifact_id, "default"],
    );
    const htmlText = Buffer.from(blobRes.rows[0]?.data_base64 ?? "", "base64").toString("utf-8");
    assert.ok(htmlText.length > 1000, `htmlText length was ${htmlText.length}`);
    assert.equal(htmlText.includes("</script><script>alert(1)</script>"), false);
    assert.match(htmlText, /\\u003c\/script|&lt;\/script/i);

    // 7. upload_file PNG -> generate_model with missing OPENROUTER_API_KEY fails honestly (never mocks)
    const uploadPngRes = await handleMcpJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "upload_file",
          arguments: {
            filename: "ref.png",
            mode: "inline",
            content_type: "image/png",
            content_base64: TINY_PNG_BASE64,
          },
        },
      },
      ADMIN_CTX,
    );
    assert.equal(uploadPngRes.status, 200);
    const pngArtifactId = String(parseToolText(uploadPngRes).json.artifact_id ?? "");
    assert.ok(pngArtifactId.startsWith("art_"));

    const genMissingKeyRes = await handleMcpJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "submit_task",
          arguments: {
            shim: "claymation",
            task: "generate_model",
            mode: "fast",
            inputs: {
              image_artifact_id: pngArtifactId,
              animation_prompt: "Gentle idle breathing and blinking",
            },
          },
        },
      },
      ADMIN_CTX,
    );
    const genMissingParsed = parseToolText(genMissingKeyRes);
    const genMissingStr = JSON.stringify(genMissingParsed.json);
    assert.match(genMissingStr, /OPENROUTER_API_KEY/i);

    // 8. upload_file plain text -> generate_model rejects non-image artifact
    const uploadTxtRes = await handleMcpJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "upload_file",
          arguments: {
            filename: "notes.txt",
            mode: "inline",
            content_type: "text/plain",
            content: "not an image",
          },
        },
      },
      ADMIN_CTX,
    );
    const txtArtifactId = String(parseToolText(uploadTxtRes).json.artifact_id ?? "");
    assert.ok(txtArtifactId.startsWith("art_"));

    const genBadMimeRes = await handleMcpJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "submit_task",
          arguments: {
            shim: "claymation",
            task: "generate_model",
            mode: "fast",
            inputs: {
              image_artifact_id: txtArtifactId,
              animation_prompt: "Wave hello",
            },
          },
        },
      },
      ADMIN_CTX,
    );
    const genBadMimeStr = JSON.stringify(parseToolText(genBadMimeRes).json);
    assert.match(genBadMimeStr, /INVALID_INPUT|image/i);

    // 9. generate_model rejects missing artifact ID
    const genUnknownRes = await handleMcpJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "submit_task",
          arguments: {
            shim: "claymation",
            task: "generate_model",
            mode: "fast",
            inputs: {
              image_artifact_id: "art_DOES_NOT_EXIST",
              animation_prompt: "Bounce gently",
            },
          },
        },
      },
      ADMIN_CTX,
    );
    const genUnknownStr = JSON.stringify(parseToolText(genUnknownRes).json);
    assert.match(genUnknownStr, /not found|INVALID_INPUT/i);
  });
});
