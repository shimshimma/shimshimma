// src/aistudio/lab.ts
// Zero-DB, disk-backed Shim Lab runtime for Google AI Studio Build.
// Reads `shims/<slug>/{shim.json,index.mjs}` directly from disk, runs `ready(ctx)`
// and `run(input, ctx)` inside the hardened node:vm sandbox, and exports portable ZIPs.
// ZERO imports from @/aws/db, @/aws/s3, or @/aistudio/store.
import fs from "node:fs";
import path from "node:path";
import { UploadShimManifestSchema } from "@/core/zod-schemas";
import { isValidEntrypointFilename } from "@/runtime/format-spec";
import {
  precheckJsShimSource,
  runJsShimInAmplify,
  runJsShimReadyCheck,
  validateShimNetworkPolicy,
  validateShimSecretsPolicy,
  type JsShimOutputItem,
} from "@/runtime/js-runner";
import { validateTaskInputs } from "@/runtime/schema-validator";
import { buildShimExportZip } from "@/runtime/zip";

export const LAB_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PREFERRED_ENTRYPOINTS = ["index.mjs", "shim.mjs", "index.js", "shim.js"] as const;
const BUILTIN_LAB_SLUGS = new Set(["claymation", "template"]);

export interface LabShimTask {
  name: string;
  description: string;
  whenToUse: string;
  exampleInputs: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
  hasImageDataUrl: boolean;
}

export interface LabShimReadiness {
  compiled: boolean;
  hasReadyHook: boolean;
  hasRunExport: boolean;
  readyHookPassed: boolean;
  summary: string;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
  logs: string[];
  error?: string;
}

export interface LabShimEntry {
  slug: string;
  shimVersionId: string;
  name: string;
  version: string;
  description: string;
  entrypoint: string | null;
  isCustom: boolean;
  smokeTask: string | null;
  network: string[];
  secrets: string[];
  missingSecrets: string[];
  tasks: LabShimTask[];
  manifestText: string;
  sourceCode: string;
  readiness: LabShimReadiness;
  errors: string[];
}

export interface LabRunOutput {
  name: string;
  mimeType: string;
  textContent?: string;
  dataBase64?: string;
  byteSize: number;
}

export interface LabRunResult {
  ok: boolean;
  status: "succeeded" | "failed";
  summary: string;
  durationMs: number;
  outputs: LabRunOutput[];
  logs: string[];
  metrics: Record<string, unknown>;
  error?: string;
}

function shimsRootDir(): string {
  return path.join(process.cwd(), "shims");
}

function resolveShimDir(slug: string): string | null {
  const clean = slug.trim().toLowerCase();
  if (!LAB_SLUG_RE.test(clean)) return null;
  const root = shimsRootDir();
  const dir = path.resolve(root, clean);
  if (path.dirname(dir) !== path.resolve(root)) return null;
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
  return dir;
}

function findEntrypointFile(shimDir: string): string | null {
  const files = fs.readdirSync(shimDir);
  for (const preferred of PREFERRED_ENTRYPOINTS) {
    if (files.includes(preferred)) return preferred;
  }
  const candidates = files
    .filter((f) => isValidEntrypointFilename(f))
    .sort((a, b) => a.localeCompare(b));
  return candidates[0] ?? null;
}

function extractTasks(manifest: Record<string, unknown>): LabShimTask[] {
  const rawTasks = Array.isArray(manifest.tasks) ? manifest.tasks : [];
  const tasks: LabShimTask[] = [];
  for (const item of rawTasks) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const t = item as Record<string, unknown>;
    const name = typeof t.name === "string" ? t.name.trim() : "";
    if (!name) continue;
    const exampleInputs: Record<string, unknown> = {};
    if (Array.isArray(t.example_inputs)) {
      for (const ex of t.example_inputs) {
        if (ex && typeof ex === "object" && !Array.isArray(ex)) {
          const rec = ex as Record<string, unknown>;
          if (typeof rec.name === "string" && "value" in rec) {
            exampleInputs[rec.name] = rec.value;
          }
        }
      }
    }
    const inputSchema =
      t.input_schema && typeof t.input_schema === "object" && !Array.isArray(t.input_schema)
        ? (t.input_schema as Record<string, unknown>)
        : {};
    const props =
      inputSchema.properties && typeof inputSchema.properties === "object" && !Array.isArray(inputSchema.properties)
        ? (inputSchema.properties as Record<string, unknown>)
        : {};
    tasks.push({
      name,
      description: typeof t.description === "string" ? t.description : "",
      whenToUse: typeof t.when_to_use === "string" ? t.when_to_use : "",
      exampleInputs,
      inputSchema,
      hasImageDataUrl: "image_data_url" in props,
    });
  }
  return tasks;
}

