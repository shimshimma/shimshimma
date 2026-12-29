import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ShimZipError,
  buildShimExportZip,
  buildZipArchive,
  computeCrc32,
  extractZipArchive,
  parseShimZipPackage,
} from "@/runtime/zip";
import { UploadShimManifestSchema } from "@/core/zod-schemas";

const SAMPLE_MANIFEST = {
  schema_version: "2.0",
  name: "sample-tool",
  version: "1.0.0",
  runtime: "amplify_js",
  ai_policy: "none",
  cost_class: "free",
  approval_rule: "auto",
  description: "Sample shim for ZIP tests.",
  network: [],
  secrets: [],
  tasks: [
    {
      name: "echo",
      description: "Echoes text.",
      input_schema: { type: "object", properties: { text: { type: "string" } } },
      output_schema: { type: "object" },
    },
  ],
};

const SAMPLE_CODE = `export async function ready() {
  return { ready: true, summary: "ok", checks: [] };
}
export async function run(input) {
  return { status: "succeeded", summary: "ok", outputs: [{ name: "out.json", mime_type: "application/json", inline_value: input.params }] };
}
`;

describe("shim ZIP export & import", () => {
  it("computes standard CRC-32 checksums", () => {
    assert.equal(computeCrc32(Buffer.from("123456789", "utf-8")), 0xcbf43926);
  });

  it("round-trips a JS shim through buildShimExportZip and parseShimZipPackage", () => {
    const exported = buildShimExportZip({
      shimVersionId: "sample-tool@1.0.0",
      shimName: "sample-tool",
      version: "1.0.0",
      runtime: "amplify_js",
      manifest: SAMPLE_MANIFEST,
      entrypoint: "index.mjs",
      sourceCode: SAMPLE_CODE,
    });

    assert.equal(exported.filename, "sample-tool-1.0.0.zip");
    assert.ok(exported.bytes.length > 100);

    const parsed = parseShimZipPackage(exported.bytes);
    assert.equal(parsed.manifest.name, "sample-tool");
    assert.equal(parsed.manifest.version, "1.0.0");
    assert.equal(parsed.entrypoint, "index.mjs");
    assert.equal(parsed.sourceCode, SAMPLE_CODE);
    assert.ok(parsed.files.includes("shim.json"));
    assert.ok(parsed.files.includes("index.mjs"));
    assert.ok(parsed.files.includes("README.md"));
  });

  it("supports flat root-level ZIPs and skips macOS metadata files", () => {
    const zip = buildZipArchive([
      { name: "shim.json", content: JSON.stringify(SAMPLE_MANIFEST) },
      { name: "handler.mjs", content: SAMPLE_CODE },
      { name: "__MACOSX/._shim.json", content: "junk" },
      { name: ".DS_Store", content: "junk" },
    ]);

    const parsed = parseShimZipPackage(zip);
    assert.equal(parsed.entrypoint, "handler.mjs");
    assert.equal(parsed.sourceCode, SAMPLE_CODE);
  });

  it("allows aws_bridge manifests without JS source code", () => {
    const zip = buildZipArchive([
      {
        name: "shim.json",
        content: JSON.stringify({ ...SAMPLE_MANIFEST, runtime: "aws_bridge" }),
      },
    ]);

    const parsed = parseShimZipPackage(zip);
    assert.equal(parsed.manifest.runtime, "aws_bridge");
    assert.equal(parsed.entrypoint, null);
    assert.equal(parsed.sourceCode, null);
  });

  it("rejects amplify_js archives missing an entrypoint file", () => {
    const zip = buildZipArchive([
      { name: "shim.json", content: JSON.stringify(SAMPLE_MANIFEST) },
    ]);
    assert.throws(() => parseShimZipPackage(zip), ShimZipError);
  });

  it("rejects archives missing shim.json", () => {
    const zip = buildZipArchive([
      { name: "index.mjs", content: SAMPLE_CODE },
    ]);
    assert.throws(() => parseShimZipPackage(zip), /shim\.json/i);
  });

  it("rejects path traversal entries", () => {
    assert.throws(
      () => buildZipArchive([{ name: "../evil.mjs", content: "bad" }]),
      /traversal/i,
    );

    const valid = buildZipArchive([{ name: "aaaa.mjs", content: "ok" }]);
    const mutated = Buffer.from(valid);
    mutated.write("../x.mjs", 30, "utf-8");
    const cdNameIdx = mutated.indexOf(Buffer.from("aaaa.mjs", "utf-8"));
    assert.ok(cdNameIdx > 0);
    mutated.write("../x.mjs", cdNameIdx, "utf-8");
    assert.throws(() => extractZipArchive(mutated), /traversal/i);
  });

  it("rejects corrupted ZIP payloads (CRC mismatch)", () => {
    const zip = buildZipArchive([
      { name: "shim.json", content: JSON.stringify(SAMPLE_MANIFEST) },
      { name: "index.mjs", content: SAMPLE_CODE },
    ]);
    const corrupted = Buffer.from(zip);
    const cdIdx = corrupted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    assert.ok(cdIdx > 0);
    corrupted[cdIdx + 16] = (corrupted[cdIdx + 16] ?? 0) ^ 0xff;
    assert.throws(() => extractZipArchive(corrupted), /checksum/i);
  });

  it("enforces entry count and uncompressed size limits", () => {
    const zip = buildZipArchive([
      { name: "shim.json", content: JSON.stringify(SAMPLE_MANIFEST) },
      { name: "index.mjs", content: "a".repeat(2048) },
    ]);
    assert.throws(
      () => extractZipArchive(zip, { maxEntryUncompressedBytes: 512 }),
      /limit/i,
    );
    assert.throws(
      () => extractZipArchive(zip, { maxEntries: 1 }),
      /too many entries/i,
    );
  });

  it("round-trips every built-in shim manifest through UploadShimManifestSchema", () => {
    const shimsDir = path.join(process.cwd(), "shims");
    for (const entry of fs.readdirSync(shimsDir).sort()) {
      const manifestPath = path.join(shimsDir, entry, "shim.json");
      if (!fs.existsSync(manifestPath)) continue;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
      const entrypoint = manifest.runtime === "amplify_js" ? "index.mjs" : null;
      const sourceCode = entrypoint ? SAMPLE_CODE : null;
      const exported = buildShimExportZip({
        shimVersionId: `${String(manifest.name)}@${String(manifest.version)}`,
        shimName: String(manifest.name),
        version: String(manifest.version),
        runtime: String(manifest.runtime ?? "amplify_js"),
        manifest,
        entrypoint,
        sourceCode,
      });
      const parsed = parseShimZipPackage(exported.bytes);
      const validated = UploadShimManifestSchema.safeParse(parsed.manifest);
      assert.equal(
        validated.success,
        true,
        `Built-in shim '${entry}' failed UploadShimManifestSchema: ${
          validated.success ? "" : JSON.stringify(validated.error.issues)
        }`,
      );
    }
  });
});
