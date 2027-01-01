#!/usr/bin/env node
// Verifies all shims/*/shim.json conform to v2.0 structure, have valid
// ai_policy + readiness specs, clear task descriptions/when_to_use/example_inputs,
// maintain 1-to-1 parity with src/runtime/builtins/*.ts + src/runtime/registry.ts,
// contain no stale stl-studio/stl-engine refs or removed Drive/bus/retired shim directories,
// match migrations/*.sql seeds, and smoke-run shims/template/index.mjs ready() + run().
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shimsDir = path.join(root, "shims");
const builtinsDir = path.join(root, "src", "runtime", "builtins");
const registryPath = path.join(root, "src", "runtime", "registry.ts");

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}

const VALID_RUNTIMES = new Set(["aws_bridge", "amplify_js", "python_venv"]);
const VALID_AI_POLICIES = new Set(["none", "hosted_api", "local_model"]);
const VALID_STRATEGIES = new Set([
  "js_ready_hook",
  "python_ready_hook",
  "smoke_task",
  "secrets_check",
  "bridge_probe",
]);

// 0. Ensure removed legacy / duplicate paths stay gone
if (fs.existsSync(path.join(shimsDir, "stl-studio"))) fail("shims/stl-studio/ should not exist");
if (fs.existsSync(path.join(root, "src", "lib", "stl-engine.ts"))) fail("src/lib/stl-engine.ts should not exist");
if (fs.existsSync(path.join(root, "control-plane"))) fail("control-plane/ should be flattened into repo root");
if (fs.existsSync(path.join(root, "shimshimma-bus"))) fail("shimshimma-bus/ should not exist; runtime is 100% Postgres + S3 + MCP");
if (fs.existsSync(path.join(root, "src", "lib"))) fail("src/lib/ should stay removed; use src/{aws,mcp,runtime,core}/");
if (fs.existsSync(path.join(root, "src", "shims"))) fail("src/shims/ should stay removed; use src/runtime/");
if (fs.existsSync(path.join(root, "aistudio")) || fs.existsSync(path.join(root, "src", "aistudio"))) fail("aistudio/ directories should remain removed");
for (const retiredShim of ["delegate", "dep-audit", "gemini", "link-check", "pip", "skill-eval", "typst-preparation", "web-read"]) {
  if (fs.existsSync(path.join(shimsDir, retiredShim))) {
    fail(`Retired shim directory should not exist: shims/${retiredShim}/`);
  }
}
for (const removedDriveFile of [
  "src/lib/google-drive.ts",
  "src/lib/drive-loop.ts",
  "src/lib/drive-poller.ts",
  "src/lib/shim-sync.ts",
  "src/app/api/webhooks/google-drive/route.ts",
]) {
  if (fs.existsSync(path.join(root, removedDriveFile))) {
    fail(`Removed Google Drive file should not exist: ${removedDriveFile}`);
  }
}

