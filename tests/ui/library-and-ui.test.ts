import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildFriendlyAssetTitle,
  classifyAssetCategory,
} from "@/core/library";
import {
  detectThreeJsHtml,
  formatMediaTime,
  isHtmlMime,
  isPdfMime,
  prepareHtmlForSandboxPreview,
} from "@/core/media";
import { detectMissingShimEnvVars } from "@/runtime/store";
import {
  CANONICAL_COMPANIONS,
  INITIAL_CONNECTION_ORIGINS,
  INITIAL_CONNECTION_PRESETS,
  SHIM_CATEGORIES,
  buildChatPromptExample,
  buildMcpSubmitTaskPayload,
  classifyShimCategory,
  formatBytes,
  formatDuration,
  formatFriendlyTime,
  friendlyReadinessLabel,
  friendlyShimDescription,
  friendlyStateLabel,
} from "@/core/ui-labels";

describe("library helpers", () => {
  it("classifies MIME types into clean gallery categories", () => {
    assert.equal(classifyAssetCategory("video/mp4"), "video");
    assert.equal(classifyAssetCategory("video/webm"), "video");
    assert.equal(classifyAssetCategory("audio/mpeg"), "audio");
    assert.equal(classifyAssetCategory("application/pdf"), "document");
    assert.equal(classifyAssetCategory("text/html"), "document");
    assert.equal(classifyAssetCategory("image/svg+xml"), "document");
    assert.equal(classifyAssetCategory("image/png"), "image");
    assert.equal(classifyAssetCategory("text/markdown"), "note");
    assert.equal(classifyAssetCategory("application/json"), "note");
    assert.equal(classifyAssetCategory("application/octet-stream"), "file");
  });

  it("builds human-readable titles instead of raw IDs", () => {
    assert.equal(
      buildFriendlyAssetTitle({
        summary: "Quarterly summary report.",
        shimVersionId: "claymation@1.0.0",
        taskName: "generate_model",
        category: "document",
      }),
      "Quarterly summary report",
    );
    assert.equal(
      buildFriendlyAssetTitle({
        summary: "art_01TEST",
        shimVersionId: "playwright@1.0.0",
        taskName: "record_url",
        category: "video",
      }),
      "Playwright · Video clip",
    );
    assert.equal(
      buildFriendlyAssetTitle({
        summary: "Delegated to muse (skill:brief)",
        shimVersionId: "delegate@1.0.0",
        taskName: "delegate_task",
        category: "note",
      }),
      "Delegate · Note",
    );
  });

  it("prepares Three.js HTML sandboxes, detects 3D content, and formats media time", () => {
    assert.equal(isHtmlMime("text/html; charset=utf-8"), true);
    assert.equal(isPdfMime("application/pdf"), true);
    assert.equal(formatMediaTime(0), "0:00");
    assert.equal(formatMediaTime(65.4), "1:05");
    assert.equal(formatMediaTime(3723), "1:02:03");

    const sample = `<!doctype html><html><head><script type="importmap">{"imports":{"three":"https://cdn.jsdelivr.net/npm/three@0.188.0/build/three.module.js","three/addons/":"https://cdn.jsdelivr.net/npm/three@0.188.0/examples/jsm/"}}</script></head><body><script type="module">import * as THREE from "three"; const r = new THREE.WebGLRenderer();</script></body></html>`;
    assert.equal(detectThreeJsHtml(sample), true);
    assert.equal(detectThreeJsHtml("<h1>Hello world</h1>"), false);

    const prepared = prepareHtmlForSandboxPreview(sample, "https://shim.amplify.app/", {
      bridgeToken: "tok_test",
    });
    assert.ok(prepared.includes("https://shim.amplify.app/vendor/three/three.module.js"));
    assert.ok(prepared.includes("https://shim.amplify.app/vendor/three/jsm/"));
    assert.ok(prepared.includes('<base href="https://shim.amplify.app/">'));
    assert.ok(prepared.includes("__shimPreviewError"));

    const relativePrepared = prepareHtmlForSandboxPreview(
      '<script src="/vendor/three/three.core.js"></script>',
      "https://shim.amplify.app",
    );
    assert.ok(relativePrepared.includes("https://shim.amplify.app/vendor/three/three.core.js"));
  });
});

