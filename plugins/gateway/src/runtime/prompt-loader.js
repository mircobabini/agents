import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import path from "path";

function normalizeEntries(entries) {
  if (!entries) return [];
  return Array.isArray(entries) ? entries.filter(Boolean) : [entries];
}

function collectFiles(entryPath) {
  if (!entryPath || !existsSync(entryPath)) return [];

  const stats = statSync(entryPath);
  if (stats.isDirectory()) {
    return readdirSync(entryPath)
      .sort()
      .flatMap((name) => collectFiles(path.join(entryPath, name)));
  }

  return [entryPath];
}

function expandIncludes(text, sourcePath, seen = new Set()) {
  const expand = (_, rawIncludePath) => {
    const includePath = rawIncludePath.trim();
    const resolvedPath = path.isAbsolute(includePath)
      ? includePath
      : path.resolve(path.dirname(sourcePath), includePath);

    if (!existsSync(resolvedPath)) {
      return `<!-- include not found: ${includePath} -->`;
    }

    if (seen.has(resolvedPath)) {
      return `<!-- include cycle skipped: ${resolvedPath} -->`;
    }

    seen.add(resolvedPath);
    const included = readFileSync(resolvedPath, "utf8");
    return expandIncludes(included, resolvedPath, seen);
  };
  // "@include <path>" plus Claude Code-style bare "@<path>.md" import lines
  return String(text || "")
    .replace(/^@include\s+(.+)$/gm, expand)
    .replace(/^@([\w/~][\w./-]*\.md)\s*$/gm, expand);
}

function loadPromptEntry(entryPath) {
  if (!existsSync(entryPath)) return "";
  const raw = readFileSync(entryPath, "utf8");
  return expandIncludes(raw, entryPath, new Set([entryPath]));
}

export function loadPromptSources(entries) {
  const files = normalizeEntries(entries).flatMap(collectFiles);
  return files.map(loadPromptEntry).filter(Boolean).join("\n\n");
}

