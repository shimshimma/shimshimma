#!/usr/bin/env node
// scripts/precompile_verify.mjs
// Ahead-of-time precompilation & hard verification gate for ShimShimma.
// Runs via: node --import ./tests/support/register-ts.mjs scripts/precompile_verify.mjs
//
// Catches errors BEFORE runtime or deploy:
//   1. Imports & precompiles core server modules and built-in shim registry.
//   2. Validates every shims/*/shim.json against UploadShimManifestSchema (strict Zod)
//      and runs validateTaskInputs() + built-in normalizeInputs()/validate() on EVERY task example_inputs.
//   3. Precompiles & ready-checks shims/template/index.mjs and NEW_SHIM_CODE_TEMPLATE via vm.Script.
//   4. Traces every "use client" file under app/ and fails if any value import transitively pulls server-only code.
//   5. Verifies per-table ENABLE ROW LEVEL SECURITY for EVERY CREATE TABLE public.<name> in migrations/*.sql.
//   6. Parses every JSON config/manifest across shims/, package.json, tsconfig.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fail(msg) {
  console.error(`FAIL [precompile]: ${msg}`);
  process.exit(1);
}

// 1. Precompile core TS modules & built-in shims
const [
  registryMod,
  validatorMod,
  jsRunnerMod,
  zodMod,
  zodLib,
  templatesMod,
] = await Promise.all([
  import("../src/runtime/registry.ts"),
  import("../src/runtime/schema-validator.ts"),
  import("../src/runtime/js-runner.ts"),
  import("../src/core/zod-schemas.ts"),
  import("zod"),
  import("../src/app/components/workbench/templates.ts"),
  import("../src/runtime/runtime.ts"),
  import("../src/runtime/quarantine.ts"),
  import("../src/runtime/readiness.ts"),
  import("../src/core/operator-auth.ts"),
  import("../src/core/workspace-status.ts"),
  import("../src/core/envelope-normalizer.ts"),
]);

const { getBuiltInShim } = registryMod;
const { validateTaskInputs } = validatorMod;
const { precheckJsShimSource, runJsShimReadyCheck } = jsRunnerMod;
const { UploadShimManifestSchema } = zodMod;
const { z } = zodLib;
const AuthoritativeShimManifestSchema = UploadShimManifestSchema.extend({
  aws_bridge: z.object({ service: z.string().min(1) }).strict().optional(),
}).strict();
const { NEW_SHIM_CODE_TEMPLATE, NEW_SHIM_MANIFEST_TEMPLATE } = templatesMod;

