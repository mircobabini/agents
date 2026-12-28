// Thread attachment upload (POST /api/threads/[id]/attachments) and the per-attachment
// download/delete route (/api/attachments/[id]): who may call them and what lands on disk.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "attachment-routes-"));
process.env.DATA_DIR = tmp;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { NextRequest } = await import("next/server");
const db = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const { UPLOADS_DIR, MAX_FILE_SIZE, OVERSIZED_MESSAGE } = await import("../lib/attachments" + ".ts");
const uploadRoute = await import("../app/api/threads/[id]/attachments/route" + ".ts");
const fileRoute = await import("../app/api/attachments/[id]/route" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const sql = db.getDb();
const user = (id: number, role: string) => {
  sql.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)").run(id, `u${id}@example.com`, `u${id}`, role);
  db.insertApiKey({ id: `k${id}`, userId: id, name: "t", keyHash: hashApiKey(`fg_key${id}`), keyPrefix: "fg_key" });
};
const OWNER = 1, ADMIN = 2, OTHER = 3, NOBODY = 99;
user(OWNER, "member");
user(ADMIN, "admin");
user(OTHER, "member");

const auth = (uid: number) => ({ authorization: `Bearer fg_key${uid}` });
const p = (id: string) => ({ params: Promise.resolve({ id }) });
const newThread = () => db.createThread({ userId: OWNER, title: "acme notes" }).id;
const threadFiles = (threadId: string) => {
  const dir = join(UPLOADS_DIR, threadId);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};

function upload(uid: number, threadId: string, file?: File) {
  const form = new FormData();
  if (file) form.append("file", file);
  return uploadRoute.POST(
    new NextRequest(`http://x/api/threads/${threadId}/attachments`, { method: "POST", headers: auth(uid), body: form }),
    p(threadId),
  );
}
const fetchAtt = (uid: number, id: string, query = "") =>
  fileRoute.GET(new NextRequest(`http://x/api/attachments/${id}${query}`, { headers: auth(uid) }), p(id));
const deleteAtt = (uid: number, id: string) =>
  fileRoute.DELETE(new NextRequest(`http://x/api/attachments/${id}`, { method: "DELETE", headers: auth(uid) }), p(id));

// Smallest valid PNG (1x1), so sharp can build a thumbnail.
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

test("owner upload stores the bytes as <id>.<ext> inside the thread's upload dir and records the original name", async () => {
  const threadId = newThread();
  const res = await upload(OWNER, threadId, new File(["hello acme"], "Q3 Report.TXT", { type: "text/plain" }));
  assert.equal(res.status, 201);
  const att = await res.json();
  assert.equal(att.thread_id, threadId);
  assert.equal(att.original_name, "Q3 Report.TXT");
  assert.equal(att.filename, `${att.id}.txt`);
  assert.equal(att.mime_type, "text/plain");
  assert.equal(att.size, 10);
  assert.equal(att.thumbnail_path, null);
  assert.equal(att.storage_path, join(UPLOADS_DIR, threadId, att.filename));
  assert.equal(readFileSync(att.storage_path, "utf8"), "hello acme");
  assert.deepEqual(db.listAttachmentsForThread(threadId).map((a: { id: string }) => a.id), [att.id]);
});

test("an extension that isn't plain lowercase alphanumerics is dropped from the stored name", async () => {
  const threadId = newThread();
  for (const name of ["notes.ünï", "data.a b", "x.abcdefghijk", "trailing."]) {
    const att = await (await upload(OWNER, threadId, new File(["x"], name))).json();
    assert.equal(att.filename, att.id, name);
    assert.equal(att.original_name, name);
    assert.equal(dirname(att.storage_path), join(UPLOADS_DIR, threadId));
  }
});

test("a filename with path segments never escapes the thread dir", async () => {
  const threadId = newThread();
  const att = await (await upload(OWNER, threadId, new File(["x"], "../../../etc/passwd.md"))).json();
  assert.equal(att.filename, `${att.id}.md`);
  assert.equal(resolve(dirname(att.storage_path)), resolve(UPLOADS_DIR, threadId));
  assert.deepEqual(threadFiles(threadId), [att.filename]);
});

test("missing file, blocked type and oversized uploads are refused before anything is written", async () => {
  const threadId = newThread();
  const none = await upload(OWNER, threadId);
  assert.equal(none.status, 400);
  assert.equal((await none.json()).error, "No file provided");

  const blocked = await upload(OWNER, threadId, new File(["MZ"], "setup.EXE"));
  assert.equal(blocked.status, 400);
  assert.match((await blocked.json()).error, /\.exe is not allowed/);

  const big = await upload(OWNER, threadId, new File([new Uint8Array(MAX_FILE_SIZE + 1)], "big.txt"));
  assert.equal(big.status, 413);
  assert.equal((await big.json()).error, OVERSIZED_MESSAGE);

  const exact = await upload(OWNER, threadId, new File([new Uint8Array(MAX_FILE_SIZE)], "edge.bin"));
  assert.equal(exact.status, 201, "a file of exactly MAX_FILE_SIZE is allowed");

  assert.equal(threadFiles(threadId).length, 1);
  assert.equal(db.listAttachmentsForThread(threadId).length, 1);
});

