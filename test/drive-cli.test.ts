// End-to-end tests for `agents-cli drive` against a local fake Google proxy + upload receiver.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const tmp = mkdtempSync(join(tmpdir(), "drive-cli-"));
const cacheDir = join(tmp, "cache");
const cliPath = resolve("bin/agents-cli.mjs");

type Recorded = { method: string; path: string; search: string; body: string; headers: Record<string, string | string[] | undefined> };
let requests: Recorded[] = [];
let filesInFolder: Array<{ id: string; name: string }> = [];
let mediaFetchCount = 0;
let baseUrl = "";

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", baseUrl);
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    requests.push({ method: req.method || "GET", path: url.pathname, search: url.search, body, headers: req.headers });

    if (url.pathname === "/google/drive/drives") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ drives: [{ id: "0ALDrive1", name: "Acme Marketing" }] }));
      return;
    }
    if (url.pathname === "/google/drive/files" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ files: filesInFolder }));
      return;
    }
    if (url.pathname === "/google/drive/files" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "folder-new-1", ...JSON.parse(body || "{}") }));
      return;
    }
    if (url.pathname === "/google/drive/files/file-1" && req.method === "GET") {
      if (url.searchParams.get("alt") === "media") {
        mediaFetchCount++;
        res.writeHead(200, { "content-type": "audio/mpeg", "content-length": "9" });
        res.end("MUSICDATA");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "file-1", name: "track.mp3", mimeType: "audio/mpeg", md5Checksum: "abc123", parents: ["old-parent"] }));
      return;
    }
    if (url.pathname === "/google/drive/files/file-1" && req.method === "PATCH") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "file-1", ...JSON.parse(body || "{}") }));
      return;
    }
    if ((url.pathname === "/google/drive-upload/files" || url.pathname === "/google/drive-upload/files/existing-1") && (req.method === "POST" || req.method === "PATCH")) {
      const tag = url.pathname.endsWith("/existing-1") ? "update" : "create";
      res.writeHead(200, { "content-type": "application/json", location: `${baseUrl}/upload-session/${tag}` });
      res.end("{}");
      return;
    }
    if (url.pathname.startsWith("/upload-session/") && req.method === "PUT") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: url.pathname.endsWith("/update") ? "existing-1" : "uploaded-new-1", size: String(Buffer.byteLength(body)) }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
});

await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const addr = server.address();
assert.ok(addr && typeof addr !== "string");
baseUrl = `http://127.0.0.1:${addr.port}`;

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  filesInFolder = [];
  mediaFetchCount = 0;
});

async function runCli(args: string[], extraEnv: Record<string, string> = {}) {
  return execFileAsync(process.execPath, [cliPath, "drive", ...args], {
    env: {
      ...process.env,
      AGENTS_GOOGLE_API: `${baseUrl}/google`,
      STRANGER_DRIVE_CACHE_DIR: cacheDir,
      STRANGER_DRIVE_ALLOW_LOOPBACK_UPLOAD: "1",
      ...extraEnv,
    },
  });
}

