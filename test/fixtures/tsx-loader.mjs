import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const projectRoot = pathToFileURL(`${process.cwd()}/`);
const HAS_EXT = /\.(?:[cm]?[jt]s|tsx|json|css)$/i;

function resolveWithExt(spec, base) {
  for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const u = new URL(`${spec}${ext}`, base);
    if (existsSync(fileURLToPath(u))) return u.href;
  }
  return new URL(`${spec}.ts`, base).href;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "next/server" || specifier === "next/headers") return nextResolve(`${specifier}.js`, context);
  if (specifier.endsWith(".css")) return { shortCircuit: true, url: "data:text/javascript,export default {};" };
  if (specifier.startsWith("@/")) {
    const rel = specifier.slice(2);
    return { shortCircuit: true, url: HAS_EXT.test(rel) ? new URL(rel, projectRoot).href : resolveWithExt(rel, projectRoot) };
  }
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    !/\.[a-z0-9]+$/i.test(specifier) &&
    context.parentURL?.startsWith("file:")
  ) {
    return { shortCircuit: true, url: resolveWithExt(specifier, context.parentURL) };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && url.endsWith(".tsx")) {
    const source = readFileSync(fileURLToPath(url), "utf8");
    const { outputText } = ts.transpileModule(source, {
      fileName: fileURLToPath(url),
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    });
    return { format: "module", shortCircuit: true, source: outputText };
  }
  return nextLoad(url, context);
}
