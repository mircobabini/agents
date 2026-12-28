// Manual-title flag on threads (lib/db.ts): renames set it, generated titles clear it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as DbModule from "../lib/db";

const dataDir = mkdtempSync(join(tmpdir(), "title-manual-"));
process.env.DATA_DIR = dataDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { createThread, getThread, updateThread }: typeof DbModule = await import("../lib/db" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

test("title_manual is unknown until set, 1 for a rename, 0 for a generated title", () => {
  const t = createThread({ title: "New chat" });
  assert.equal(getThread(t.id)?.title_manual, null, "rows from before the column stay unknown");
  updateThread(t.id, { title: "Q4 planning", titleManual: true });
  assert.equal(getThread(t.id)?.title_manual, 1);
  updateThread(t.id, { contextSummary: null });
  assert.equal(getThread(t.id)?.title_manual, 1, "unrelated updates leave it alone");
  updateThread(t.id, { title: "fix the login bug", titleManual: false });
  assert.equal(getThread(t.id)?.title_manual, 0);
});