function inferMimeType(name: string, declared?: string): string {
  if (declared && declared.trim()) return declared.trim();
  const low = name.toLowerCase();
  if (low.endsWith(".html") || low.endsWith(".htm")) return "text/html";
  if (low.endsWith(".svg")) return "image/svg+xml";
  if (low.endsWith(".png")) return "image/png";
  if (low.endsWith(".jpg") || low.endsWith(".jpeg")) return "image/jpeg";
  if (low.endsWith(".webp")) return "image/webp";
  if (low.endsWith(".gif")) return "image/gif";
  if (low.endsWith(".mp3")) return "audio/mpeg";
  if (low.endsWith(".wav")) return "audio/wav";
  if (low.endsWith(".ogg")) return "audio/ogg";
  if (low.endsWith(".mp4")) return "video/mp4";
  if (low.endsWith(".webm")) return "video/webm";
  if (low.endsWith(".md")) return "text/markdown";
  if (low.endsWith(".json")) return "application/json";
  if (low.endsWith(".csv")) return "text/csv";
  if (low.endsWith(".mjs") || low.endsWith(".js")) return "text/javascript";
  return "text/plain";
}

function normalizeLabOutput(item: JsShimOutputItem): LabRunOutput {
  const mimeType = inferMimeType(item.name, item.mime_type);
  if (typeof item.data_base64 === "string" && item.data_base64.length > 0) {
    const byteSize = Buffer.byteLength(item.data_base64, "base64");
    return {
      name: item.name,
      mimeType,
      dataBase64: item.data_base64,
      byteSize,
    };
  }
  const textContent =
    typeof item.inline_value === "string"
      ? item.inline_value
      : JSON.stringify(item.inline_value ?? null, null, 2);
  return {
    name: item.name,
    mimeType,
    textContent,
    byteSize: Buffer.byteLength(textContent, "utf-8"),
  };
}

function sortLabShims(entries: LabShimEntry[]): LabShimEntry[] {
  const rank = (slug: string): number => {
    if (!BUILTIN_LAB_SLUGS.has(slug)) return 0;
    if (slug === "claymation") return 1;
    return 2;
  };
  return [...entries].sort((a, b) => {
    const diff = rank(a.slug) - rank(b.slug);
    return diff !== 0 ? diff : a.slug.localeCompare(b.slug);
  });
}

