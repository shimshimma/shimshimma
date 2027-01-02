import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extensionForContentType } from "@/aws/s3";
import { SHIM_FORMAT_SPEC, renderShimFormatMarkdown } from "@/runtime/format-spec";
import { runJsShimInAmplify } from "@/runtime/js-runner";
import {
  decodeShimOutputBytes,
  normalizeRawShimOutput,
  normalizeRawShimOutputs,
  stripBase64DataUri,
} from "@/runtime/types";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WAV_MAGIC = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "binary");

describe("shim output codec", () => {
  it("strips anchored base64 data URIs and ignores embedded HTML URIs", () => {
    const uri = `data:image/png;base64,${PNG_MAGIC.toString("base64")}`;
    assert.deepEqual(stripBase64DataUri(uri), {
      base64: PNG_MAGIC.toString("base64"),
      mimeType: "image/png",
    });

    const htmlWithUri = `<html><body><img src="${uri}" /></body></html>`;
    assert.equal(stripBase64DataUri(htmlWithUri), null);
    assert.equal(stripBase64DataUri("data:text/plain;base64,not valid $$$!"), null);
  });

  it("normalizes and decodes canonical data_base64 and supported aliases", () => {
    const pngB64 = PNG_MAGIC.toString("base64");
    const wavB64 = WAV_MAGIC.toString("base64");

    // 1. Canonical data_base64 with whitespace
    const canonical = decodeShimOutputBytes({
      name: "preview.png",
      mime_type: "image/png",
      data_base64: `${pngB64.slice(0, 4)}\n${pngB64.slice(4)}`,
    });
    assert.deepEqual(canonical.bytes, PNG_MAGIC);
    assert.equal(canonical.mimeType, "image/png");

    // 2. data_base64 with data: URI prefix and omitted mime_type
    const uriInField = decodeShimOutputBytes({
      name: "prefix.png",
      data_base64: `data:image/png;base64,${pngB64}`,
    });
    assert.deepEqual(uriInField.bytes, PNG_MAGIC);
    assert.equal(uriInField.mimeType, "image/png");

    // 3. content_base64 and base64 aliases
    assert.deepEqual(
      decodeShimOutputBytes({
        name: "a.wav",
        mime_type: "audio/wav",
        content_base64: wavB64,
      }).bytes,
      WAV_MAGIC,
    );
    assert.deepEqual(
      decodeShimOutputBytes({
        name: "b.wav",
        mime_type: "audio/wav",
        base64: wavB64,
      }).bytes,
      WAV_MAGIC,
    );

    // 4. inline_value with encoding: "base64"
    const encodedInline = normalizeRawShimOutput({
      name: "c.png",
      mime_type: "image/png",
      encoding: "base64",
      inline_value: pngB64,
    });
    assert.equal(encodedInline.data_base64, pngB64);
    assert.equal("inline_value" in encodedInline, false);
    assert.deepEqual(decodeShimOutputBytes(encodedInline).bytes, PNG_MAGIC);

    // 5. inline_value with anchored data:<mime>;base64,... URI
    const dataUriInline = decodeShimOutputBytes({
      name: "d.wav",
      inline_value: `data:audio/wav;base64,${wavB64}`,
    });
    assert.deepEqual(dataUriInline.bytes, WAV_MAGIC);
    assert.equal(dataUriInline.mimeType, "audio/wav");

    // 6. Plain HTML embedding a data URI stays UTF-8 text
    const html = `<html><img src="data:image/png;base64,${pngB64}"></html>`;
    const htmlDecoded = decodeShimOutputBytes({
      name: "page.html",
      mime_type: "text/html",
      inline_value: html,
    });
    assert.equal(htmlDecoded.bytes.toString("utf-8"), html);

    // 7. JSON object inline_value serializes as UTF-8 JSON
    const jsonDecoded = decodeShimOutputBytes({
      name: "score.json",
      mime_type: "application/json",
      inline_value: { tempo: 120 },
    });
    assert.deepEqual(JSON.parse(jsonDecoded.bytes.toString("utf-8")), { tempo: 120 });

    // 8. normalizeRawShimOutputs skips non-objects
    const list = normalizeRawShimOutputs([null, "bad", [], { name: "ok.json", inline_value: { a: 1 } }]);
    assert.equal(list.length, 1);
    assert.equal(list[0]?.name, "ok.json");
  });

  it("normalizes binary aliases in runJsShimInAmplify and enforces MAX_OUTPUT_BYTES", async () => {
    const pngB64 = PNG_MAGIC.toString("base64");
    const wavB64 = WAV_MAGIC.toString("base64");
    const sourceCode = `
      export async function run() {
        return {
          status: "succeeded",
          summary: "ok",
          outputs: [
            { name: "a.png", content_base64: "data:image/png;base64,${pngB64}" },
            { name: "b.wav", mime_type: "audio/wav", encoding: "base64", inline_value: "${wavB64}" },
            { name: "c.png", inline_value: "data:image/png;base64,${pngB64}" }
          ]
        };
      }
    `;
    const res = await runJsShimInAmplify({
      shimVersionId: "codec-test@1.0.0",
      sourceCode,
      entrypoint: "index.mjs",
      manifest: { network: [], secrets: [] },
      task: "emit",
      params: {},
    });
    assert.equal(res.status, "succeeded");
    assert.equal(res.outputs.length, 3);
    assert.equal(res.outputs[0]?.data_base64, pngB64);
    assert.equal(res.outputs[0]?.mime_type, "image/png");
    assert.equal(res.outputs[1]?.data_base64, wavB64);
    assert.equal(res.outputs[2]?.data_base64, pngB64);

    // Oversized content_base64 rejected
    const oversizedSource = `
      export async function run() {
        return {
          status: "succeeded",
          summary: "too big",
          outputs: [{ name: "huge.bin", content_base64: "A".repeat(14_000_000) }]
        };
      }
    `;
    const oversized = await runJsShimInAmplify({
      shimVersionId: "codec-test@1.0.0",
      sourceCode: oversizedSource,
      entrypoint: "index.mjs",
      manifest: { network: [], secrets: [] },
      task: "huge",
      params: {},
    });
    assert.equal(oversized.status, "failed");
    assert.match(oversized.error ?? "", /OUTPUT_TOO_LARGE/);
  });

  it("maps audio, 3D, and CSV MIME types to expected file extensions", () => {
    assert.equal(extensionForContentType("audio/wav"), "wav");
    assert.equal(extensionForContentType("audio/x-wav"), "wav");
    assert.equal(extensionForContentType("audio/ogg"), "ogg");
    assert.equal(extensionForContentType("audio/flac"), "flac");
    assert.equal(extensionForContentType("audio/midi"), "mid");
    assert.equal(extensionForContentType("audio/x-midi"), "mid");
    assert.equal(extensionForContentType("audio/mp4"), "m4a");
    assert.equal(extensionForContentType("audio/m4a"), "m4a");
    assert.equal(extensionForContentType("video/mp4"), "mp4");
    assert.equal(extensionForContentType("model/gltf-binary"), "glb");
    assert.equal(extensionForContentType("model/gltf+json"), "gltf");
    assert.equal(extensionForContentType("model/stl"), "stl");
    assert.equal(extensionForContentType("application/sla"), "stl");
    assert.equal(extensionForContentType("text/csv; charset=utf-8"), "csv");
    assert.equal(extensionForContentType("application/csv"), "csv");
  });

  it("documents data_base64 and params in SHIM_FORMAT_SPEC and markdown guide", () => {
    assert.ok(SHIM_FORMAT_SPEC.entrypoint_rules.default_by_runtime.python_venv === "main.py");
    assert.ok(SHIM_FORMAT_SPEC.output_contract.binary.fields.includes("data_base64"));
    const md = renderShimFormatMarkdown();
    assert.match(md, /data_base64/);
    assert.match(md, /input_data\.get\("params"/);
    assert.match(md, /main\.py/);
  });
});
