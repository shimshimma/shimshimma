import fs from "node:fs";
import * as moduleApi from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function tryResolveTs(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.mts`,
    path.join(basePath, "index.ts"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return pathToFileURL(candidate).href;
    }
  }
  return null;
}

if (typeof moduleApi.registerHooks === "function") {
  moduleApi.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/")) {
        const rel = specifier.slice(2);
        const resolved =
          tryResolveTs(path.join(rootDir, "src", rel)) ??
          tryResolveTs(path.join(rootDir, rel));
        if (resolved) return { url: resolved, shortCircuit: true };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        context.parentURL &&
        context.parentURL.startsWith("file:")
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const resolved = tryResolveTs(path.resolve(parentDir, specifier));
        if (resolved && !path.extname(specifier)) {
          return { url: resolved, shortCircuit: true };
        }
      }
      if (specifier === "next/server" || specifier === "next/headers" || specifier === "next/cache") {
        return nextResolve(`${specifier}.js`, context);
      }
      return nextResolve(specifier, context);
    },
  });
} else {
  moduleApi.register("./ts-loader.mjs", import.meta.url);
}