// 2. Validate every shims/*/shim.json (structure, docs, usability)
const dirs = fs
  .readdirSync(shimsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

let validatedTaskCount = 0;
const awsBridgeManifests = new Map();
for (const dir of dirs) {
  const manifestPath = path.join(shimsDir, dir, "shim.json");
  if (!fs.existsSync(manifestPath)) fail(`Missing shims/${dir}/shim.json`);
  const m = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));

  if (m.schema_version !== "2.0") fail(`shims/${dir}/shim.json: schema_version must be "2.0"`);
  if (!m.name || !m.version) fail(`shims/${dir}/shim.json: missing name or version`);
  if (!VALID_RUNTIMES.has(m.runtime)) fail(`shims/${dir}/shim.json: invalid runtime '${m.runtime}'`);
  if (!VALID_AI_POLICIES.has(m.ai_policy)) {
    fail(`shims/${dir}/shim.json: invalid ai_policy '${m.ai_policy}' (expected none, hosted_api, or local_model)`);
  }
  if (typeof m.description !== "string" || m.description.trim().length < 10) {
    fail(`shims/${dir}/shim.json: missing descriptive top-level description`);
  }
  if (!m.readiness || typeof m.readiness !== "object" || !VALID_STRATEGIES.has(m.readiness.strategy)) {
    fail(`shims/${dir}/shim.json: missing or invalid readiness.strategy`);
  }
  if (!Array.isArray(m.tasks) || m.tasks.length === 0) {
    fail(`shims/${dir}/shim.json: must declare at least 1 task`);
  }

  if (m.runtime === "aws_bridge") {
    awsBridgeManifests.set(m.name, m);
  }

  for (const t of m.tasks) {
    const label = `shims/${dir}/shim.json task '${t.name}'`;
    if (!t.name) fail(`shims/${dir}/shim.json: task missing name`);
    if (typeof t.description !== "string" || t.description.trim().length < 10) {
      fail(`${label}: missing description (>=10 chars)`);
    }
    if (typeof t.when_to_use !== "string" || t.when_to_use.trim().length < 10) {
      fail(`${label}: missing when_to_use (>=10 chars)`);
    }
    const schema = t.input_schema ?? {};
    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    for (const [propName, propDef] of Object.entries(props)) {
      if (!propDef || typeof propDef.description !== "string" || propDef.description.trim().length < 5) {
        fail(`${label}: property '${propName}' is missing a clear description`);
      }
    }
    if (!Array.isArray(t.example_inputs)) {
      fail(`${label}: missing example_inputs array`);
    }
    const exampleNames = new Set();
    for (const ex of t.example_inputs) {
      if (!ex || typeof ex.name !== "string" || ex.mode !== "inline" || !("value" in ex)) {
        fail(`${label}: invalid example_inputs item ${JSON.stringify(ex)}`);
      }
      if (!(ex.name in props)) {
        fail(`${label}: example_inputs references undeclared property '${ex.name}'`);
      }
      exampleNames.add(ex.name);
    }
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const reqKey of required) {
      if (!exampleNames.has(reqKey)) {
        fail(`${label}: example_inputs is missing required field '${reqKey}'`);
      }
    }

    validatedTaskCount += 1;
  }
}

// 3. Verify 1-to-1 built-in registry parity
if (!fs.existsSync(builtinsDir)) fail("Missing src/runtime/builtins/");
if (!fs.existsSync(registryPath)) fail("Missing src/runtime/registry.ts");
const registrySrc = fs.readFileSync(registryPath, "utf-8");
const builtinFiles = fs
  .readdirSync(builtinsDir)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => f.replace(/\.ts$/, ""))
  .sort();

for (const bName of builtinFiles) {
  if (!awsBridgeManifests.has(bName)) {
    fail(`Orphaned built-in module src/runtime/builtins/${bName}.ts has no matching aws_bridge shim.json`);
  }
  if (!registrySrc.includes(`@/runtime/builtins/${bName}`) && !registrySrc.includes(`./builtins/${bName}`)) {
    fail(`src/runtime/registry.ts does not import @/runtime/builtins/${bName}`);
  }
}

for (const [shimName, m] of awsBridgeManifests.entries()) {
  const builtinPath = path.join(builtinsDir, `${shimName}.ts`);
  if (!fs.existsSync(builtinPath)) {
    fail(`aws_bridge shim '${shimName}' is missing handler lib/shims/builtins/${shimName}.ts`);
  }
  const src = fs.readFileSync(builtinPath, "utf-8");
  const tasksMatch = src.match(/tasks\s*:\s*\[([^\]]+)\]/);
  if (!tasksMatch) {
    fail(`lib/shims/builtins/${shimName}.ts is missing a static tasks: [...] declaration`);
  }
  const declaredTasks = Array.from(tasksMatch[1].matchAll(/["']([^"']+)["']/g)).map((x) => x[1]);
  const declaredSet = new Set(declaredTasks);
  for (const t of m.tasks) {
    if (!declaredSet.has(t.name)) {
      fail(`lib/shims/builtins/${shimName}.ts is missing task '${t.name}' declared in shims/${shimName}/shim.json`);
    }
  }
  const manifestTaskSet = new Set(m.tasks.map((t) => t.name));
  for (const dt of declaredTasks) {
    if (!manifestTaskSet.has(dt)) {
      fail(`lib/shims/builtins/${shimName}.ts declares task '${dt}' not present in shims/${shimName}/shim.json`);
    }
  }
}

