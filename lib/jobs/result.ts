/**
 * Clamping worker-supplied results and reading the card preview. Pure (type
 * imports only) so it is unit-testable without the app.
 */
import type { JobChildSpec, JobResult } from "./types";

const MAX_RESULT_BYTES = 64 * 1024;
const RESULT_KEYS = new Set(["ok", "summary", "files", "artifacts", "data", "children", "stdoutTail", "stderrTail"]);

function safeRelPath(p: unknown): string | null {
  if (typeof p !== "string") return null;
  const cleaned = p.trim().replace(/^\.\/+/, "").replace(/^\/work\/+/, "");
  if (!cleaned || cleaned.startsWith("/") || cleaned.split("/").includes("..") || cleaned.includes("\0")) return null;
  return cleaned.slice(0, 500);
}

/** Clamp a worker-supplied result to the documented shape. */
export function sanitizeResult(raw: unknown): JobResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: JobResult = {};
  if (typeof r.summary === "string") out.summary = r.summary.slice(0, 4000);
  if (Array.isArray(r.files)) out.files = [...new Set(r.files.map(safeRelPath).filter((p): p is string => !!p))].slice(0, 200);
  if (Array.isArray(r.artifacts)) out.artifacts = r.artifacts.filter((a): a is string => typeof a === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(a)).slice(0, 50);
  // Keys outside the documented shape (a job's own fields, e.g. options or review_dir) are kept under data.
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(r)) {
    if (!RESULT_KEYS.has(key) && value !== undefined) extras[key] = value;
  }
  let data: unknown = r.data;
  if (Object.keys(extras).length) {
    data = data && typeof data === "object" && !Array.isArray(data) ? { ...extras, ...(data as Record<string, unknown>) } : data === undefined ? extras : data;
  }
  if (data !== undefined) {
    const json = JSON.stringify(data);
    if (json && json.length <= MAX_RESULT_BYTES) out.data = data;
  }
  if (Array.isArray(r.children)) {
    out.children = r.children
      .filter((c): c is JobChildSpec => !!c && typeof c === "object" && typeof (c as JobChildSpec).type === "string")
      .map((c) => ({ type: c.type, input: c.input ?? {}, ...(typeof c.title === "string" ? { title: c.title.slice(0, 200) } : {}) }));
  }
  for (const key of ["stdoutTail", "stderrTail"]) {
    if (typeof r[key] === "string") out[key] = (r[key] as string).slice(-8000);
  }
  return out;
}

export type JobPreview = {
  url: string;
  title: string | null;
  items: Array<{ label: string; video: string | null; poster: string | null }>;
};

const APP_PATH_RE = /^\/artifacts\/[A-Za-z0-9_-]+(\/[^\s"'<>?#]*)?$/;
const appPath = (v: unknown): string | null => (typeof v === "string" && v.length <= 1000 && APP_PATH_RE.test(v) && !/(^|\/)\.\.?(\/|$)/.test(v) ? v : null);

/** result.data.preview: a published page plus labelled videos for the job card (/artifacts/ URLs only). */
export function parsePreview(result: JobResult | null): JobPreview | null {
  const raw = (result?.data as { preview?: unknown } | undefined)?.preview as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object") return null;
  const url = appPath(raw.url);
  if (!url) return null;
  const items = (Array.isArray(raw.items) ? raw.items : [])
    .filter((i): i is Record<string, unknown> => !!i && typeof i === "object")
    .map((i) => ({ label: String(i.label ?? "").slice(0, 120), video: appPath(i.video), poster: appPath(i.poster) }))
    .filter((i) => i.label || i.video)
    .slice(0, 12);
  return { url, title: typeof raw.title === "string" ? raw.title.slice(0, 200) : null, items };
}
