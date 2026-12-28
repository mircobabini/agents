import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

const BUILTIN_UPLOAD_PREFIX = "agents-gateway-";

function isBuiltinUploadPath(resolved) {
  return path.dirname(resolved) === realpathSync(tmpdir())
    && path.basename(resolved).startsWith(BUILTIN_UPLOAD_PREFIX);
}

function isInsideRoot(candidate, root) {
  return candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

const SENSITIVE_UPLOAD_BASENAMES = [
  /^\./i, /^wp-config/i, /\.env$/i, /^\.?env(\.|$)/i,
  /^id_(rsa|ed25519|ecdsa|dsa)/i, /\.(pem|key|p12|pfx)$/i,
  /^(credentials?|secrets?|tokens?)(\.|$)/i, /^database\.ya?ml$/i,
  /\.(db|sqlite3?)(-wal|-shm)?$/i,
];
const SYSTEM_UPLOAD_PREFIXES = ["/etc/", "/proc/", "/sys/", "/root/", "/var/run/"];

function resolveUploadPath(filePath, cwd) {
  const resolved = path.resolve(cwd, filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function filterUploadPaths(paths = [], { allowedRoots, cwd = process.cwd() } = {}) {
  const roots = (allowedRoots ?? [path.join(cwd, "data", "uploads")])
    .map((root) => ({ absolute: path.resolve(cwd, root), resolved: resolveUploadPath(root, cwd) }));
  const allowed = [];
  const denied = [];
  const seen = new Set();
  for (const rawPath of paths) {
    const filePath = String(rawPath || "").trim();
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    const absolute = path.resolve(cwd, filePath);
    const resolved = resolveUploadPath(absolute, cwd);
    const builtin = isBuiltinUploadPath(resolved);
    const matchedRoot = roots.find((root) => isInsideRoot(resolved, root.resolved));
    const components = [absolute, resolved].flatMap((candidate, index) => {
      const root = index === 0 && matchedRoot && isInsideRoot(candidate, matchedRoot.absolute)
        ? matchedRoot.absolute : matchedRoot?.resolved;
      return (root && isInsideRoot(candidate, root) ? path.relative(root, candidate) : path.basename(candidate)).split(path.sep);
    });
    // Built-in filename prefixes do not hide sensitive basenames.
    for (const candidate of [absolute, resolved]) {
      const basename = path.basename(candidate);
      if (basename.startsWith(BUILTIN_UPLOAD_PREFIX)) components.push(basename.slice(BUILTIN_UPLOAD_PREFIX.length));
    }
    let reason;
    if (SYSTEM_UPLOAD_PREFIXES.some((prefix) => absolute.startsWith(prefix) || resolved.startsWith(prefix))) {
      reason = "system path";
    } else if (components.some((component) => SENSITIVE_UPLOAD_BASENAMES.some((pattern) => pattern.test(component)))) {
      reason = "sensitive basename";
    } else if (!builtin && !matchedRoot) {
      reason = "outside allowed roots";
    }
    if (reason) denied.push({ path: filePath, reason });
    else allowed.push(resolved);
  }
  return { allowed, denied };
}

/**
 * Upload-path classification shared by the Slack chat flow and the skills
 * output pipeline (both platforms). Splits [UPLOAD:] marker paths into:
 * - valid: existing regular files, ready to upload
 * - missing: concrete paths with no file behind them (user-visible error)
 * - placeholders: unresolved template paths copied from docs/examples
 *
 * Deduped, first-seen order preserved.
 */

// Protocol rule: upload paths never contain angle brackets, quotes,
// backslashes, or newlines — those only appear when a marker is an unresolved
// doc-example placeholder or was scraped across a JSON string boundary.
// Skill docs also stamp their example filenames with an EXAMPLE token so a
// model that copies one verbatim gets a silent drop, not a visible failure.
// The system prompt's own syntax examples (`/absolute/path`, `/absolute/path/to/file`)
// get echoed when the model quotes the protocol while discussing the gateway.
const PROMPT_EXAMPLE_BASENAMES = new Set(["path", "file", "filename", "to", "..."]);

export function isPlaceholderUploadPath(filePath) {
  const path = String(filePath || "");
  if (/[<>"\\\n\r]/.test(path)) return true;
  if (/^\/absolute(\/|$)/.test(path)) return true;
  const base = path.split("/").pop();
  if (PROMPT_EXAMPLE_BASENAMES.has(base)) return true;
  return /EXAMPLE/.test(base);
}

export const PLACEHOLDER_ONLY_NOTICE =
  "_I referenced an unresolved attachment path, so no file was attached — the generation step may have failed._";

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function classifyUploadPaths(uploadPaths = []) {
  const seen = new Set();
  const valid = [];
  const missing = [];
  const placeholders = [];
  for (const rawPath of uploadPaths) {
    const filePath = String(rawPath || "").trim();
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    if (isPlaceholderUploadPath(filePath)) {
      placeholders.push(filePath);
    } else if (isRegularFile(filePath)) {
      valid.push(filePath);
    } else {
      missing.push(filePath);
    }
  }
  return { valid, missing, placeholders };
}