describe("ui formatting, canonical companions, MCP templates & anti-slop CSS guard", () => {
  it("provides plain-English tool descriptions, duration/byte formatters, and enum labels", () => {
    const desc = friendlyShimDescription("playwright@1.0.0");
    assert.ok(!/N-API|Postgres|PEP 508|Amplify/i.test(desc));
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(540), "540 B");
    assert.equal(formatBytes(84 * 1024), "84 KB");
    assert.equal(formatBytes(1.4 * 1024 * 1024), "1.4 MB");
    assert.equal(formatDuration(4200), "4.2s");
    assert.equal(formatDuration(650), "650ms");
    assert.equal(formatFriendlyTime(null), "not yet");
    assert.equal(formatFriendlyTime(new Date().toISOString()), "Just now");
    assert.equal(friendlyStateLabel("HELD"), "Needs approval");
    assert.equal(friendlyStateLabel("COMPLETED_OK"), "Done");
    assert.equal(friendlyStateLabel("DELEGATED"), "Waiting on chat");
    assert.equal(friendlyReadinessLabel("needs_secrets"), "Needs key");
    assert.equal(friendlyReadinessLabel("ready"), "Ready");
    assert.deepEqual(detectMissingShimEnvVars("custom-tool", ["UNSET_TEST_KEY_999"]), ["UNSET_TEST_KEY_999"]);
    assert.deepEqual(detectMissingShimEnvVars("playwright", []), []);
  });

  it("includes Amazon, Muse, Gemini, AWS Quick, antigravity, and chatgpt in canonical companions and initial connection URLs", () => {
    const ids = new Set(CANONICAL_COMPANIONS.map((c) => c.id));
    assert.ok(ids.has("amazon"));
    assert.ok(ids.has("muse"));
    assert.ok(ids.has("gemini"));
    assert.ok(ids.has("quick"));
    assert.ok(ids.has("antigravity"));
    assert.ok(ids.has("chatgpt"));
    assert.ok(ids.has("claude"));

    const presetIds = new Set(INITIAL_CONNECTION_PRESETS.map((p) => p.id));
    assert.ok(presetIds.has("amazon"));
    assert.ok(presetIds.has("muse"));
    assert.ok(presetIds.has("gemini"));
    assert.ok(presetIds.has("quick"));

    const origins = INITIAL_CONNECTION_ORIGINS.join("\n");
    assert.ok(origins.includes("https://agent.meta.ai"));
    assert.ok(origins.includes("https://claude.ai"));
    assert.ok(origins.includes("https://oauth-redirect.googleusercontent.com"));
    assert.ok(origins.includes("https://oauth-redirect-sandbox.googleusercontent.com"));
    assert.ok(origins.includes("https://oauth-redirect-test.googleusercontent.com"));
    assert.ok(origins.includes("https://quick.aws.com"));
    assert.equal(INITIAL_CONNECTION_ORIGINS.length, 6);

    const builtins = [
      "playwright",
      "amplify-knowledge-base",
      "claymation",
      "polly",
      "youtube-upload",
      "bedrock",
      "cloudflare-ai",
      "openrouter",
      "delegate",
    ];
    for (const slug of builtins) {
      assert.notEqual(classifyShimCategory(slug), "custom", `Built-in shim '${slug}' must map to a named category`);
    }

    const labels = SHIM_CATEGORIES.map((c) => c.label);
    const sorted = [...labels].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(labels, sorted);
  });

  it("generates valid MCP submit_task JSON and 1-line chat prompts instead of legacy submit_job envelopes", () => {
    const mcpJson = buildMcpSubmitTaskPayload({
      shimName: "playwright",
      taskName: "record_url",
      inputs: { url: "https://example.com" },
    });
    const parsed = JSON.parse(mcpJson) as { tool: string; arguments: { shim: string; task: string } };
    assert.equal(parsed.tool, "submit_task");
    assert.equal(parsed.arguments.shim, "playwright");
    assert.equal(parsed.arguments.task, "record_url");
    assert.ok(!mcpJson.includes("submit_job"));
    assert.ok(!mcpJson.includes("protocol_version"));

    const prompt = buildChatPromptExample({
      shimName: "playwright",
      taskName: "record_url",
      inputs: { url: "https://example.com" },
    });
    assert.ok(prompt.startsWith("Use ShimShimma to run playwright.record_url"));
  });

  it("keeps app/globals.css on the warm ShimShimma palette and free of legacy or dead classes", () => {
    const css = fs.readFileSync(path.join(process.cwd(), "src", "app", "globals.css"), "utf-8").toLowerCase();
    for (const banned of [
      "#0b1020",
      "#111933",
      "#223055",
      "#38bdf8",
      "#eceff3",
      "#1d4ed8",
      ".cs-pdf-sheet",
      ".cs-photo-motif",
      ".cs-waveform",
      ".cs-share-strip",
      ".cs-maker-shell",
      ".cs-starter-card",
      ".cs-preview-md",
      ".cs-settings-layout",
      ".cs-drawer-backdrop",
    ]) {
      assert.ok(!css.includes(banned), `Unexpected legacy or dead style token '${banned}' in app/globals.css`);
    }
    assert.ok(css.includes("--paper: #f6eedb"));
    assert.ok(css.includes("--surface: #fffdf7"));
    assert.ok(css.includes("--shim-orange: #e65c24"));
    assert.ok(css.includes("--gold: #f3c94c"));
    assert.ok(css.includes("--teal: #1d9a84"));
    assert.ok(css.includes("--accent: #c94a17"));
    assert.ok(css.includes("--paper: #161311"));
    assert.ok(css.includes("--ink-3: #a69986"), "Dark mode --ink-3 must meet WCAG AA (#a69986)");
    assert.ok(css.includes("--sage-ink: #161311"), "Dark mode .cs-btn-ok must use high-contrast --sage-ink");
    assert.ok(css.includes("data-theme=\"dark\""));
  });

  it("enforces 3-workspace architecture (Runs | Shims | Settings), multi-display workbench, and UI/a11y audit fixes", () => {
    const entryPageSrc = fs.readFileSync(path.join(process.cwd(), "src", "app", "page.tsx"), "utf-8");
    const pageSrc = fs.readFileSync(path.join(process.cwd(), "src", "app", "StudioPage.tsx"), "utf-8");
    const mediaPreviewSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "app", "components", "MediaPreview.tsx"),
      "utf-8",
    );
    const signInSrc = fs.readFileSync(path.join(process.cwd(), "src", "app", "components", "SignInModal.tsx"), "utf-8");
    const shellSrc = fs.readFileSync(path.join(process.cwd(), "src", "app", "components", "StudioShell.tsx"), "utf-8");
    const deskSrc = fs.readFileSync(path.join(process.cwd(), "src", "app", "components", "HomeDesk.tsx"), "utf-8");
    const workshopSrc = fs.readFileSync(path.join(process.cwd(), "src", "app", "components", "WorkshopPanel.tsx"), "utf-8");
    const settingsSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "app", "components", "SettingsWorkspace.tsx"),
      "utf-8",
    );
    const uploadModalSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "app", "components", "workbench", "ShimZipUploadModal.tsx"),
      "utf-8",
    );
    const focusTrapSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "app", "components", "useFocusTrap.ts"),
      "utf-8",
    );
    const quickLookSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "app", "components", "AssetQuickLook.tsx"),
      "utf-8",
    );
    const assetsLibSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "app", "components", "AssetsLibrary.tsx"),
      "utf-8",
    );
    const privacySrc = fs.readFileSync(path.join(process.cwd(), "src", "app", "privacy", "page.tsx"), "utf-8");
    const boundarySrc = fs.readFileSync(
      path.join(process.cwd(), "src", "aistudio", "FirebaseErrorBoundary.tsx"),
      "utf-8",
    );

    assert.ok(pageSrc.includes("session.canEdit ? permissions.shimPermissions : []"));
    assert.ok(entryPageSrc.includes("isShimLabMode()"));
    assert.ok(entryPageSrc.includes('import("@/aistudio/LabPage")'));
    assert.ok(entryPageSrc.includes('import("@/app/StudioPage")'));
    assert.ok(!entryPageSrc.includes("StudioShell"));
    assert.ok(!mediaPreviewSrc.includes("style={{"), "MediaPreview.tsx must not contain inline style={{...}}");
    assert.equal(
      fs.existsSync(path.join(process.cwd(), "src", "app", "components", "HtmlArtifactPreview.tsx")),
      false,
      "HtmlArtifactPreview.tsx should be superseded by MediaPreview.tsx",
    );
    assert.ok(!signInSrc.includes('useState("admin")'));

    // Old SettingsDrawer and PermissionsPanel are replaced by full-page SettingsWorkspace
    assert.equal(fs.existsSync(path.join(process.cwd(), "src", "app", "components", "SettingsDrawer.tsx")), false);
    assert.equal(fs.existsSync(path.join(process.cwd(), "src", "app", "components", "PermissionsPanel.tsx")), false);
    assert.equal(fs.existsSync(path.join(process.cwd(), "src", "app", "components", "useStudioSync.ts")), true);
    assert.equal(fs.existsSync(path.join(process.cwd(), "src", "app", "components", "workbench", "ShimMakerStudio.tsx")), false);

    // 3 URL-synced workspaces + popout companion mode
    assert.ok(shellSrc.includes('export type WorkspaceTab = "runs" | "shims" | "settings"'));
    assert.ok(shellSrc.includes("<SettingsWorkspace"));
    assert.ok(shellSrc.includes("useStudioSync"));
    assert.ok(!shellSrc.includes("fontWeight: 400"), "Wordmark em weight must live in CSS, not inline style");

    // Runs workspace has inline Band B heldFeedback, compact color-coded table, ledger counters, and Outputs sub-view
    assert.ok(deskSrc.includes("heldFeedback"));
    assert.ok(deskSrc.includes("<AssetsLibrary"));
    assert.ok(deskSrc.includes("/?tab=runs&popout=1"));
    assert.ok(deskSrc.includes("cs-runs-table"));
    assert.ok(deskSrc.includes("cs-status-pill"));
    assert.ok(deskSrc.includes("cs-client-chip"));
    assert.ok(!deskSrc.includes("style={{"), "HomeDesk.tsx must not contain inline style={{...}}");

    // Multi-display Shims workbench uses ZIP export/upload with no in-UI editing
    assert.ok(workshopSrc.includes("cs-workbench"));
    assert.ok(!workshopSrc.includes("cs-drawer-backdrop"));
    assert.ok(workshopSrc.includes('role="tablist"'));
    assert.ok(workshopSrc.includes("Download ZIP"));
    assert.ok(workshopSrc.includes("Upload ZIP"));
    assert.ok(!workshopSrc.includes("Edit &amp; Build"));
    assert.ok(!workshopSrc.includes("ShimMakerStudio"));
    assert.ok(uploadModalSrc.includes("/api/shims/upload"));

    // SettingsWorkspace has two-step delete confirmation,
    // admin-only AWS Console quick links, client alias chips, and no spend/tier controls
    assert.ok(settingsSrc.includes("Confirm remove"));
    assert.ok(!settingsSrc.includes("Daily spend"));
    assert.ok(!settingsSrc.includes("updateClientTierAction"));
    assert.ok(settingsSrc.includes("formatClientAlias"));
    assert.ok(settingsSrc.includes("AWS Console &amp; Quick Links"));
    assert.ok(settingsSrc.includes("Recent runtime logs"));
    assert.ok(settingsSrc.includes("cs-url-list"));
    assert.ok(settingsSrc.includes("Redirect URLs"));
    const inputFieldsSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "app", "components", "ShimInputFields.tsx"),
      "utf-8",
    );
    assert.ok(!inputFieldsSrc.includes("style={{"), "ShimInputFields.tsx must not contain inline style={{...}}");
    assert.ok(shellSrc.includes("Amplify ↗"), "StudioShell header should include direct Amplify link");
    assert.ok(pageSrc.includes("session.canEdit && runtimeMode === \"amplify\" ? buildAdminCloudConsoleData() : null"));
    assert.ok(pageSrc.includes("session.canEdit ? getRecentLogEvents({ limit: 40 }) : []"));

    // Focus trap stabilized via ref
    assert.ok(focusTrapSrc.includes("onCloseRef"));
    assert.ok(!focusTrapSrc.includes(", onClose]"));

    // AssetQuickLook media-safe keyboard arrows & fallback preview; modal-safe '/' search in AssetsLibrary
    assert.ok(quickLookSrc.includes("cs-preview-fallback"));
    assert.ok(quickLookSrc.includes('"VIDEO"'));
    assert.ok(assetsLibSrc.includes('aria-modal="true"'));

    // Zero inline style sprawl in playgrounds, auth forms, privacy, and error boundary
    for (const file of ["PlaywrightPlayground.tsx"]) {
      const src = fs.readFileSync(path.join(process.cwd(), "src", "app", "components", "workbench", file), "utf-8");
      assert.ok(!src.includes("style={{"), `${file} must not contain inline style={{...}}`);
    }
    for (const file of ["SignInModal.tsx", "OperatorAuthForm.tsx"]) {
      const src = fs.readFileSync(path.join(process.cwd(), "src", "app", "components", file), "utf-8");
      assert.ok(!src.includes("style={{"), `${file} must not contain inline style={{...}}`);
    }
    const connLoginSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "app", "connector", "login", "ConnectorLoginClient.tsx"),
      "utf-8",
    );
    assert.ok(!connLoginSrc.includes("style={{"), "ConnectorLoginClient.tsx must not contain inline style={{...}}");
    assert.ok(!privacySrc.includes("style={{"), "app/privacy/page.tsx must not contain inline styles");
    assert.ok(!privacySrc.includes("(`/api/mcp`)"), "app/privacy/page.tsx must use <code> instead of raw backticks");
    assert.ok(!boundarySrc.includes("style={{"), "FirebaseErrorBoundary must not contain inline styles");

    const combinedUi = [pageSrc, shellSrc, deskSrc, workshopSrc, settingsSrc].join("\n");
    for (const stale of [
      "Paper & Ink Studio",
      "Your desk",
      "Saved Archive",
      "Studio Tools",
      "submit_job",
      "Copy MCP",
      "MCP Studio",
      "MCP Tool Catalog",
      "MCP off",
    ]) {
      assert.ok(!combinedUi.includes(stale), `Stale UI copy or protocol jargon '${stale}' should be removed`);
    }
  });

  it("keeps open-source files free of personal emails, Google Drive linkage, and legacy nicknames", () => {
    const privacy = fs.readFileSync(path.join(process.cwd(), "src", "app", "privacy", "page.tsx"), "utf-8");
    const mw = fs.readFileSync(path.join(process.cwd(), "src", "middleware.ts"), "utf-8");
    assert.ok(!/@gmail\.com/i.test(privacy), "app/privacy/page.tsx must not hardcode a personal email");
    assert.ok(!/google drive|drive\.file/i.test(privacy), "app/privacy/page.tsx must not reference Google Drive");
    assert.ok(!mw.includes("#0b1020"), "middleware.ts must not use legacy dark-navy palette");
    assert.ok(mw.includes('Basic realm="ShimShimma"'), "middleware.ts Basic Auth realm must match artifact route");
  });
});