async function inspectLabShimDir(slug: string, shimDir: string): Promise<LabShimEntry | null> {
  const manifestPath = path.join(shimDir, "shim.json");
  if (!fs.existsSync(manifestPath)) return null;

  const entrypoint = findEntrypointFile(shimDir);
  const manifestText = fs.readFileSync(manifestPath, "utf-8");
  const sourceCode = entrypoint ? fs.readFileSync(path.join(shimDir, entrypoint), "utf-8") : "";

  let rawManifest: Record<string, unknown> | null = null;
  const errors: string[] = [];
  try {
    const parsed = JSON.parse(manifestText) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      rawManifest = parsed as Record<string, unknown>;
    } else {
      errors.push("shim.json must contain a JSON object.");
    }
  } catch (err) {
    errors.push(`Invalid JSON in shim.json: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Only list amplify_js shims (or directories that contain a JS entrypoint)
  const runtime = typeof rawManifest?.runtime === "string" ? rawManifest.runtime : "";
  if (rawManifest && runtime !== "amplify_js" && !entrypoint) {
    return null;
  }

  let validatedManifest: Record<string, unknown> = rawManifest ?? {};
  if (rawManifest) {
    const schemaCheck = UploadShimManifestSchema.safeParse(rawManifest);
    if (!schemaCheck.success) {
      const issue = schemaCheck.error.issues[0];
      errors.push(
        `Invalid shim.json (${issue?.path.join(".") || "root"}): ${issue?.message ?? "schema check failed"}`,
      );
    } else {
      validatedManifest = schemaCheck.data as Record<string, unknown>;
    }
  }

  const name =
    typeof validatedManifest.name === "string" && validatedManifest.name.trim()
      ? validatedManifest.name.trim()
      : slug;
  const version =
    typeof validatedManifest.version === "string" && validatedManifest.version.trim()
      ? validatedManifest.version.trim()
      : "1.0.0";
  const description =
    typeof validatedManifest.description === "string" ? validatedManifest.description.trim() : "";
  const network = Array.isArray(validatedManifest.network)
    ? validatedManifest.network.filter((n): n is string => typeof n === "string")
    : [];
  const secrets = Array.isArray(validatedManifest.secrets)
    ? validatedManifest.secrets.filter((s): s is string => typeof s === "string")
    : [];
  const smokeTask =
    validatedManifest.readiness &&
    typeof validatedManifest.readiness === "object" &&
    !Array.isArray(validatedManifest.readiness) &&
    typeof (validatedManifest.readiness as Record<string, unknown>).smoke_task === "string"
      ? ((validatedManifest.readiness as Record<string, unknown>).smoke_task as string)
      : null;

  const secretPolicy = validateShimSecretsPolicy(secrets);
  if (!secretPolicy.valid) {
    if (secretPolicy.deniedSecrets.length > 0) {
      errors.push(`Disallowed secret(s) declared: ${secretPolicy.deniedSecrets.join(", ")}`);
    }
    if (secretPolicy.invalidNames.length > 0) {
      errors.push(`Invalid secret name(s): ${secretPolicy.invalidNames.join(", ")}`);
    }
  }
  const deniedSet = new Set(secretPolicy.deniedSecrets);
  const missingSecrets = secrets.filter(
    (secretName) => !deniedSet.has(secretName) && !process.env[secretName]?.trim(),
  );

  const networkPolicy = validateShimNetworkPolicy(network);
  if (!networkPolicy.valid) {
    if (networkPolicy.blockedHosts.length > 0) {
      errors.push(`Blocked network host(s): ${networkPolicy.blockedHosts.join(", ")}`);
    }
    if (networkPolicy.invalidEntries.length > 0) {
      errors.push(`Invalid network entries: ${networkPolicy.invalidEntries.join(", ")}`);
    }
  }

  let readiness: LabShimReadiness;
  if (!entrypoint) {
    errors.push("Missing JS entrypoint file (add index.mjs alongside shim.json).");
    readiness = {
      compiled: false,
      hasReadyHook: false,
      hasRunExport: false,
      readyHookPassed: false,
      summary: "Missing index.mjs",
      checks: [],
      logs: [],
      error: "Missing JS entrypoint file (add index.mjs alongside shim.json).",
    };
  } else {
    const readyRes = await runJsShimReadyCheck({
      shimVersionId: `${name}@${version}`,
      sourceCode,
      entrypoint,
      manifest: validatedManifest,
      timeoutMs: 3_000,
    });
    if (readyRes.error) {
      errors.push(readyRes.error);
    }
    readiness = {
      compiled: readyRes.compiled,
      hasReadyHook: readyRes.hasReadyHook,
      hasRunExport: readyRes.hasRunExport,
      readyHookPassed: readyRes.readyHookPassed,
      summary:
        readyRes.readySummary ??
        (readyRes.readyHookPassed ? "Ready" : readyRes.error ?? "Not ready"),
      checks: readyRes.readyChecks,
      logs: readyRes.logs,
      ...(readyRes.error ? { error: readyRes.error } : {}),
    };
  }

  return {
    slug,
    shimVersionId: `${name}@${version}`,
    name,
    version,
    description,
    entrypoint,
    isCustom: !BUILTIN_LAB_SLUGS.has(slug),
    smokeTask,
    network,
    secrets,
    missingSecrets,
    tasks: extractTasks(validatedManifest),
    manifestText,
    sourceCode,
    readiness,
    errors,
  };
}

export async function loadLabShimsFromDisk(): Promise<LabShimEntry[]> {
  const root = shimsRootDir();
  if (!fs.existsSync(root)) return [];
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && LAB_SLUG_RE.test(d.name))
    .map((d) => d.name)
    .sort();

  const entries: LabShimEntry[] = [];
  for (const slug of dirs) {
    const shimDir = resolveShimDir(slug);
    if (!shimDir) continue;
    const entry = await inspectLabShimDir(slug, shimDir);
    if (entry) entries.push(entry);
  }
  return sortLabShims(entries);
}

export async function runLabShimFromDisk(args: {
  slug: string;
  task: string;
  params: Record<string, unknown>;
}): Promise<LabRunResult> {
  const started = Date.now();
  const shimDir = resolveShimDir(args.slug);
  if (!shimDir) {
    return {
      ok: false,
      status: "failed",
      summary: `Shim '${args.slug}' not found in shims/.`,
      durationMs: Date.now() - started,
      outputs: [],
      logs: [],
      metrics: {},
      error: `Invalid or missing shim slug: ${args.slug}`,
    };
  }

  const manifestPath = path.join(shimDir, "shim.json");
  const entrypoint = findEntrypointFile(shimDir);
  if (!fs.existsSync(manifestPath) || !entrypoint) {
    return {
      ok: false,
      status: "failed",
      summary: `Shim '${args.slug}' is missing shim.json or index.mjs.`,
      durationMs: Date.now() - started,
      outputs: [],
      logs: [],
      metrics: {},
      error: "Both shim.json and an entrypoint (.mjs/.js) file are required.",
    };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch (err) {
    return {
      ok: false,
      status: "failed",
      summary: "Invalid JSON in shim.json.",
      durationMs: Date.now() - started,
      outputs: [],
      logs: [],
      metrics: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const parsedManifest = UploadShimManifestSchema.safeParse(parsedRaw);
  if (!parsedManifest.success) {
    const issue = parsedManifest.error.issues[0];
    const msg = `Invalid shim.json (${issue?.path.join(".") || "root"}): ${issue?.message ?? "validation failed"}`;
    return {
      ok: false,
      status: "failed",
      summary: msg,
      durationMs: Date.now() - started,
      outputs: [],
      logs: [],
      metrics: {},
      error: msg,
    };
  }

  const manifest = parsedManifest.data as Record<string, unknown>;
  const secPolicy = validateShimSecretsPolicy(manifest.secrets);
  const netPolicy = validateShimNetworkPolicy(manifest.network);
  if (!secPolicy.valid || !netPolicy.valid) {
    const issues = [
      ...secPolicy.deniedSecrets,
      ...secPolicy.invalidNames,
      ...netPolicy.blockedHosts,
      ...netPolicy.invalidEntries,
    ];
    const msg = `Policy check failed: ${issues.join(", ")}`;
    return {
      ok: false,
      status: "failed",
      summary: msg,
      durationMs: Date.now() - started,
      outputs: [],
      logs: [],
      metrics: {},
      error: msg,
    };
  }

  const sourceCode = fs.readFileSync(path.join(shimDir, entrypoint), "utf-8");
  const precheck = precheckJsShimSource(sourceCode, entrypoint);
  if (!precheck.ok) {
    const msg = precheck.errors.join(" ");
    return {
      ok: false,
      status: "failed",
      summary: precheck.errors[0] ?? "Precheck failed.",
      durationMs: Date.now() - started,
      outputs: [],
      logs: [],
      metrics: {},
      error: msg,
    };
  }

  const tasks = extractTasks(manifest);
  const taskDef = tasks.find((t) => t.name === args.task);
  if (!taskDef) {
    const valid = tasks.map((t) => t.name).join(", ") || "none";
    const msg = `Unknown task '${args.task}'. Declared tasks: ${valid}.`;
    return {
      ok: false,
      status: "failed",
      summary: msg,
      durationMs: Date.now() - started,
      outputs: [],
      logs: [],
      metrics: {},
      error: msg,
    };
  }

  const schemaCheck = validateTaskInputs(taskDef.inputSchema, args.params);
  if (!schemaCheck.ok) {
    return {
      ok: false,
      status: "failed",
      summary: schemaCheck.message,
      durationMs: Date.now() - started,
      outputs: [],
      logs: [],
      metrics: {},
      error: `${schemaCheck.field_path ? `${schemaCheck.field_path}: ` : ""}${schemaCheck.message}`,
    };
  }

  const res = await runJsShimInAmplify({
    sourceCode,
    entrypoint,
    manifest,
    task: args.task,
    params: schemaCheck.value,
    timeoutMs: 30_000,
  });

  return {
    ok: res.status === "succeeded",
    status: res.status,
    summary: res.summary,
    durationMs: Date.now() - started,
    outputs: res.outputs.map(normalizeLabOutput),
    logs: res.logs,
    metrics: res.metrics,
    ...(res.error ? { error: res.error } : {}),
  };
}

export function buildLabShimZipFromDisk(slug: string): {
  filename: string;
  bytes: Buffer;
  shimVersionId: string;
} {
  const shimDir = resolveShimDir(slug);
  if (!shimDir) {
    throw new Error(`Invalid or missing shim '${slug}'.`);
  }
  const manifestPath = path.join(shimDir, "shim.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing shims/${slug}/shim.json.`);
  }
  const entrypoint = findEntrypointFile(shimDir);
  if (!entrypoint) {
    throw new Error(`Missing JS entrypoint in shims/${slug}/. Add index.mjs before downloading.`);
  }
  const manifestObj = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
  const shimName =
    typeof manifestObj.name === "string" && manifestObj.name.trim()
      ? manifestObj.name.trim()
      : slug;
  const version =
    typeof manifestObj.version === "string" && manifestObj.version.trim()
      ? manifestObj.version.trim()
      : "1.0.0";
  const runtime =
    typeof manifestObj.runtime === "string" ? manifestObj.runtime : "amplify_js";
  const sourceCode = fs.readFileSync(path.join(shimDir, entrypoint), "utf-8");

  const { filename, bytes } = buildShimExportZip({
    shimVersionId: `${shimName}@${version}`,
    shimName,
    version,
    runtime,
    manifest: manifestObj,
    entrypoint,
    sourceCode,
  });
  return { filename, bytes, shimVersionId: `${shimName}@${version}` };
}
