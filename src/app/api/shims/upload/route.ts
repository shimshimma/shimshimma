// app/api/shims/upload/route.ts
// Accepts a .zip archive containing shim.json (and optional .mjs/.js entrypoint for amplify_js),
// validates it against schema/security policies, and creates or updates the shim version.
import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { errorResponse } from "@/core/http";
import {
  precheckJsShimSource,
  validateShimNetworkPolicy,
  validateShimSecretsPolicy,
} from "@/runtime/js-runner";
import { isOperatorPasswordAuthEnabled, isRequestOperatorAuthorized } from "@/core/operator-auth";
import { isMcpOAuthEnabled } from "@/mcp/auth";
import type { ShimManifestLike } from "@/runtime/hash";
import {
  ShimLifecycleError,
  updateShimVersion,
  upsertShimVersion,
} from "@/runtime/lifecycle";
import { isPythonShimEntrypoint, validatePythonPackages } from "@/runtime/python-runner";
import { loadInstalledShims } from "@/runtime/store";
import {
  MAX_SHIM_ZIP_BYTES,
  ShimZipError,
  parseShimZipPackage,
} from "@/runtime/zip";
import { UploadShimManifestSchema } from "@/core/zod-schemas";

export const dynamic = "force-dynamic";

function isSameOriginIfPresent(request: Request): boolean {
  const originHeader = request.headers.get("origin");
  if (!originHeader) return true;
  const hostHeader =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    request.headers.get("host")?.trim();
  if (!hostHeader) return true;
  try {
    const originHost = new URL(originHeader).host.toLowerCase();
    return originHost === hostHeader.toLowerCase();
  } catch {
    return false;
  }
}