test("drives, ls, search (escaped q), info, mkdir, mv, trash, restore", async () => {
  const drives = JSON.parse((await runCli(["drives"])).stdout);
  assert.equal(drives.drives[0].name, "Acme Marketing");

  filesInFolder = [{ id: "f1", name: "Intro.mp4" }];
  const ls = JSON.parse((await runCli(["ls", "folder-abc", "--drive", "0ALDrive1"])).stdout);
  assert.equal(ls.files[0].id, "f1");
  const lsSearch = new URLSearchParams(requests.find((r) => r.path === "/google/drive/files")!.search);
  assert.equal(lsSearch.get("corpora"), "drive");
  assert.equal(lsSearch.get("driveId"), "0ALDrive1");
  assert.match(lsSearch.get("q")!, /trashed = false/);
  assert.match(lsSearch.get("q")!, /'folder-abc' in parents/);

  await runCli(["search", "Pat's B-Roll", "--mime", "video/"]);
  const searchQ = new URLSearchParams(requests.at(-1)!.search).get("q")!;
  assert.match(searchQ, /Pat\\'s B-Roll/);
  assert.match(searchQ, /mimeType contains 'video\/'/);

  const info = JSON.parse((await runCli(["info", "file-1"])).stdout);
  assert.equal(info.md5Checksum, "abc123");

  const mk = JSON.parse((await runCli(["mkdir", "Clips", "--folder", "parent-1"])).stdout);
  assert.equal(mk.id, "folder-new-1");
  assert.equal(JSON.parse(requests.at(-1)!.body).mimeType, "application/vnd.google-apps.folder");

  await runCli(["mv", "file-1", "--name", "Renamed.mp3", "--to", "new-parent"]);
  const mvReq = requests.at(-1)!;
  const mvQuery = new URLSearchParams(mvReq.search);
  assert.equal(mvQuery.get("addParents"), "new-parent");
  assert.equal(mvQuery.get("removeParents"), "old-parent");
  assert.equal(JSON.parse(mvReq.body).name, "Renamed.mp3");

  const trashed = JSON.parse((await runCli(["trash", "file-1"])).stdout);
  assert.equal(trashed.trashed, true);
  const restored = JSON.parse((await runCli(["restore", "file-1"])).stdout);
  assert.equal(restored.trashed, false);
});

test("pull downloads once and reuses md5Checksum local cache on subsequent pulls", async () => {
  const out1 = join(tmp, "pull1.mp3");
  const out2 = join(tmp, "pull2.mp3");

  const r1 = JSON.parse((await runCli(["pull", "file-1", out1])).stdout);
  assert.equal(r1.cached, false);
  assert.equal(mediaFetchCount, 1);
  assert.equal(readFileSync(out1, "utf8"), "MUSICDATA");

  const r2 = JSON.parse((await runCli(["pull", "file-1", out2])).stdout);
  assert.equal(r2.cached, true);
  assert.equal(mediaFetchCount, 1);
  assert.equal(readFileSync(out2, "utf8"), "MUSICDATA");
});

test("pull cache prunes oldest entries when STRANGER_DRIVE_CACHE_MAX_BYTES is exceeded", async () => {
  const smallCache = join(tmp, "small-cache");
  const out = join(tmp, "pruned.mp3");
  const oldFile = join(smallCache, "old-file_111");
  const newerFile = join(smallCache, "newer-file_222");
  await runCli(["pull", "file-1", out], { STRANGER_DRIVE_CACHE_DIR: smallCache });
  rmSync(join(smallCache, "file-1_abc123"));

  writeFileSync(oldFile, "123456");
  writeFileSync(newerFile, "123456");
  const tOld = new Date(Date.now() - 120_000);
  const tNewer = new Date(Date.now() - 60_000);
  utimesSync(oldFile, tOld, tOld);
  utimesSync(newerFile, tNewer, tNewer);

  // New download is 9 bytes + newerFile (6) = 15 <= 16, so oldFile (6) must be evicted.
  await runCli(["pull", "file-1", out], { STRANGER_DRIVE_CACHE_DIR: smallCache, STRANGER_DRIVE_CACHE_MAX_BYTES: "16" });
  assert.equal(existsSync(oldFile), false);
  assert.equal(existsSync(newerFile), true);
  assert.equal(existsSync(join(smallCache, "file-1_abc123")), true);
});

test("push checks duplicates, blocks overwrite without --overwrite, and streams to resumable Location", async () => {
  const local = join(tmp, "render.mp4");
  writeFileSync(local, "VIDEOBINARYPAYLOAD");

  // Existing duplicate blocks without --overwrite
  filesInFolder = [{ id: "existing-1", name: "render.mp4" }];
  await assert.rejects(() => runCli(["push", local, "--folder", "folder-abc"]), (err: Error & { stderr?: string }) => {
    assert.match(err.stderr || "", /already exists.*existing-1/);
    return true;
  });

  // --overwrite triggers PATCH resumable session and streams bytes
  const updated = JSON.parse((await runCli(["push", local, "--folder", "folder-abc", "--overwrite"])).stdout);
  assert.equal(updated.id, "existing-1");
  assert.equal(requests.at(-1)!.path, "/upload-session/update");
  assert.equal(requests.at(-1)!.body, "VIDEOBINARYPAYLOAD");

  // --update preserves existing Drive name unless --name is explicitly provided
  const localV2 = join(tmp, "render_v2.mp4");
  writeFileSync(localV2, "V2PAYLOAD");
  await runCli(["push", localV2, "--update", "existing-1"]);
  const updateInitNoName = requests.findLast((r) => r.path === "/google/drive-upload/files/existing-1")!;
  assert.deepEqual(JSON.parse(updateInitNoName.body), {});

  await runCli(["push", localV2, "--update", "existing-1", "--name", "Final.mp4"]);
  const updateInitNamed = requests.findLast((r) => r.path === "/google/drive-upload/files/existing-1")!;
  assert.deepEqual(JSON.parse(updateInitNamed.body), { name: "Final.mp4" });

  // Loopback upload URLs are rejected unless STRANGER_DRIVE_ALLOW_LOOPBACK_UPLOAD or GOOGLE_CONNECTION_FAKE_BASE is set
  await assert.rejects(() => runCli(["push", local, "--folder", "folder-abc", "--overwrite"], { STRANGER_DRIVE_ALLOW_LOOPBACK_UPLOAD: "" }), (err: Error & { stderr?: string }) => {
    assert.match(err.stderr || "", /unexpected Location header/);
    return true;
  });

  // New upload uses POST resumable session
  filesInFolder = [];
  const created = JSON.parse((await runCli(["push", local, "--folder", "folder-abc"])).stdout);
  assert.equal(created.id, "uploaded-new-1");
  assert.equal(requests.at(-1)!.path, "/upload-session/create");
  assert.equal(requests.at(-1)!.body, "VIDEOBINARYPAYLOAD");
});
