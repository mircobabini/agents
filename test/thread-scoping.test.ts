import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "thread-scoping-"));
process.env.DATA_DIR = dataDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const db = await import("../lib/db" + ".ts");
const { attachmentHeaders } = await import("../lib/attachment-headers" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

test("a message id from another thread can't be overwritten by upsert", () => {
  const a = db.createThread({ title: "a" }).id;
  const b = db.createThread({ title: "b" }).id;
  db.upsertMessage({ id: "m1", threadId: a, role: "user", parts: [{ type: "text", text: "original" }] });
  db.upsertMessage({ id: "m1", threadId: b, role: "user", parts: [{ type: "text", text: "hijack" }] });
  db.bulkUpsertMessages(b, [{ id: "m1", role: "user", parts: [{ type: "text", text: "hijack" }] }]);
  const [msg] = db.getMessagesForThread(a);
  assert.match(String(msg.parts), /original/);
  assert.equal(db.getMessagesForThread(b).length, 0);
});

test("ids are CSPRNG base36, 12 chars", () => {
  const ids = new Set(Array.from({ length: 200 }, () => db.createId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, /^[a-z0-9]{12}$/);
});

test("attachments: only safe types render inline; everything is nosniff, non-PDF is sandboxed", () => {
  const html = attachmentHeaders("text/html", "x.html");
  assert.equal(html["Content-Type"], "application/octet-stream");
  assert.match(html["Content-Disposition"], /^attachment;/);
  assert.equal(attachmentHeaders("image/svg+xml", "x.svg")["Content-Type"], "application/octet-stream");
  const png = attachmentHeaders("image/png", "x.png");
  assert.equal(png["Content-Type"], "image/png");
  assert.match(png["Content-Disposition"], /^inline;/);
  assert.equal(png["Content-Security-Policy"], "sandbox");
  assert.equal(png["X-Content-Type-Options"], "nosniff");
  assert.equal(attachmentHeaders("application/pdf", "x.pdf")["Content-Security-Policy"], undefined);
});

test("thread artifact routes 404 when the artifact belongs to another thread", async () => {
  const { hashApiKey } = await import("../lib/api-auth" + ".ts");
  const route = await import("../app/api/threads/[id]/artifacts/[artifactId]/route" + ".ts");
  const userId = Number(db.getDb().prepare("INSERT INTO users (email, name, role) VALUES ('m@example.com', 'M', 'member')").run().lastInsertRowid);
  const victimId = Number(db.getDb().prepare("INSERT INTO users (email, name, role) VALUES ('v@example.com', 'V', 'member')").run().lastInsertRowid);
  db.insertApiKey({ id: "k1", userId, name: "t", keyHash: hashApiKey("fg_testkey"), keyPrefix: "fg_test" });
  const mine = db.createThread({ title: "mine", userId }).id;
  const theirs = db.createThread({ title: "theirs", userId: victimId }).id;
  const victimArtifact = db.upsertArtifactByPath(theirs, "secret.md", { title: "secret", content: "s" });
  const ownArtifact = db.upsertArtifactByPath(mine, "own.md", { title: "own", content: "o" });
  const auth = { authorization: "Bearer fg_testkey", "content-type": "application/json" };
  const call = (method: "GET" | "PATCH" | "DELETE", artifactId: string) =>
    route[method](new Request("http://x/", { method, headers: auth, body: method === "PATCH" ? JSON.stringify({ content: "pwned" }) : undefined }), {
      params: Promise.resolve({ id: mine, artifactId }),
    });
  for (const method of ["GET", "PATCH", "DELETE"] as const) {
    assert.equal((await call(method, victimArtifact.id)).status, 404, `${method} across threads`);
  }
  assert.equal(db.getArtifact(victimArtifact.id)?.content, "s");
  assert.equal((await call("GET", ownArtifact.id)).status, 200);
});