// 2. Validate every shims/*/shim.json & run example_inputs through schema + built-in validate()
const shimsDir = path.join(root, "shims");
const shimDirs = fs
  .readdirSync(shimsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

let validatedTaskCount = 0;
let validatedHookCount = 0;

for (const dir of shimDirs) {
  const manifestPath = path.join(shimsDir, dir, "shim.json");
  const raw = fs.readFileSync(manifestPath, "utf-8");
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (err) {
    fail(`Invalid JSON in shims/${dir}/shim.json: ${err.message}`);
  }

  const parsedManifest = AuthoritativeShimManifestSchema.safeParse(manifest);
  if (!parsedManifest.success) {
    const issue = parsedManifest.error.issues[0];
    fail(
      `shims/${dir}/shim.json failed strict AuthoritativeShimManifestSchema (${issue?.path.join(".") || "root"}): ${issue?.message}`,
    );
  }

  for (const task of manifest.tasks ?? []) {
    const exampleObj = {};
    for (const ex of task.example_inputs ?? []) {
      exampleObj[ex.name] = ex.value;
    }

    const schemaCheck = validateTaskInputs(task.input_schema, exampleObj);
    if (!schemaCheck.ok) {
      fail(
        `shims/${dir}/shim.json task '${task.name}' example_inputs failed input_schema: ${schemaCheck.message} (field: ${schemaCheck.field_path})`,
      );
    }
    validatedTaskCount += 1;

    if (manifest.runtime === "aws_bridge") {
      const builtin = getBuiltInShim(manifest.name);
      if (!builtin) {
        fail(`Missing built-in handler for '${manifest.name}'`);
      }
      const normalized = builtin.normalizeInputs
        ? builtin.normalizeInputs(task.name, schemaCheck.value)
        : schemaCheck.value;
      if (builtin.validate) {
        try {
          builtin.validate(task.name, normalized);
          validatedHookCount += 1;
        } catch (err) {
          fail(
            `Built-in '${manifest.name}:${task.name}' validate() rejected its own example_inputs: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }
}

// 3. Precompile custom .mjs starter templates via vm.Script + ready(ctx)
const templateSources = [
  {
    name: "shims/template/index.mjs",
    entrypoint: "index.mjs",
    source: fs.readFileSync(path.join(root, "shims", "template", "index.mjs"), "utf-8"),
    manifest: JSON.parse(fs.readFileSync(path.join(root, "shims", "template", "shim.json"), "utf-8")),
  },
  {
    name: "src/app/components/workbench/templates.ts (NEW_SHIM_CODE_TEMPLATE)",
    entrypoint: "index.mjs",
    source: NEW_SHIM_CODE_TEMPLATE,
    manifest: JSON.parse(NEW_SHIM_MANIFEST_TEMPLATE),
  },
];

for (const tpl of templateSources) {
  const pre = precheckJsShimSource(tpl.source, tpl.entrypoint);
  if (!pre.ok) {
    fail(`${tpl.name} failed precheckJsShimSource: ${pre.errors.join("; ")}`);
  }
  const ready = await runJsShimReadyCheck({
    sourceCode: tpl.source,
    entrypoint: tpl.entrypoint,
    manifest: tpl.manifest,
    timeoutMs: 3_000,
  });
  if (!ready.compiled || !ready.hasRunExport || !ready.readyHookPassed) {
    fail(`${tpl.name} failed ready check: ${ready.error ?? ready.readySummary ?? "unknown"}`);
  }
}

// 4. Client/Server module boundary trap (prevents server-only imports in "use client" bundles)
const SERVER_ONLY_MODULES = new Set([
  "pg",
  "node:fs",
  "node:child_process",
  "node:vm",
  "node:dns",
  "node:net",
  "node:http",
  "node:https",
  "fs",
  "child_process",
  "vm",
  "dns",
]);

const SERVER_ONLY_PATHS = new Set([
  path.join(root, "src", "aws", "db.ts"),
  path.join(root, "src", "aws", "s3.ts"),
  path.join(root, "src", "aws", "bridge.ts"),
  path.join(root, "src", "aws", "cognito.ts"),
  path.join(root, "src", "aistudio", "lab.ts"),
  path.join(root, "src", "runtime", "engines", "playwright.ts"),
  path.join(root, "src", "core", "housekeeping.ts"),
  path.join(root, "src", "mcp", "auth.ts"),
  path.join(root, "src", "mcp", "server.ts"),
  path.join(root, "src", "core", "workspace-status.ts"),
  path.join(root, "src", "runtime", "lifecycle.ts"),
  path.join(root, "src", "runtime", "readiness.ts"),
  path.join(root, "src", "runtime", "quarantine.ts"),
  path.join(root, "src", "runtime", "js-runner.ts"),
  path.join(root, "src", "runtime", "runtime.ts"),
]);

function walkTsFiles(dirPath, out = []) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next") continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function extractValueImports(source) {
  const specs = [];
  // Remove comments so commented imports are ignored
  const cleaned = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  // Match static import / export ... from statements
  const re = /\b(?:import|export)\s+(?!type\b)([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  for (const m of cleaned.matchAll(re)) {
    const clause = (m[1] ?? "").trim();
    const spec = (m[2] ?? "").trim();
    if (!spec) continue;
    // Skip named-only imports where every specifier starts with `type `
    if (clause.startsWith("{") && clause.endsWith("}")) {
      const inner = clause
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (inner.length > 0 && inner.every((s) => s.startsWith("type "))) {
        continue;
      }
    }
    specs.push(spec);
  }
  return specs;
}

function resolveImportPath(fromFile, spec) {
  let bases = [];
  if (spec.startsWith("@/")) {
    const rel = spec.slice(2);
    bases = [path.join(root, "src", rel), path.join(root, rel)];
  } else if (spec.startsWith("./") || spec.startsWith("../")) {
    bases = [path.resolve(path.dirname(fromFile), spec)];
  } else {
    return null;
  }
  for (const base of bases) {
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, "index.ts"),
      path.join(base, "index.tsx"),
    ];
    const hit = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
    if (hit) return hit;
  }
  return null;
}

const appFiles = [
  ...walkTsFiles(path.join(root, "src", "app")),
  ...walkTsFiles(path.join(root, "src", "aistudio")),
];
let clientFileCount = 0;

for (const file of appFiles) {
  const content = fs.readFileSync(file, "utf-8");
  if (!/^\s*["']use client["']\s*;?/.test(content)) continue;
  clientFileCount += 1;

  const visited = new Set([file]);
  const queue = [{ current: file, trace: [path.relative(root, file)] }];
  while (queue.length > 0) {
    const { current, trace } = queue.shift();
    const src = fs.readFileSync(current, "utf-8");
    for (const spec of extractValueImports(src)) {
      if (SERVER_ONLY_MODULES.has(spec)) {
        fail(`Client component imports server-only module '${spec}': ${trace.join(" -> ")}`);
      }
      // Server action modules ("use server") are compiled as RPC stubs by Next.js
      const resolved = resolveImportPath(current, spec);
      if (!resolved || resolved.endsWith(".json")) continue;
      if (SERVER_ONLY_PATHS.has(resolved)) {
        fail(
          `Client bundle leaks server-only file '${path.relative(root, resolved)}': ${[...trace, path.relative(root, resolved)].join(" -> ")}`,
        );
      }
      if (visited.has(resolved)) continue;
      const targetSrc = fs.readFileSync(resolved, "utf-8");
      if (/^\s*["']use server["']\s*;?/.test(targetSrc)) continue;
      // Only follow into lib/ or components/ (skip barrel files that re-export "use server" actions)
      if (resolved.includes(`${path.sep}app${path.sep}actions${path.sep}`)) continue;
      visited.add(resolved);
      queue.push({ current: resolved, trace: [...trace, path.relative(root, resolved)] });
    }
  }
}

// 4b. Mode Isolation Gate: Shim Lab stays lean & Studio doesn't statically import Lab/Firebase
const labOnlyFiles = [
  path.join(root, "src", "aistudio", "LabPage.tsx"),
  path.join(root, "src", "aistudio", "ShimLabView.tsx"),
];
const LAB_FORBIDDEN_PATTERNS = [
  /^@\/aws\//,
  /^@\/mcp\//,
  /^firebase\//,
  /^@\/aistudio\/store$/,
  /^@\/app\/actions$/,
  /^@\/app\/actions\/index$/,
  /^@\/app\/components\/(StudioShell|HomeDesk|WorkshopPanel|SettingsWorkspace)$/,
];
for (const lf of labOnlyFiles) {
  if (!fs.existsSync(lf)) fail(`Missing expected Lab entry file: ${path.relative(root, lf)}`);
  const src = fs.readFileSync(lf, "utf-8");
  for (const spec of extractValueImports(src)) {
    if (LAB_FORBIDDEN_PATTERNS.some((re) => re.test(spec))) {
      fail(`Mode isolation violation: ${path.relative(root, lf)} must not statically import '${spec}'`);
    }
  }
}

const studioOnlyFiles = [
  path.join(root, "src", "app", "StudioPage.tsx"),
  path.join(root, "src", "app", "components", "StudioShell.tsx"),
];
const STUDIO_FORBIDDEN_PATTERNS = [
  /^@\/aistudio\/(lab|LabPage|ShimLabView)$/,
  /^firebase\//,
];
for (const sf of studioOnlyFiles) {
  if (!fs.existsSync(sf)) fail(`Missing expected Studio entry file: ${path.relative(root, sf)}`);
  const src = fs.readFileSync(sf, "utf-8");
  for (const spec of extractValueImports(src)) {
    if (STUDIO_FORBIDDEN_PATTERNS.some((re) => re.test(spec))) {
      fail(`Mode isolation violation: ${path.relative(root, sf)} must not statically import '${spec}'`);
    }
  }
}

// 5. Per-table SQL RLS verification across migrations/*.sql
const migDir = path.join(root, "migrations");
const migFiles = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
let totalTablesChecked = 0;

for (const file of migFiles) {
  const sql = fs.readFileSync(path.join(migDir, file), "utf-8");
  const createdTables = new Set();
  const rlsTables = new Set();
  for (const m of sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?public\.([a-zA-Z0-9_]+)/gi)) {
    if (m[1]) createdTables.add(m[1].toLowerCase());
  }
  for (const m of sql.matchAll(/ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?public\.([a-zA-Z0-9_]+)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/gi)) {
    if (m[1]) rlsTables.add(m[1].toLowerCase());
  }
  for (const tbl of createdTables) {
    if (!rlsTables.has(tbl)) {
      fail(`migrations/${file}: table 'public.${tbl}' is missing ALTER TABLE public.${tbl} ENABLE ROW LEVEL SECURITY`);
    }
    totalTablesChecked += 1;
  }
}

// 6. Verify all JSON files in shims/, package.json, tsconfig.json parse cleanly
function walkJsonFiles(dirPath, out = []) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next") continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) walkJsonFiles(full, out);
    else if (entry.name.endsWith(".json")) out.push(full);
  }
  return out;
}

const jsonFiles = [
  ...walkJsonFiles(shimsDir),
  path.join(root, "package.json"),
  path.join(root, "tsconfig.json"),
];
for (const jf of jsonFiles) {
  try {
    JSON.parse(fs.readFileSync(jf, "utf-8"));
  } catch (err) {
    fail(`Invalid JSON in ${path.relative(root, jf)}: ${err.message}`);
  }
}

console.log(
  `PASS [precompile]: Validated ${shimDirs.length} manifests (${validatedTaskCount} task schemas, ${validatedHookCount} built-in validate() hooks), ${templateSources.length} precompiled JS templates, ${clientFileCount} client boundary trees, ${totalTablesChecked} RLS-protected public tables, and ${jsonFiles.length} JSON files.`,
);
