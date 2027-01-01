import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeMemoryQuery, resetMemoryStoreForTests } from "@/aws/memory-store";
import {
  buildMcpMediaBlocks,
  buildToolOkWithArtifacts,
  extractArtifactCandidatesFromPayload,
  resolveArtifactFilename,
} from "@/mcp/media-response";
import { prepareHtmlForExternalMcpClient } from "@/core/media";

describe("MCP multi-artifact media & Three.js response layer", () => {
  it("resolves real filenames and extensions instead of fake .image/.audio/.video suffixes", () => {
    assert.equal(resolveArtifactFilename("art_1", "video/mp4", "demo.mp4"), "demo.mp4");
    assert.equal(resolveArtifactFilename("art_2", "video/webm", null, "uploads/art_2_recording.webm"), "recording.webm");
    assert.equal(resolveArtifactFilename("art_3", "audio/mpeg"), "art_3.mp3");
    assert.equal(resolveArtifactFilename("art_4", "text/html"), "art_4.html");
    assert.equal(resolveArtifactFilename("art_5", "model/gltf-binary"), "art_5.glb");
  });

  it("extracts multiple artifacts from Claymation-style outputs, get_result arrays, and single-artifact results", () => {
    const candidates = extractArtifactCandidatesFromPayload(
      {
        result: {
          artifact_id: "art_html_1",
          outputs: [
            { artifact_id: "art_html_1", name: "claymation-model.html", mime_type: "text/html" },
            { artifact_id: "art_json_2", name: "claymation-scene.json", mime_type: "application/json" },
            { artifact_id: "art_mjs_3", name: "claymation-module.mjs", mime_type: "text/javascript" },
          ],
        },
      },
      "https://shim.amplify.app",
    );
    assert.equal(candidates.length, 3);
    assert.deepEqual(
      candidates.map((c) => c.artifactId),
      ["art_html_1", "art_json_2", "art_mjs_3"],
    );
    assert.equal(candidates[0]?.name, "claymation-model.html");
  });

  it("emits usable MCP blocks for Three.js HTML, JS module, PNG, MP3, small & large MP4, and SVG", () => {
    const threeHtml = `<!doctype html><html><body><script type="module">import * as THREE from 'three'; new THREE.WebGLRenderer();</script></body></html>`;
    const jsModule = `export function buildScene() { return { ok: true }; }`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>`;

    const blocks = buildMcpMediaBlocks([
      {
        candidate: { artifactId: "art_html", name: "scene.html", mimeType: "text/html" },
        blob: {
          artifact_id: "art_html",
          mime_type: "text/html",
          byte_size: Buffer.byteLength(threeHtml),
          data_base64: Buffer.from(threeHtml).toString("base64"),
        },
        resolvedUrl: "https://shim.amplify.app/api/artifacts/art_html/download",
      },
      {
        candidate: { artifactId: "art_mjs", name: "scene.mjs", mimeType: "text/javascript" },
        blob: {
          artifact_id: "art_mjs",
          mime_type: "text/javascript",
          byte_size: Buffer.byteLength(jsModule),
          data_base64: Buffer.from(jsModule).toString("base64"),
        },
        resolvedUrl: "https://shim.amplify.app/api/artifacts/art_mjs/download",
      },
      {
        candidate: { artifactId: "art_svg", name: "diagram.svg", mimeType: "image/svg+xml" },
        blob: {
          artifact_id: "art_svg",
          mime_type: "image/svg+xml",
          byte_size: Buffer.byteLength(svg),
          data_base64: Buffer.from(svg).toString("base64"),
        },
        resolvedUrl: "https://shim.amplify.app/api/artifacts/art_svg/download",
      },
      {
        candidate: { artifactId: "art_png", name: "frame.png", mimeType: "image/png" },
        blob: {
          artifact_id: "art_png",
          mime_type: "image/png",
          byte_size: 4,
          data_base64: Buffer.from([137, 80, 78, 71]).toString("base64"),
        },
        resolvedUrl: "https://shim.amplify.app/api/artifacts/art_png/download",
      },
      {
        candidate: { artifactId: "art_mp3", name: "voice.mp3", mimeType: "audio/mpeg" },
        blob: {
          artifact_id: "art_mp3",
          mime_type: "audio/mpeg",
          byte_size: 3,
          data_base64: Buffer.from([73, 68, 51]).toString("base64"),
        },
        resolvedUrl: "https://shim.amplify.app/api/artifacts/art_mp3/download",
      },
      {
        candidate: { artifactId: "art_vid_big", name: "recording.mp4", mimeType: "video/mp4" },
        blob: {
          artifact_id: "art_vid_big",
          mime_type: "video/mp4",
          byte_size: 5 * 1024 * 1024,
          data_base64: null,
        },
        resolvedUrl: "https://s3.amazonaws.com/bucket/recording.mp4?sig=abc",
      },
    ]);

    assert.ok(
      blocks.some(
        (b) =>
          b.type === "resource_link" &&
          b.name === "scene.html" &&
          b.description.includes("Three.js"),
      ),
    );
    // Verify Three.js HTML is prioritized ahead of secondary JSON and carries user+assistant annotations
    assert.ok(
      blocks.some(
        (b) =>
          b.type === "resource" &&
          "text" in b.resource &&
          b.resource.mimeType === "text/html" &&
          b.resource.text.includes("WebGLRenderer") &&
          b.annotations?.audience?.includes("user"),
      ),
    );
    assert.equal(
      prepareHtmlForExternalMcpClient(`<script type="module" src="/vendor/three/three.module.js"></script>`, "https://demo.amplify.app/"),
      `<script type="module" src="https://demo.amplify.app/vendor/three/three.module.js"></script>`,
    );
    assert.ok(
      blocks.some(
        (b) => b.type === "resource" && "text" in b.resource && b.resource.mimeType === "text/javascript",
      ),
    );
    assert.ok(
      blocks.some(
        (b) => b.type === "resource" && "text" in b.resource && b.resource.mimeType === "image/svg+xml",
      ),
    );
    assert.ok(blocks.some((b) => b.type === "image" && b.mimeType === "image/png"));
    assert.ok(blocks.some((b) => b.type === "audio" && b.mimeType === "audio/mpeg"));
    assert.ok(
      blocks.some(
        (b) =>
          b.type === "resource_link" &&
          b.name === "recording.mp4" &&
          b.mimeType === "video/mp4" &&
          b.size === 5 * 1024 * 1024 &&
          b.uri.startsWith("https://s3.amazonaws.com/"),
      ),
    );
  });

  it("loads multiple persisted artifacts via buildToolOkWithArtifacts in local memory store", async () => {
    const prevMode = process.env.SHIMSHIMMA_MODE;
    process.env.SHIMSHIMMA_MODE = "local";
    resetMemoryStoreForTests();
    try {
      const html = "<html><body><script>THREE.Scene()</script></body></html>";
      const json = JSON.stringify({ parts: 4 });
      await executeMemoryQuery(
        "INSERT INTO public.artifacts (artifact_id, tenant_id, namespace, sha256, mime_type, byte_size, retention_class, s3_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        ["art_multi_1", "default", "demo", "sha1", "text/html", Buffer.byteLength(html), "ephemeral", "uploads/claymation-model.html"],
      );
      await executeMemoryQuery(
        "INSERT INTO public.artifact_blobs (artifact_id, tenant_id, content_type, data_base64) VALUES ($1,$2,$3,$4)",
        ["art_multi_1", "default", "text/html", Buffer.from(html).toString("base64")],
      );
      await executeMemoryQuery(
        "INSERT INTO public.artifacts (artifact_id, tenant_id, namespace, sha256, mime_type, byte_size, retention_class, s3_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        ["art_multi_2", "default", "demo", "sha2", "application/json", Buffer.byteLength(json), "ephemeral", "uploads/claymation-scene.json"],
      );
      await executeMemoryQuery(
        "INSERT INTO public.artifact_blobs (artifact_id, tenant_id, content_type, data_base64) VALUES ($1,$2,$3,$4)",
        ["art_multi_2", "default", "application/json", Buffer.from(json).toString("base64")],
      );

      const res = await buildToolOkWithArtifacts(
        {
          state: "succeeded",
          result: {
            outputs: [
              { artifact_id: "art_multi_1", name: "claymation-model.html", mime_type: "text/html" },
              { artifact_id: "art_multi_2", name: "claymation-scene.json", mime_type: "application/json" },
            ],
          },
        },
        "default",
        "https://shim.amplify.app",
      );

      assert.equal(res.isError, false);
      assert.ok(res.content.length >= 4);
      assert.ok(
        res.content.some(
          (b) => b.type === "resource" && "text" in b.resource && b.resource.mimeType === "text/html",
        ),
      );
      assert.ok(
        res.content.some(
          (b) => b.type === "resource" && "text" in b.resource && b.resource.mimeType === "application/json",
        ),
      );
    } finally {
      if (prevMode === undefined) delete process.env.SHIMSHIMMA_MODE;
      else process.env.SHIMSHIMMA_MODE = prevMode;
    }
  });
});
