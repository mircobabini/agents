import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePreview, sanitizeResult } from "../lib/jobs/result.ts";

test("sanitizeResult keeps the documented shape and folds a job's own keys into data", () => {
  const out = sanitizeResult({
    ok: true,
    summary: "done",
    files: ["./artifacts/review/index.html", "/work/renders/a.mp4", "../etc/passwd", "/abs"],
    artifacts: ["abc23456", "bad code!"],
    review_dir: "artifacts/review",
    options: [{ name: "a-prism" }],
    children: [{ type: "video:option", input: { name: "a" }, title: "A" }, { nope: 1 }],
  });
  assert.deepEqual(out, {
    summary: "done",
    files: ["artifacts/review/index.html", "renders/a.mp4"],
    artifacts: ["abc23456"],
    data: { review_dir: "artifacts/review", options: [{ name: "a-prism" }] },
    children: [{ type: "video:option", input: { name: "a" }, title: "A" }],
  });
  assert.deepEqual(sanitizeResult({ data: { a: 1 }, extra: 2 })!.data, { extra: 2, a: 1 });
  assert.deepEqual(sanitizeResult({ data: [1, 2], extra: 2 })!.data, [1, 2]);
  assert.equal(sanitizeResult({ huge: "x".repeat(70 * 1024) })!.data, undefined);
  assert.equal(sanitizeResult([1]), null);
});

test("parsePreview only accepts /artifacts/ links", () => {
  const ok = parsePreview({ data: { preview: { url: "/artifacts/abc/", title: "T", items: [{ label: "A", video: "/artifacts/abc/media/a.mp4", poster: "https://evil.example/x.jpg" }, { nope: true }] } } });
  assert.deepEqual(ok, { url: "/artifacts/abc/", title: "T", items: [{ label: "A", video: "/artifacts/abc/media/a.mp4", poster: null }] });
  assert.equal(parsePreview({ data: { preview: { url: "https://evil.example/" } } }), null);
  assert.equal(parsePreview({ data: { preview: { url: "/api/jobs/1/cancel" } } }), null);
  assert.equal(parsePreview({ data: { preview: { url: "/artifacts/../api" } } }), null);
  assert.equal(parsePreview({ data: { preview: { url: "/artifacts/abc/../../api/jobs" } } }), null);
  assert.equal(parsePreview({ summary: "x" }), null);
  assert.equal(parsePreview(null), null);
});
