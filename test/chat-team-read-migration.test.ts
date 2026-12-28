// chat.team_read: a database that ran the unreleased first build has threads.is_private as
// NOT NULL DEFAULT 0, which would read every chat as deliberately opened. initSchema rebuilds it
// as nullable, keeping private marks and turning each 0 back into "never chosen".
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "chat-team-read-mig-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
(process.env as Record<string, string>).NODE_ENV = "test";
register("../scripts/test-ts-loader.mjs", import.meta.url);
process.chdir(tmp);

const { getDb, createThread, getThread, repairIsPrivateColumn } = await import("../lib/db" + ".ts");
const access = await import("../lib/chat-read-access" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (1, 'admin@example.com', 'admin', 'admin'), (8, 'owner@example.com', 'owner', 'member')").run();
const col = () => (db.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string; notnull: number }>).find((c) => c.name === "is_private");

test("a fresh database gets a nullable is_private, and the repair leaves it alone", () => {
  assert.equal(col()?.notnull, 0);
  const id = createThread({ userId: 8, title: "untouched" }).id;
  repairIsPrivateColumn(db);
  assert.equal(getThread(id)!.is_private, null);
});

test("the commit-1 NOT NULL column is rebuilt: private marks kept, 0s become the default", () => {
  const adminChat = createThread({ userId: 1, title: "admin's" }).id;
  const memberChat = createThread({ userId: 8, title: "member's" }).id;
  const marked = createThread({ userId: 8, title: "marked private" }).id;
  // Recreate the commit-1 shape on the real schema.
  db.exec("ALTER TABLE threads DROP COLUMN is_private");
  db.exec("ALTER TABLE threads ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0");
  db.prepare("UPDATE threads SET is_private = 1 WHERE id = ?").run(marked);
  assert.equal(col()?.notnull, 1);
  // As it stood, the admin's chat read as opened to every member.
  assert.equal(access.privateState(getThread(adminChat)!).private, false);

  repairIsPrivateColumn(db);

  assert.equal(col()?.notnull, 0, "nullable again");
  assert.equal(getThread(marked)!.is_private, 1, "an explicit private mark survives");
  assert.equal(getThread(adminChat)!.is_private, null);
  assert.equal(getThread(memberChat)!.is_private, null);
  assert.deepEqual(access.privateState(getThread(adminChat)!), { private: true, privateDefault: true }, "admin chat private again");
  assert.equal(access.privateState(getThread(memberChat)!).private, false, "member chat still readable");
  // Repeat runs are harmless, and new rows default to NULL.
  repairIsPrivateColumn(db);
  assert.equal(getThread(createThread({ userId: 8, title: "after" }).id)!.is_private, null);
  assert.equal(getThread(marked)!.is_private, 1);
});
