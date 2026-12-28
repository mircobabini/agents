import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type * as DbModule from "../lib/db";

const firstDir = mkdtempSync(join(tmpdir(), "cold-db-a-"));
const secondDir = mkdtempSync(join(tmpdir(), "cold-db-b-"));
process.env.DATA_DIR = firstDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);
const first: typeof DbModule = await import("../lib/db" + ".ts");
const second: typeof DbModule = await import("../lib/db" + ".ts?bundle=second");
after(() => {
  first.closeDb();
  rmSync(firstDir, { recursive: true, force: true });
  rmSync(secondDir, { recursive: true, force: true });
});

test("re-evaluated DB modules share a connection, and either module can reset it", () => {
  const db = first.getDb();
  assert.equal(second.getDb(), db);
  db.exec("CREATE TABLE singleton_marker (id INTEGER)");
  second.resetDb();
  assert.equal(db.open, false);
  const reopened = first.getDb();
  assert.notEqual(reopened, db);
  assert.equal(second.getDb(), reopened);
  assert.ok(reopened.prepare("SELECT 1 FROM sqlite_master WHERE name = 'singleton_marker'").get());
  first.closeDb();
  assert.equal(reopened.open, false);
  assert.notEqual(second.getDb(), reopened);
});

test("DATA_DIR changes close the previous singleton and isolate database contents", () => {
  const original = first.getDb();
  process.env.DATA_DIR = secondDir;
  const isolated = second.getDb();
  assert.equal(original.open, false);
  assert.notEqual(original, isolated);
  assert.equal(isolated.prepare("SELECT 1 FROM sqlite_master WHERE name = 'singleton_marker'").get(), undefined);
  process.env.DATA_DIR = firstDir;
  assert.ok(first.getDb().prepare("SELECT 1 FROM sqlite_master WHERE name = 'singleton_marker'").get());
  assert.equal(isolated.open, false);
});

test("an externally closed connection is reopened and the workspace index exists", () => {
  const db = first.getDb();
  db.close();
  const reopened = second.getDb();
  assert.notEqual(reopened, db);
  assert.deepEqual(reopened.prepare("PRAGMA index_info(idx_threads_workspace_updated)").all().map((r) => (r as { name: string }).name), ["workspace_id", "updated_at"]);
});

test("ANALYZE runs only without persisted composite agent/item index statistics", (t) => {
  const db = first.getDb();
  db.exec("DELETE FROM sqlite_stat1 WHERE tbl = 'agent_reads'");
  db.prepare("INSERT INTO sqlite_stat1(tbl, idx, stat) VALUES ('agent_reads', 'idx_agent_reads_agent_item', '42 2 1')").run();
  first.closeDb();
  const exec = Database.prototype.exec;
  const analyses: string[] = [];
  t.mock.method(Database.prototype, "exec", function (this: Database.Database, sql: string) {
    if (/^ANALYZE agent_reads$/i.test(sql)) analyses.push(sql);
    return exec.call(this, sql);
  });
  const reopened = second.getDb();
  assert.deepEqual(analyses, []);
  assert.deepEqual(reopened.prepare("SELECT stat FROM sqlite_stat1 WHERE tbl = 'agent_reads'").get(), { stat: "42 2 1" });
  reopened.exec("DELETE FROM sqlite_stat1 WHERE tbl = 'agent_reads'");
  second.resetDb();
  first.getDb();
  assert.deepEqual(analyses, ["ANALYZE agent_reads"]);
  first.getDb().prepare("INSERT INTO sqlite_stat1(tbl, idx, stat) VALUES ('agent_reads', 'idx_agent_reads_interest', '42 2 1')").run();
  first.closeDb();
  second.getDb();
  assert.deepEqual(analyses, ["ANALYZE agent_reads", "ANALYZE agent_reads"]);
});
