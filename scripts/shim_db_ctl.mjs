#!/usr/bin/env node
// scripts/shim_db_ctl.mjs
// Direct PostgreSQL + Amazon S3 shim management CLI invoked by `./setup.sh`.
// Bypasses HTTP upload endpoints completely so OAuth-off deployments can stay
// upload-locked while operators manage shims directly at the DB & S3 level.
//
// Usage (via node --import ./tests/support/register-ts.mjs scripts/shim_db_ctl.mjs):
//   create-shim  <name> [--template js|python] [--version 1.0.0] [--description "..."]
//   install-shim <dir-or-zip> [--as-name <name>] [--as-version <ver>] [--reason "..."]
//   clone-shim   <shim[@version]> --from <https://source> [--source-token <tok>] [--as-name <name>] [--as-version <ver>]
import fs from "node:fs";
import path from "node:path";
import { pool } from "@/aws/db";
import { cleanupExpiredRuns } from "@/core/housekeeping";
import { updateShimVersion, upsertShimVersion } from "@/runtime/lifecycle";
import { loadInstalledShims } from "@/runtime/store";
import { parseShimZipPackage } from "@/runtime/zip";
import { UploadShimManifestSchema } from "@/core/zod-schemas";

function fail(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = "true";
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function loadPackageFromPath(targetPath) {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    fail(`Path not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    const bytes = fs.readFileSync(resolved);
    return parseShimZipPackage(bytes);
  }
  if (!stat.isDirectory()) {
    fail(`Expected a shim directory or .zip file: ${resolved}`);
  }
  const manifestPath = path.join(resolved, "shim.json");
  if (!fs.existsSync(manifestPath)) {
    fail(`Missing shim.json inside directory: ${resolved}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  const runtime = String(manifest.runtime ?? "amplify_js");
  let entrypoint = null;
  let sourceCode = null;
  const candidates =
    runtime === "python_venv"
      ? ["main.py", "index.py", "shim.py"]
      : ["index.mjs", "index.js", "main.mjs", "main.js"];
  for (const cand of candidates) {
    const fp = path.join(resolved, cand);
    if (fs.existsSync(fp)) {
      entrypoint = cand;
      sourceCode = fs.readFileSync(fp, "utf-8");
      break;
    }
  }
  if (!entrypoint) {
    const entries = fs.readdirSync(resolved);
    const ext = runtime === "python_venv" ? ".py" : ".mjs";
    const found = entries.find((e) => e.endsWith(ext) || (runtime !== "python_venv" && e.endsWith(".js")));
    if (found) {
      entrypoint = found;
      sourceCode = fs.readFileSync(path.join(resolved, found), "utf-8");
    }
  }
  return { manifest, entrypoint, sourceCode };
}

async function installManifestAndCode({ manifest, entrypoint, sourceCode, asName, asVersion, actor, reason }) {
  const nextManifest = {
    ...manifest,
    ...(asName ? { name: asName.trim().toLowerCase() } : {}),
    ...(asVersion ? { version: asVersion.trim() } : {}),
  };
  const parsed = UploadShimManifestSchema.safeParse(nextManifest);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    fail(`Invalid shim.json (${issue?.path.join(".") || "manifest"}): ${issue?.message ?? "validation failed"}`);
  }
  const validManifest = parsed.data;
  const shimName = String(validManifest.name).trim();
  const version = String(validManifest.version).trim();
  const shimVersionId = `${shimName}@${version}`;

  const installed = await loadInstalledShims({ includeUnpublished: true });
  const existing =
    installed.find((s) => s.shim_version_id === shimVersionId) ??
    installed.find((s) => s.shim_name === shimName);

  const saved = existing
    ? await updateShimVersion({
        tenantId: "default",
        shimVersionId: existing.shim_version_id,
        manifest: validManifest,
        entrypoint: entrypoint ?? undefined,
        sourceCode: sourceCode ?? undefined,
        updatedBy: actor,
        reason,
      })
    : await upsertShimVersion({
        tenantId: "default",
        manifest: validManifest,
        entrypoint: entrypoint ?? undefined,
        sourceCode: sourceCode ?? undefined,
        uploadedBy: actor,
        reason,
        requireReady: false,
      });

  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: existing ? "updated" : "created",
        shim_version_id: saved.shim_version_id,
        version: saved.version,
        revision: saved.revision,
        category: saved.category,
        category_label: saved.category_label,
        readiness: saved.readiness.state,
        s3_backup_key: saved.s3_backup_key,
        diff_summary: saved.diff.summary,
      },
      null,
      2,
    ),
  );
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseFlags(rest);

  try {
    if (cmd === "cleanup-runs") {
      const days = flags.days ? Number(flags.days) : 3;
      const summary = await cleanupExpiredRuns({ tenantId: "default", retentionDays: days });
      console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
      return;
    }

    if (cmd === "install-shim") {
      const target = positional[0];
      if (!target) fail("Usage: install-shim <dir-or-zip> [--as-name <name>] [--as-version <ver>]");
      const pkg = loadPackageFromPath(target);
      await installManifestAndCode({
        ...pkg,
        asName: flags["as-name"],
        asVersion: flags["as-version"],
        actor: "setup_cli_install",
        reason: flags.reason ?? `Installed directly to DB + S3 from ${path.basename(target)}`,
      });
      return;
    }

    if (cmd === "clone-shim") {
      const shimRef = positional[0];
      const rawFrom = (flags.from ?? "").trim().replace(/\/+$/, "");
      const fromOrigin =
        rawFrom && !/^https?:\/\//i.test(rawFrom) && /^[a-z0-9][a-z0-9-]{1,62}$/i.test(rawFrom)
          ? `https://${rawFrom.toLowerCase()}.amplify.app`
          : rawFrom;
      if (!shimRef || !fromOrigin) {
        fail("Usage: clone-shim <shim[@version]> --from <https://source> [--source-token <tok>] [--as-name <name>] [--as-version <ver>]");
      }
      const downloadUrl = `${fromOrigin}/api/shims/${encodeURIComponent(shimRef)}/download`;
      const headers = {};
      const token = (flags["source-token"] ?? process.env.SHIM_SOURCE_TOKEN ?? "").trim();
      if (token) {
        headers.Authorization = token.startsWith("Bearer ") || token.startsWith("Basic ") ? token : `Bearer ${token}`;
      }
      const resp = await fetch(downloadUrl, { method: "GET", headers });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        fail(`Failed to download '${shimRef}' from ${fromOrigin} (HTTP ${resp.status}): ${errText.slice(0, 200)}`);
      }
      const zipBytes = Buffer.from(await resp.arrayBuffer());
      const pkg = parseShimZipPackage(zipBytes);
      await installManifestAndCode({
        ...pkg,
        asName: flags["as-name"],
        asVersion: flags["as-version"],
        actor: "setup_cli_clone",
        reason: `Cloned '${shimRef}' from ${fromOrigin} directly into DB + S3`,
      });
      return;
    }

    fail(`Unknown command '${cmd ?? ""}'. Expected: install-shim, clone-shim, or cleanup-runs.`);
  } finally {
    await pool.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