export async function POST(request: Request) {
  try {
    if (!isMcpOAuthEnabled()) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Shim uploads are disabled when OAuth is off. Create from a server template or manage shims directly at the DB & S3 level via ./setup.sh (create-shim, install-shim, clone-shim).",
        },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    }
    if (!isSameOriginIfPresent(request)) {
      return NextResponse.json(
        { ok: false, error: "Cross-origin upload rejected." },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    }

    if (!isRequestOperatorAuthorized(request)) {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      };
      if (isOperatorPasswordAuthEnabled()) {
        headers["WWW-Authenticate"] = 'Basic realm="ShimShimma", charset="UTF-8"';
      }
      return new NextResponse(
        JSON.stringify({ ok: false, error: "Sign in required to upload shims." }),
        { status: 401, headers },
      );
    }

    const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
    const isMultipart = contentType.includes("multipart/form-data");
    const declaredLength = Number(request.headers.get("content-length") ?? "");
    const maxBodyBytes = MAX_SHIM_ZIP_BYTES + (isMultipart ? 64 * 1024 : 0);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      return NextResponse.json(
        {
          ok: false,
          error: `ZIP upload is too large. Maximum is ${Math.floor(MAX_SHIM_ZIP_BYTES / 1024)} KB.`,
        },
        { status: 413, headers: { "Cache-Control": "no-store" } },
      );
    }
    let zipBytes: Buffer;

    if (isMultipart) {
      const form = await request.formData();
      const file = form.get("file");
      if (!file || typeof file === "string") {
        return NextResponse.json(
          { ok: false, error: "Please attach a .zip file in the 'file' field." },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
      if (file.size > MAX_SHIM_ZIP_BYTES) {
        return NextResponse.json(
          {
            ok: false,
            error: `ZIP file is too large (${Math.ceil(file.size / 1024)} KB). Maximum is ${Math.floor(MAX_SHIM_ZIP_BYTES / 1024)} KB.`,
          },
          { status: 413, headers: { "Cache-Control": "no-store" } },
        );
      }
      zipBytes = Buffer.from(await file.arrayBuffer());
    } else {
      const raw = await request.arrayBuffer();
      if (raw.byteLength > MAX_SHIM_ZIP_BYTES) {
        return NextResponse.json(
          {
            ok: false,
            error: `ZIP file is too large (${Math.ceil(raw.byteLength / 1024)} KB). Maximum is ${Math.floor(MAX_SHIM_ZIP_BYTES / 1024)} KB.`,
          },
          { status: 413, headers: { "Cache-Control": "no-store" } },
        );
      }
      zipBytes = Buffer.from(raw);
    }

    const pkg = parseShimZipPackage(zipBytes);

    const parsedManifest = UploadShimManifestSchema.safeParse(pkg.manifest);
    if (!parsedManifest.success) {
      const issue = parsedManifest.error.issues[0];
      return NextResponse.json(
        {
          ok: false,
          error: `Invalid shim.json (${issue?.path.join(".") || "manifest"}): ${issue?.message ?? "validation failed"}`,
        },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }

    const manifest = parsedManifest.data as Record<string, unknown> & ShimManifestLike;
    const runtime = String(manifest.runtime ?? "amplify_js");

    if (runtime === "python_venv") {
      if (!pkg.entrypoint || !isPythonShimEntrypoint(pkg.entrypoint) || !pkg.sourceCode) {
        return NextResponse.json(
          { ok: false, error: "Python shims require a .py entrypoint file (such as main.py)." },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
      const pkgCheck = validatePythonPackages((manifest as Record<string, unknown>).packages);
      if (!pkgCheck.valid) {
        return NextResponse.json(
          { ok: false, error: `Disallowed Python package(s): ${pkgCheck.invalid.join(", ")}` },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
      const secPolicyPy = validateShimSecretsPolicy(manifest.secrets);
      const netPolicyPy = validateShimNetworkPolicy(manifest.network);
      if (!secPolicyPy.valid || !netPolicyPy.valid) {
        const issues = [
          ...secPolicyPy.deniedSecrets,
          ...secPolicyPy.invalidNames,
          ...netPolicyPy.blockedHosts,
          ...netPolicyPy.invalidEntries,
        ];
        return NextResponse.json(
          { ok: false, error: `Policy check failed: ${issues.join(", ")}` },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
    }

    if (runtime === "amplify_js") {
      if (!pkg.entrypoint || !pkg.sourceCode) {
        return NextResponse.json(
          { ok: false, error: "JS shims require an entrypoint file (such as index.mjs)." },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
      const secPolicy = validateShimSecretsPolicy(manifest.secrets);
      const netPolicy = validateShimNetworkPolicy(manifest.network);
      if (!secPolicy.valid || !netPolicy.valid) {
        const issues = [
          ...secPolicy.deniedSecrets,
          ...secPolicy.invalidNames,
          ...netPolicy.blockedHosts,
          ...netPolicy.invalidEntries,
        ];
        return NextResponse.json(
          { ok: false, error: `Policy check failed: ${issues.join(", ")}` },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
      const precheck = precheckJsShimSource(pkg.sourceCode, pkg.entrypoint);
      if (!precheck.ok) {
        return NextResponse.json(
          { ok: false, error: precheck.errors.join(" ") },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
    }

    const shimVersionId = `${String(manifest.name).trim()}@${String(manifest.version).trim()}`;
    const installedShims = await loadInstalledShims({ includeUnpublished: true });
    const existing =
      installedShims.find((s) => s.shim_version_id === shimVersionId) ??
      installedShims.find((s) => s.shim_name === String(manifest.name).trim());

    if (existing) {
      const updated = await updateShimVersion({
        tenantId: "default",
        shimVersionId: existing.shim_version_id,
        manifest,
        entrypoint: pkg.entrypoint ?? undefined,
        sourceCode: pkg.sourceCode ?? undefined,
        updatedBy: "zip_upload",
        reason: "Uploaded ZIP package",
      });
      revalidatePath("/");
      const missing = updated.secrets_audit.missing_in_amplify;
      return NextResponse.json(
        {
          ok: true,
          mode: "updated",
          shimVersionId: updated.shim_version_id,
          version: updated.version,
          revision: updated.revision,
          category: updated.category,
          categoryLabel: updated.category_label,
          changeDetected: updated.change_detected,
          readinessState: updated.readiness.state,
          missingSecrets: missing.length > 0 ? missing : undefined,
          message: updated.change_detected
            ? `Updated ${updated.shim_version_id} → rev ${updated.revision} (${updated.diff.summary}).`
            : `${updated.shim_version_id} matches the installed revision (rev ${updated.revision}).`,
          files: pkg.files,
        },
        { status: 200, headers: { "Cache-Control": "no-store" } },
      );
    }

    const created = await upsertShimVersion({
      tenantId: "default",
      manifest,
      entrypoint: pkg.entrypoint ?? undefined,
      sourceCode: pkg.sourceCode ?? undefined,
      uploadedBy: "zip_upload",
      reason: "Uploaded ZIP package",
      requireReady: runtime === "amplify_js" || runtime === "python_venv",
    });
    revalidatePath("/");
    const missing = created.secrets_audit.missing_in_amplify;
    return NextResponse.json(
      {
        ok: true,
        mode: "created",
        shimVersionId: created.shim_version_id,
        version: created.version,
        revision: created.revision,
        category: created.category,
        categoryLabel: created.category_label,
        changeDetected: created.change_detected,
        readinessState: created.readiness.state,
        missingSecrets: missing.length > 0 ? missing : undefined,
        message: `Uploaded ${created.shim_version_id} (rev ${created.revision}, readiness: ${created.readiness.state}).`,
        files: pkg.files,
      },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    if (err instanceof ShimZipError) {
      return NextResponse.json(
        { ok: false, error: err.message },
        { status: err.status, headers: { "Cache-Control": "no-store" } },
      );
    }
    if (err instanceof ShimLifecycleError) {
      return NextResponse.json(
        { ok: false, error: err.message },
        { status: err.httpStatus, headers: { "Cache-Control": "no-store" } },
      );
    }
    return errorResponse(err);
  }
}
