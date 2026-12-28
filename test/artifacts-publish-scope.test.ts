// Member + scoped artifact publishing: private and public bundles, owner-scoped mutations, scoped key isolation.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";

const dataDir = mkdtempSync(join(tmpdir(), "artifacts-publish-scope-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-artifacts-publish-0123456789abcdef";
process.env.GOOGLE_ALLOWED_DOMAINS = "example.com";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createThread, upsertArtifactByPath, createPublishedArtifact, updatePublishedArtifact }: typeof DbModule =
  await import("../lib/db" + ".ts");
const listPostRoute = await import("../app/api/published-artifacts/route" + ".ts");
const codeRoute = await import("../app/api/published-artifacts/[code]/route" + ".ts");
const filesRoute = await import("../app/api/published-artifacts/[code]/files/[...path]/route" + ".ts");
const searchRoute = await import("../app/api/published-artifacts/search/route" + ".ts");
const readingListRoute = await import("../app/api/feeds/reading-list/route" + ".ts");
const inboxRoute = await import("../app/api/inbox/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)").run(
  1,
  "admin@example.com",
  "Admin",
  "admin",
  "admin",
  "[]",
);
db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)").run(
  2,
  "sec@example.com",
  "Security Bot",
  "member",
  "team",
  "[]",
);
db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)").run(
  3,
  "mkt@example.com",
  "Marketing Bot",
  "member",
  "team",
  "[]",
);
db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)").run(
  4,
  "nocap@example.com",
  "No Cap",
  "member",
  "team",
  "[]",
);
db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities, invited) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
  5,
  "outsider@external.example",
  "Invited Outsider",
  "member",
  "chat",
  "[]",
  1,
);

const adminKey = generateApiKey(1, "admin-cli").rawKey;
const secKey = generateApiKey(2, "sec-publish", ["artifacts:publish"]).rawKey;
const mktKey = generateApiKey(3, "mkt-publish", ["artifacts:publish"]).rawKey;
const memberScopedKey = generateApiKey(4, "member-publish", ["artifacts:publish"]).rawKey;
const memberKey = generateApiKey(4, "member-full").rawKey;
const invitedKey = generateApiKey(5, "invited-outsider").rawKey;
const workerKey = generateApiKey(1, "worker", ["jobs:worker"]).rawKey;
const feedsKey = generateApiKey(1, "feeds", ["feeds:reading-list"]).rawKey;

const req = (path: string, key: string, init: RequestInit = {}) =>
  new Request(`http://example.com${path}`, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string>),
      Authorization: `Bearer ${key}`,
    },
  });

const jsonReq = (path: string, key: string, method: string, body: unknown) =>
  req(path, key, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const multipartReq = (path: string, key: string, method: string, fields: Record<string, string>, files: Record<string, string>) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  for (const [p, content] of Object.entries(files)) {
    form.append(`file:${p}`, new Blob([content], { type: "text/html" }), p);
  }
  return req(path, key, { method, body: form });
};