// 4. Verify zero stale stl-studio / stl-engine references in active code & bus
function scanNoStaleStl(dirPath) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next" || entry.name === ".git") continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      scanNoStaleStl(full);
    } else if (/\.(ts|tsx|js|mjs|json|md)$/.test(entry.name)) {
      const content = fs.readFileSync(full, "utf-8");
      if (/stl-studio|stl-engine|stl_studio/.test(content)) {
        fail(`Stale STL reference found in ${path.relative(root, full)}`);
      }
    }
  }
}
for (const target of [
  path.join(root, "src", "aws"),
  path.join(root, "src", "mcp"),
  path.join(root, "src", "runtime"),
  path.join(root, "src", "core"),
  path.join(root, "src", "app"),
  shimsDir,
]) {
  scanNoStaleStl(target);
}

// 6. Verify latest seeded manifest in migrations/*.sql matches shims/*/shim.json
const migDir = path.join(root, "migrations");
const migFiles = fs
  .readdirSync(migDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();
const seededManifests = new Map();
for (const mf of migFiles) {
  const sql = fs.readFileSync(path.join(migDir, mf), "utf-8");
  for (const m of sql.matchAll(/\$json\$([\s\S]*?)\$json\$/g)) {
    try {
      const obj = JSON.parse(m[1]);
      if (obj && obj.schema_version === "2.0" && obj.name && obj.version) {
        seededManifests.set(`${obj.name}@${obj.version}`, obj);
      }
    } catch {
      // Ignore non-manifest JSON literals
    }
  }
  // Apply forward-only AI mode metadata overlays over seeded manifests. This
  // mirrors the jsonb_set block carried by the flattened production replay.
  for (const match of sql.matchAll(/\('([^']+)',\s*'((?:\\.|[^'])*)'::jsonb\)/g)) {
    try {
      const routeMap = JSON.parse(match[2]);
      for (const [id, manifest] of seededManifests.entries()) {
        if (manifest.name !== match[1] || !Array.isArray(manifest.tasks)) continue;
        for (const task of manifest.tasks) {
          if (routeMap[task.name]) task.ai_modes = routeMap[task.name];
        }
        seededManifests.set(id, manifest);
      }
    } catch {
      // Ignore SQL string literals that are not the task-route mapping.
    }
  }
}
for (const dir of dirs) {
  if (dir === "template" || dir === "template-python") continue;
  const manifest = JSON.parse(fs.readFileSync(path.join(shimsDir, dir, "shim.json"), "utf-8"));
  const id = `${manifest.name}@${manifest.version}`;
  const seeded = seededManifests.get(id);
  if (!seeded) {
    fail(`Active shim '${id}' is missing from migrations/*.sql seeds`);
  }
  if (JSON.stringify(seeded) !== JSON.stringify(manifest)) {
    fail(`Manifest drift detected between shims/${dir}/shim.json and latest migration seed for '${id}'`);
  }
}

// 7. Smoke-execute shims/template/index.mjs ready() + run()
const tplPath = path.join(shimsDir, "template", "index.mjs");
const tplMod = await import(pathToFileURL(tplPath).href);
if (typeof tplMod.ready !== "function") fail("shims/template/index.mjs must export ready(ctx)");
if (typeof tplMod.run !== "function") fail("shims/template/index.mjs must export run(input, ctx)");
const logs = [];
const ctx = { secrets: {}, fetch: () => { throw new Error("fetch disabled in template"); }, log: (m) => logs.push(m) };
const readyRes = await tplMod.ready(ctx);
if (!readyRes || readyRes.ready !== true) fail(`template ready() failed: ${JSON.stringify(readyRes)}`);
const runRes = await tplMod.run({ task: "respond", params: { text: "ping" } }, ctx);
const jsonOut = runRes?.outputs?.find((o) => o.mime_type === "application/json");
const mdOut = runRes?.outputs?.find((o) => o.mime_type === "text/markdown");
if (runRes?.status !== "succeeded" || !mdOut || jsonOut?.inline_value?.upper !== "PING") {
  fail(`template run() failed: ${JSON.stringify(runRes)}`);
}

console.log(
  `PASS: Verified ${dirs.length} v2.0 shim manifests (${awsBridgeManifests.size} aws_bridge built-ins with 1-to-1 registry parity), ${validatedTaskCount} task schemas, zero stale STL refs, and template ready()+run().`,
);