test("only the thread owner can upload; admins and other members are refused and nothing is written", async () => {
  const threadId = newThread();
  const file = () => new File(["x"], "a.txt");
  assert.equal((await upload(ADMIN, threadId, file())).status, 403);
  assert.equal((await upload(OTHER, threadId, file())).status, 403);
  assert.equal((await upload(NOBODY, threadId, file())).status, 401);
  assert.equal((await upload(OWNER, "no-such-thread", file())).status, 404);
  assert.equal((await upload(OWNER, "../escape", file())).status, 404);
  assert.deepEqual(threadFiles(threadId), []);
  assert.equal(db.listAttachmentsForThread(threadId).length, 0);
});

test("raster image uploads get a JPEG thumbnail; SVG and undecodable images do not", async () => {
  const threadId = newThread();
  const png = await (await upload(OWNER, threadId, new File([PNG_1X1], "dot.png", { type: "image/png" }))).json();
  assert.equal(png.thumbnail_path, join(UPLOADS_DIR, threadId, `${png.id}_thumb.jpg`));
  assert.deepEqual([...readFileSync(png.thumbnail_path).subarray(0, 3)], [0xff, 0xd8, 0xff]);

  const svg = await (await upload(OWNER, threadId, new File([`<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>`], "logo.svg", { type: "image/svg+xml" }))).json();
  assert.equal(svg.thumbnail_path, null);

  const broken = await upload(OWNER, threadId, new File(["not a png"], "broken.png", { type: "image/png" }));
  assert.equal(broken.status, 201, "a thumbnail failure doesn't fail the upload");
  assert.equal((await broken.json()).thumbnail_path, null);
});

test("an upload with no MIME type is stored as application/octet-stream", async () => {
  const threadId = newThread();
  const att = await (await upload(OWNER, threadId, new File(["x"], "blob.dat"))).json();
  assert.equal(att.mime_type, "application/octet-stream");
});

test("download serves the bytes with safe headers to the owner and to an admin", async () => {
  const threadId = newThread();
  const att = await (await upload(OWNER, threadId, new File(["<script>1</script>"], "page.html", { type: "text/html" }))).json();
  for (const uid of [OWNER, ADMIN]) {
    const res = await fetchAtt(uid, att.id);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "<script>1</script>");
    assert.equal(res.headers.get("content-type"), "application/octet-stream", "uploader-chosen HTML never renders inline");
    assert.equal(res.headers.get("content-disposition"), "attachment; filename*=UTF-8''page.html");
    assert.equal(res.headers.get("cache-control"), "private, max-age=86400");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  }
});

test("download refuses other members and unauthenticated callers, and 404s unknown ids", async () => {
  const threadId = newThread();
  const att = await (await upload(OWNER, threadId, new File(["secret"], "s.txt"))).json();
  assert.equal((await fetchAtt(OTHER, att.id)).status, 403);
  assert.equal((await fetchAtt(NOBODY, att.id)).status, 401);
  assert.equal((await fetchAtt(OWNER, "does-not-exist")).status, 404);
});

test("?thumb=1 serves the JPEG thumbnail when there is one and the original otherwise", async () => {
  const threadId = newThread();
  const png = await (await upload(OWNER, threadId, new File([PNG_1X1], "dot.png", { type: "image/png" }))).json();
  const thumb = await fetchAtt(OWNER, png.id, "?thumb=1");
  assert.equal(thumb.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(Buffer.from(await thumb.arrayBuffer()), readFileSync(png.thumbnail_path));

  const txt = await (await upload(OWNER, threadId, new File(["plain"], "a.txt", { type: "text/plain" }))).json();
  const fallback = await fetchAtt(OWNER, txt.id, "?thumb=1");
  assert.equal(fallback.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await fallback.text(), "plain");
});

test("download is a 404 when the row exists but the file is gone from disk", async () => {
  const threadId = newThread();
  const att = await (await upload(OWNER, threadId, new File(["x"], "gone.txt"))).json();
  unlinkSync(att.storage_path);
  const res = await fetchAtt(OWNER, att.id);
  assert.equal(res.status, 404);
  assert.equal(await res.text(), "File not found on disk");
});

test("delete is owner-only and removes the row, the file and the thumbnail", async () => {
  const threadId = newThread();
  const png = await (await upload(OWNER, threadId, new File([PNG_1X1], "dot.png", { type: "image/png" }))).json();
  assert.equal(threadFiles(threadId).length, 2);

  assert.equal((await deleteAtt(ADMIN, png.id)).status, 403);
  assert.equal((await deleteAtt(OTHER, png.id)).status, 403);
  assert.equal((await deleteAtt(NOBODY, png.id)).status, 401);
  assert.ok(db.getAttachment(png.id));
  assert.equal(threadFiles(threadId).length, 2);

  const res = await deleteAtt(OWNER, png.id);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(db.getAttachment(png.id), null);
  assert.deepEqual(threadFiles(threadId), []);
  assert.equal((await deleteAtt(OWNER, png.id)).status, 404);
});

test("delete still removes the row when the file was already gone from disk", async () => {
  const threadId = newThread();
  const att = await (await upload(OWNER, threadId, new File(["x"], "a.txt"))).json();
  unlinkSync(att.storage_path);
  assert.equal((await deleteAtt(OWNER, att.id)).status, 200);
  assert.equal(db.getAttachment(att.id), null);
});
