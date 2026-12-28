import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = pathToFileURL(`${process.cwd()}/`);
const HAS_EXT = /\.(?:[cm]?[jt]s|tsx|json)$/i;

// Extensionless `@/x` and relative imports resolve to x.ts, or x/index.ts for a directory import.
function tsUrl(spec, base) {
  const file = new URL(`${spec}.ts`, base);
  if (existsSync(fileURLToPath(file))) return file.href;
  const index = new URL(`${spec}/index.ts`, base);
  return existsSync(fileURLToPath(index)) ? index.href : file.href;
}

export async function resolve(specifier, context, nextResolve) {
  // Next ships CJS entry points without an exports map; route handlers import them bare.
  if (specifier === "next/server" || specifier === "next/headers") return nextResolve(`${specifier}.js`, context);
  if (specifier.startsWith("@/")) {
    const rel = specifier.slice(2);
    return { shortCircuit: true, url: HAS_EXT.test(rel) ? new URL(rel, projectRoot).href : tsUrl(rel, projectRoot) };
  }
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    !/\.[a-z0-9]+$/i.test(specifier) &&
    context.parentURL?.startsWith("file:")
  ) {
    return { shortCircuit: true, url: tsUrl(specifier, context.parentURL) };
  }
  return nextResolve(specifier, context);
}