const streamPutReq = (path: string, key: string, text: string) => {
  const buf = Buffer.from(text, "utf8");
  return new Request(`http://example.com${path}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/octet-stream",
      "Content-Length": String(buf.byteLength),
    },
    body: Readable.toWeb(Readable.from([buf])) as ReadableStream,
    duplex: "half",
  } as RequestInit);
};

test("scoped publisher can publish private bundles via JSON and multipart, and visibility defaults to private", async () => {
  const res1 = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", secKey, "POST", {
      title: "JSON Report",
      content: "<h1>Report</h1>",
    }),
  );
  assert.equal(res1.status, 201);
  const b1 = await res1.json();
  assert.equal(b1.visibility, "private");
  assert.equal(b1.createdBy, 2);

  const res2 = await listPostRoute.POST(
    multipartReq(
      "/api/published-artifacts",
      secKey,
      "POST",
      { title: "Multipart Report", rootPath: "index.html" },
      { "index.html": "<h1>Hello</h1>", "notes.md": "Notes" },
    ),
  );
  assert.equal(res2.status, 201);
  const b2 = await res2.json();
  assert.equal(b2.visibility, "private");
  assert.equal(b2.createdBy, 2);
  assert.equal(b2.fileCount, 2);
});

test("members and scoped publishers can publish public bundles, while invalid visibility is 400", async () => {
  const pubJson = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", secKey, "POST", {
      title: "Public Report",
      content: "<h1>Shared</h1>",
      visibility: "public",
    }),
  );
  assert.equal(pubJson.status, 201);
  assert.equal((await pubJson.json()).visibility, "public");

  const pubMulti = await listPostRoute.POST(
    multipartReq(
      "/api/published-artifacts",
      memberKey,
      "POST",
      { title: "Member Public Multi", visibility: "public" },
      { "index.html": "<h1>Member Public</h1>" },
    ),
  );
  assert.equal(pubMulti.status, 201);
  const memberMultiBody = await pubMulti.json();
  assert.equal(memberMultiBody.visibility, "public");
  assert.equal(memberMultiBody.createdBy, 4);

  const memberDefault = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", memberScopedKey, "POST", {
      title: "Member Default Private",
      content: "<h1>Private</h1>",
    }),
  );
  assert.equal(memberDefault.status, 201);
  assert.equal((await memberDefault.json()).visibility, "private");

  const invalidVis = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", secKey, "POST", {
      title: "Bad Vis",
      content: "<h1>Bad</h1>",
      visibility: "unlisted",
    }),
  );
  assert.equal(invalidVis.status, 400);

  const adminPub = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", adminKey, "POST", {
      title: "Admin Public",
      content: "<h1>Public</h1>",
      visibility: "public",
    }),
  );
  assert.equal(adminPub.status, 201);
  assert.equal((await adminPub.json()).visibility, "public");
});

test("scoped publisher lists and fetches only its own bundles", async () => {
  const mktCreate = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", mktKey, "POST", {
      title: "Mkt Only",
      content: "<h1>Mkt</h1>",
    }),
  );
  assert.equal(mktCreate.status, 201);
  const mktBundle = await mktCreate.json();

  const secCreate = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", secKey, "POST", {
      title: "Sec Only",
      content: "<h1>Sec</h1>",
    }),
  );
  assert.equal(secCreate.status, 201);
  const secBundle = await secCreate.json();

  const secList = await (await listPostRoute.GET(req("/api/published-artifacts", secKey))).json();
  assert.ok(secList.some((r: { shortCode: string }) => r.shortCode === secBundle.shortCode));
  assert.ok(!secList.some((r: { shortCode: string }) => r.shortCode === mktBundle.shortCode));
  assert.ok(secList.every((r: { createdBy: number }) => r.createdBy === 2));

  const adminList = await (await listPostRoute.GET(req("/api/published-artifacts", adminKey))).json();
  assert.ok(adminList.some((r: { shortCode: string }) => r.shortCode === secBundle.shortCode));
  assert.ok(adminList.some((r: { shortCode: string }) => r.shortCode === mktBundle.shortCode));

  const getOwn = await codeRoute.GET(req(`/api/published-artifacts/${secBundle.shortCode}`, secKey), {
    params: Promise.resolve({ code: secBundle.shortCode }),
  });
  assert.equal(getOwn.status, 200);

  const getOther = await codeRoute.GET(req(`/api/published-artifacts/${mktBundle.shortCode}`, secKey), {
    params: Promise.resolve({ code: mktBundle.shortCode }),
  });
  assert.equal(getOther.status, 403);
});

test("members and scoped publishers can update, toggle, and delete own private and public bundles, but not others'", async () => {
  const secCreate = await listPostRoute.POST(
    multipartReq(
      "/api/published-artifacts",
      secKey,
      "POST",
      { title: "Sec Editable", rootPath: "index.html" },
      { "index.html": "<h1>v1</h1>", "extra.txt": "hello" },
    ),
  );
  assert.equal(secCreate.status, 201);
  const secCode = (await secCreate.json()).shortCode as string;

  const mktCreate = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", mktKey, "POST", {
      title: "Mkt Protected",
      content: "<h1>Mkt</h1>",
    }),
  );
  const mktCode = (await mktCreate.json()).shortCode as string;

  // Update own bundle via JSON paths, metadata, multipart, PUT file, DELETE file
  const patchPaths = await codeRoute.PATCH(
    jsonReq(`/api/published-artifacts/${secCode}`, secKey, "PATCH", {
      title: "Sec Edited",
      paths: { "index.html": "<h1>v2</h1>" },
    }),
    { params: Promise.resolve({ code: secCode }) },
  );
  assert.equal(patchPaths.status, 200);
  assert.equal((await patchPaths.json()).title, "Sec Edited");

  const patchMeta = await codeRoute.PATCH(
    jsonReq(`/api/published-artifacts/${secCode}`, secKey, "PATCH", {
      rootPath: "index.html",
      title: "Sec Meta",
    }),
    { params: Promise.resolve({ code: secCode }) },
  );
  assert.equal(patchMeta.status, 200);

  const patchMulti = await codeRoute.PATCH(
    multipartReq(
      `/api/published-artifacts/${secCode}`,
      secKey,
      "PATCH",
      { title: "Sec Multi", rootPath: "index.html" },
      { "index.html": "<h1>v3</h1>", "extra.txt": "world" },
    ),
    { params: Promise.resolve({ code: secCode }) },
  );
  assert.equal(patchMulti.status, 200);

  const putFile = await filesRoute.PUT(
    streamPutReq(`/api/published-artifacts/${secCode}/files/asset.txt`, secKey, "streamed"),
    { params: Promise.resolve({ code: secCode, path: ["asset.txt"] }) },
  );
  assert.equal(putFile.status, 200);

  const delFile = await filesRoute.DELETE(
    req(`/api/published-artifacts/${secCode}/files/asset.txt`, secKey, { method: "DELETE" }),
    { params: Promise.resolve({ code: secCode, path: ["asset.txt"] }) },
  );
  assert.equal(delFile.status, 200);

  // Owner can flip own bundle to public and continue editing it
  const flipPublic = await codeRoute.PATCH(
    jsonReq(`/api/published-artifacts/${secCode}`, secKey, "PATCH", { visibility: "public" }),
    { params: Promise.resolve({ code: secCode }) },
  );
  assert.equal(flipPublic.status, 200);
  assert.equal((await flipPublic.json()).visibility, "public");

  const editOwnPublic = await codeRoute.PATCH(
    jsonReq(`/api/published-artifacts/${secCode}`, secKey, "PATCH", { title: "Sec Public Edited" }),
    { params: Promise.resolve({ code: secCode }) },
  );
  assert.equal(editOwnPublic.status, 200);
  assert.equal((await editOwnPublic.json()).title, "Sec Public Edited");

  const putOwnPublicFile = await filesRoute.PUT(
    streamPutReq(`/api/published-artifacts/${secCode}/files/extra.txt`, secKey, "updated-public"),
    { params: Promise.resolve({ code: secCode, path: ["extra.txt"] }) },
  );
  assert.equal(putOwnPublicFile.status, 200);

  // Cannot modify or delete another user's bundle
  assert.equal(
    (
      await codeRoute.PATCH(
        jsonReq(`/api/published-artifacts/${mktCode}`, secKey, "PATCH", { title: "Hijack" }),
        { params: Promise.resolve({ code: mktCode }) },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await filesRoute.PUT(
        streamPutReq(`/api/published-artifacts/${mktCode}/files/x.txt`, secKey, "nope"),
        { params: Promise.resolve({ code: mktCode, path: ["x.txt"] }) },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await codeRoute.DELETE(req(`/api/published-artifacts/${mktCode}`, secKey, { method: "DELETE" }), {
        params: Promise.resolve({ code: mktCode }),
      })
    ).status,
    403,
  );

  // Owner can delete own public bundle
  const delOwnPublic = await codeRoute.DELETE(req(`/api/published-artifacts/${secCode}`, secKey, { method: "DELETE" }), {
    params: Promise.resolve({ code: secCode }),
  });
  assert.equal(delOwnPublic.status, 200);

  // Regular member without publish_artifacts capability can also publish, toggle public, and delete own bundle
  const memberCreate = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", memberKey, "POST", { title: "Member Own", content: "hi" }),
  );
  assert.equal(memberCreate.status, 201);
  const memberCode = (await memberCreate.json()).shortCode as string;

  const memberFlip = await codeRoute.PATCH(
    jsonReq(`/api/published-artifacts/${memberCode}`, memberKey, "PATCH", { visibility: "public" }),
    { params: Promise.resolve({ code: memberCode }) },
  );
  assert.equal(memberFlip.status, 200);
  assert.equal((await memberFlip.json()).visibility, "public");

  const memberDel = await codeRoute.DELETE(req(`/api/published-artifacts/${memberCode}`, memberKey, { method: "DELETE" }), {
    params: Promise.resolve({ code: memberCode }),
  });
  assert.equal(memberDel.status, 200);

  // Admin can delete any bundle
  const adminDel = await codeRoute.DELETE(req(`/api/published-artifacts/${mktCode}`, adminKey, { method: "DELETE" }), {
    params: Promise.resolve({ code: mktCode }),
  });
  assert.equal(adminDel.status, 200);
});

test("scoped publisher cannot publish from or query another user's thread or artifact", async () => {
  const mktThread = createThread({ title: "Mkt Thread", userId: 3 });
  const mktArt = upsertArtifactByPath(mktThread.id, "secret.html", { title: "Secret", content: "<b>secret</b>" });
  const mktPublished = createPublishedArtifact({
    title: "From Mkt",
    rootPath: "secret.html",
    visibility: "private",
    sourceArtifactId: mktArt.id,
    sourceThreadId: mktThread.id,
    createdBy: 3,
  });
  updatePublishedArtifact(mktPublished.short_code, { fileCount: 1, totalBytes: 13 });

  const jsonThread = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", secKey, "POST", { sourceThreadId: mktThread.id }),
  );
  assert.equal(jsonThread.status, 403);

  const jsonArt = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", secKey, "POST", { sourceArtifactId: mktArt.id }),
  );
  assert.equal(jsonArt.status, 403);

  const multiThread = await listPostRoute.POST(
    multipartReq(
      "/api/published-artifacts",
      secKey,
      "POST",
      { title: "Spoof", sourceThreadId: mktThread.id },
      { "index.html": "<h1>Spoof</h1>" },
    ),
  );
  assert.equal(multiThread.status, 403);

  const multiArt = await listPostRoute.POST(
    multipartReq(
      "/api/published-artifacts",
      secKey,
      "POST",
      { title: "Spoof Art", sourceArtifactId: mktArt.id },
      { "index.html": "<h1>Spoof</h1>" },
    ),
  );
  assert.equal(multiArt.status, 403);

  // ?sourceArtifactId hides another user's published bundle from scoped publisher
  const lookup = await listPostRoute.GET(
    req(`/api/published-artifacts?sourceArtifactId=${encodeURIComponent(mktArt.id)}`, secKey),
  );
  assert.equal(lookup.status, 200);
  assert.deepEqual(await lookup.json(), []);
});

test("cross-owner protections, scope isolation, and unrelated route rejections are enforced", async () => {
  const secCreate = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", secKey, "POST", { title: "Sec Target", content: "x" }),
  );
  const secCode = (await secCreate.json()).shortCode as string;

  // Another member (even with unscoped key) cannot patch, stream-put, or delete sec's bundle
  assert.equal(
    (
      await codeRoute.PATCH(
        jsonReq(`/api/published-artifacts/${secCode}`, memberKey, "PATCH", { title: "Denied" }),
        { params: Promise.resolve({ code: secCode }) },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await codeRoute.DELETE(req(`/api/published-artifacts/${secCode}`, memberKey, { method: "DELETE" }), {
        params: Promise.resolve({ code: secCode }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await filesRoute.PUT(
        streamPutReq(`/api/published-artifacts/${secCode}/files/a.txt`, memberKey, "nope"),
        { params: Promise.resolve({ code: secCode, path: ["a.txt"] }) },
      )
    ).status,
    403,
  );

  // Invited outside collaborator (invited=1 outside GOOGLE_ALLOWED_DOMAINS) is rejected with 403
  assert.equal(
    (
      await listPostRoute.POST(
        jsonReq("/api/published-artifacts", invitedKey, "POST", {
          title: "Outsider Private",
          content: "<h1>No</h1>",
          visibility: "private",
        }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await listPostRoute.POST(
        jsonReq("/api/published-artifacts", invitedKey, "POST", {
          title: "Outsider Public",
          content: "<h1>No</h1>",
          visibility: "public",
        }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await codeRoute.PATCH(
        jsonReq(`/api/published-artifacts/${secCode}`, invitedKey, "PATCH", { title: "Denied" }),
        { params: Promise.resolve({ code: secCode }) },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await filesRoute.PUT(
        streamPutReq(`/api/published-artifacts/${secCode}/files/b.txt`, invitedKey, "nope"),
        { params: Promise.resolve({ code: secCode, path: ["b.txt"] }) },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await codeRoute.DELETE(req(`/api/published-artifacts/${secCode}`, invitedKey, { method: "DELETE" }), {
        params: Promise.resolve({ code: secCode }),
      })
    ).status,
    403,
  );

  // Scoped member key cannot read another user's private bundle
  assert.equal(
    (
      await codeRoute.GET(req(`/api/published-artifacts/${secCode}`, memberScopedKey), {
        params: Promise.resolve({ code: secCode }),
      })
    ).status,
    403,
  );

  // Other scoped keys cannot reach published-artifacts
  assert.equal((await listPostRoute.GET(req("/api/published-artifacts", workerKey))).status, 401);
  assert.equal(
    (
      await listPostRoute.POST(
        jsonReq("/api/published-artifacts", feedsKey, "POST", { title: "Denied", content: "x" }),
      )
    ).status,
    401,
  );

  // artifacts:publish key cannot reach unrelated routes (including search)
  assert.equal((await inboxRoute.GET(req("/api/inbox", secKey))).status, 401);
  assert.equal((await readingListRoute.GET(req("/api/feeds/reading-list", secKey))).status, 401);
  assert.equal((await searchRoute.GET(req("/api/published-artifacts/search?q=Sec", secKey))).status, 401);
});

test("admin PATCH with null or empty visibility preserves public visibility", async () => {
  const created = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", adminKey, "POST", {
      title: "Public Bundle",
      content: "<h1>Public</h1>",
      visibility: "public",
    }),
  );
  assert.equal(created.status, 201);
  const code = (await created.json()).shortCode as string;

  const patchNull = await codeRoute.PATCH(
    jsonReq(`/api/published-artifacts/${code}`, adminKey, "PATCH", {
      title: "Still Public",
      visibility: null,
    }),
    { params: Promise.resolve({ code }) },
  );
  assert.equal(patchNull.status, 200);
  const b1 = await patchNull.json();
  assert.equal(b1.title, "Still Public");
  assert.equal(b1.visibility, "public");

  const patchEmpty = await codeRoute.PATCH(
    jsonReq(`/api/published-artifacts/${code}`, adminKey, "PATCH", {
      title: "Still Public 2",
      visibility: "",
    }),
    { params: Promise.resolve({ code }) },
  );
  assert.equal(patchEmpty.status, 200);
  const b2 = await patchEmpty.json();
  assert.equal(b2.title, "Still Public 2");
  assert.equal(b2.visibility, "public");
});

test("scoped PUT files/<path> auto-links bundle to caller thread when artifacts.published_links is enabled", async () => {
  db.prepare(
    "INSERT OR REPLACE INTO feature_flags (id, enabled, grandfathered) VALUES (?, 1, 0)",
  ).run("artifacts.published_links");

  const secThread = createThread({ title: "Sec Thread", userId: 2 });
  const created = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", secKey, "POST", {
      title: "Linked Bundle",
      content: "<h1>v1</h1>",
    }),
  );
  assert.equal(created.status, 201);
  const code = (await created.json()).shortCode as string;

  const putReq = streamPutReq(`/api/published-artifacts/${code}/files/video.txt`, secKey, "streamed-data");
  putReq.headers.set("X-Agents-Thread", secThread.id);
  const putRes = await filesRoute.PUT(putReq, {
    params: Promise.resolve({ code, path: ["video.txt"] }),
  });
  assert.equal(putRes.status, 200);

  const linkRow = db
    .prepare("SELECT thread_id, short_code, linked_by FROM thread_published_links WHERE thread_id = ? AND short_code = ?")
    .get(secThread.id, code) as { thread_id: string; short_code: string; linked_by: number } | undefined;
  assert.ok(linkRow);
  assert.equal(linkRow.linked_by, 2);
});

test("sourceArtifactId dedup rejects 409 when existing bundle belongs to another user", async () => {
  const secThread = createThread({ title: "Sec Owned Thread", userId: 2 });
  const secArt = upsertArtifactByPath(secThread.id, "report.html", {
    title: "Sec Report",
    content: "<h1>Sec</h1>",
  });

  // Admin publishes sec's artifact (created_by = 1, even if private)
  const adminPub = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", adminKey, "POST", {
      sourceArtifactId: secArt.id,
      visibility: "public",
    }),
  );
  assert.equal(adminPub.status, 201);

  const dupByArtifact = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", secKey, "POST", {
      sourceArtifactId: secArt.id,
    }),
  );
  assert.equal(dupByArtifact.status, 409);

  const dupByThread = await listPostRoute.POST(
    jsonReq("/api/published-artifacts", secKey, "POST", {
      sourceThreadId: secThread.id,
    }),
  );
  assert.equal(dupByThread.status, 409);
});

test("republish PATCH refuses when bundle's source_thread_id belongs to another user", async () => {
  const mktThread = createThread({ title: "Mkt Republish Thread", userId: 3 });
  upsertArtifactByPath(mktThread.id, "index.html", {
    title: "Mkt Page",
    content: "<h1>Mkt</h1>",
  });
  const secCreatedWithMktSource = createPublishedArtifact({
    title: "Cross Source",
    rootPath: "index.html",
    visibility: "private",
    sourceThreadId: mktThread.id,
    createdBy: 2,
  });

  const res = await codeRoute.PATCH(
    jsonReq(`/api/published-artifacts/${secCreatedWithMktSource.short_code}`, secKey, "PATCH", {
      republish: true,
    }),
    { params: Promise.resolve({ code: secCreatedWithMktSource.short_code }) },
  );
  assert.equal(res.status, 403);
});
