import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  atomicReplaceDir,
  BundleUploadError,
  bundleDirTotals,
  handleBundleFileRequest,
  isUploadTempName,
  streamFileIntoBundle,
  type BundleFileRouteDeps,
} from "../lib/publish-dir.ts";

const KB = 1024;
const MB = 1024 * KB;

function bundle() {
  const base = mkdtempSync(join(tmpdir(), "bundle-upload-"));
  const root = join(base, "published-artifacts", "abc123");
  mkdirSync(join(root, "media"), { recursive: true });
  writeFileSync(join(root, "index.html"), "<video src=media/a.mp4></video>");
  writeFileSync(join(base, "outside.txt"), "secret");
  return { base, root, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

async function* chunks(count: number, size: number, fill = 7) {
  for (let i = 0; i < count; i++) yield new Uint8Array(size).fill(fill);
}

function tempFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile() && isUploadTempName(e.name)) out.push(e.name);
  }
  return out;
}

async function rejectsWith(p: Promise<unknown>, status: number) {
  await assert.rejects(p, (e: unknown) => e instanceof BundleUploadError && e.status === status);
}

test("a streamed file lands atomically and the totals include it", async () => {
  const b = bundle();
  try {
    const before = bundleDirTotals(b.root);
    const r = await streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: chunks(4, 64 * KB), contentLength: 256 * KB, maxFileBytes: MB, maxBundleBytes: 2 * MB });
    assert.equal(r.size, 256 * KB);
    assert.equal(r.replaced, false);
    assert.equal(r.fileCount, before.fileCount + 1);
    assert.equal(r.totalBytes, before.totalBytes + 256 * KB);
    assert.equal(statSync(join(b.root, "media/a.mp4")).size, 256 * KB);
    assert.deepEqual(tempFiles(b.root), []);

    const again = await streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: chunks(1, 10), maxFileBytes: MB, maxBundleBytes: 2 * MB });
    assert.equal(again.replaced, true);
    assert.equal(again.fileCount, before.fileCount + 1);
    assert.equal(again.totalBytes, before.totalBytes + 10);

    const nested = await streamFileIntoBundle({ root: b.root, relPath: "clips/day1/b.webm", body: chunks(1, 5), maxFileBytes: MB, maxBundleBytes: 2 * MB });
    assert.equal(nested.path, "clips/day1/b.webm");
    assert.ok(existsSync(join(b.root, "clips/day1/b.webm")));
  } finally {
    b.cleanup();
  }
});

test("the body goes to a temp file on disk while it streams, not into memory", async () => {
  const b = bundle();
  try {
    let seenMidStream = -1;
    async function* body() {
      yield new Uint8Array(512 * KB).fill(1);
      yield new Uint8Array(512 * KB).fill(2);
      const tmp = tempFiles(join(b.root, "media"));
      seenMidStream = tmp.length === 1 ? statSync(join(b.root, "media", tmp[0])).size : -1;
      yield new Uint8Array(512 * KB).fill(3);
    }
    await streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: body(), maxFileBytes: 4 * MB, maxBundleBytes: 8 * MB });
    assert.equal(seenMidStream, MB);
    assert.equal(statSync(join(b.root, "media/a.mp4")).size, 1.5 * MB);
    assert.equal(bundleDirTotals(b.root).fileCount, 2);
  } finally {
    b.cleanup();
  }
});

test("path traversal, absolute paths, ignored names, and symlinks are refused", async () => {
  const b = bundle();
  try {
    for (const bad of ["../outside.txt", "media/../../outside.txt", "/etc/passwd", "C:/x", ".git/config", "a//b", "media\\..\\..\\x", ""]) {
      await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: bad, body: chunks(1, 1), maxFileBytes: MB, maxBundleBytes: MB }), 400);
    }
    symlinkSync(b.base, join(b.root, "escape"));
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "escape/outside.txt", body: chunks(1, 1), maxFileBytes: MB, maxBundleBytes: MB }), 409);
    symlinkSync(join(b.base, "outside.txt"), join(b.root, "link.txt"));
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "link.txt", body: chunks(1, 1), maxFileBytes: MB, maxBundleBytes: MB }), 409);
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "media", body: chunks(1, 1), maxFileBytes: MB, maxBundleBytes: MB }), 409);
    assert.equal(readFileSync(join(b.base, "outside.txt"), "utf8"), "secret");
    assert.deepEqual(tempFiles(b.root), []);
  } finally {
    b.cleanup();
  }
});

test("the per-file cap holds on Content-Length and on streamed bytes, and leaves the old file alone", async () => {
  const b = bundle();
  try {
    writeFileSync(join(b.root, "media/a.mp4"), "old");
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: chunks(1, 1), contentLength: MB + 1, maxFileBytes: MB, maxBundleBytes: 10 * MB }), 413);
    // No Content-Length (chunked): stopped once the bytes pass the cap.
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: chunks(5, 300 * KB), maxFileBytes: MB, maxBundleBytes: 10 * MB }), 413);
    // A lying Content-Length doesn't get past it either.
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: chunks(5, 300 * KB), contentLength: 10, maxFileBytes: MB, maxBundleBytes: 10 * MB }), 413);
    assert.equal(readFileSync(join(b.root, "media/a.mp4"), "utf8"), "old");
    assert.deepEqual(tempFiles(b.root), []);
  } finally {
    b.cleanup();
  }
});

test("the bundle cap counts the other files and only the replaced file's delta", async () => {
  const b = bundle();
  try {
    const others = bundleDirTotals(b.root).totalBytes;
    const cap = others + 600 * KB;
    await streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: chunks(1, 500 * KB), maxFileBytes: MB, maxBundleBytes: cap });
    // Replacing a.mp4 with a same-size file fits; a second 500 KB file does not.
    await streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: chunks(1, 600 * KB), maxFileBytes: MB, maxBundleBytes: cap });
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "media/b.mp4", body: chunks(1, 1), contentLength: 1, maxFileBytes: MB, maxBundleBytes: cap }), 413);
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "media/b.mp4", body: chunks(2, 300 * KB), maxFileBytes: MB, maxBundleBytes: cap }), 413);
    assert.equal(existsSync(join(b.root, "media/b.mp4")), false);
    assert.equal(bundleDirTotals(b.root).totalBytes, cap);
    assert.deepEqual(tempFiles(b.root), []);
  } finally {
    b.cleanup();
  }
});

test("a short body or an aborted stream removes the temp file and keeps the old file", async () => {
  const b = bundle();
  try {
    writeFileSync(join(b.root, "media/a.mp4"), "old");
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: chunks(1, 100), contentLength: 200, maxFileBytes: MB, maxBundleBytes: MB }), 400);
    async function* dies() {
      yield new Uint8Array(1000);
      throw new Error("client went away");
    }
    await assert.rejects(streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: dies(), maxFileBytes: MB, maxBundleBytes: MB }), /client went away/);
    const ac = new AbortController();
    async function* aborted() {
      yield new Uint8Array(1000);
      ac.abort();
      yield new Uint8Array(1000);
    }
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: aborted(), maxFileBytes: MB, maxBundleBytes: MB, signal: ac.signal }), 400);
    assert.equal(readFileSync(join(b.root, "media/a.mp4"), "utf8"), "old");
    assert.deepEqual(tempFiles(b.root), []);
  } finally {
    b.cleanup();
  }
});

function routeHarness(b: ReturnType<typeof bundle>, session: { role: string } | null = { role: "admin" }) {
  const row = { root_path: "index.html", file_count: 1, total_bytes: 0 };
  const deps: BundleFileRouteDeps = {
    sameOrigin: (req) => req.headers.get("origin") !== "https://evil.example",
    getSession: async () => session,
    getRow: (code) => (code === "abc123" ? row : null),
    bundleDir: () => b.root,
    saveTotals: (_code, t) => {
      row.file_count = t.fileCount;
      row.total_bytes = t.totalBytes;
      return { fileCount: t.fileCount, totalBytes: t.totalBytes };
    },
    maxFileBytes: MB,
    maxBundleBytes: 4 * MB,
  };
  const call = (method: string, path: string[], body?: Uint8Array, headers: Record<string, string> = {}, code = "abc123") =>
    handleBundleFileRequest(
      new Request(`http://app.test/api/published-artifacts/${code}/files/${path.join("/")}`, {
        method,
        headers: body ? { "content-length": String(body.byteLength), ...headers } : headers,
        body: body ? Readable.toWeb(Readable.from([body])) as ReadableStream : undefined,
        duplex: "half",
      } as RequestInit),
      code,
      path,
      deps,
    );
  return { row, deps, call };
}

test("the route checks CSRF, session, admin role, and the bundle row before touching disk", async () => {
  const b = bundle();
  try {
    const body = new Uint8Array(10);
    assert.equal((await routeHarness(b, null).call("PUT", ["x.bin"], body)).status, 401);
    assert.equal((await routeHarness(b, { role: "member" }).call("PUT", ["x.bin"], body)).status, 403);
    assert.equal((await routeHarness(b).call("PUT", ["x.bin"], body, { origin: "https://evil.example" })).status, 403);
    assert.equal((await routeHarness(b).call("PUT", ["x.bin"], body, {}, "nope")).status, 404);
    assert.equal((await routeHarness(b).call("PUT", ["..", "outside.txt"], body)).status, 400);
    assert.equal(existsSync(join(b.root, "x.bin")), false);
  } finally {
    b.cleanup();
  }
});

test("route PUT streams the body and updates the row totals; DELETE removes a file but not the root", async () => {
  const b = bundle();
  try {
    const h = routeHarness(b);
    const put = await h.call("PUT", ["media", "a.mp4"], new Uint8Array(300 * KB).fill(9));
    assert.equal(put.status, 200);
    const json = await put.json();
    assert.deepEqual(json.file, { path: "media/a.mp4", size: 300 * KB, replaced: false });
    assert.equal(h.row.file_count, 2);
    assert.equal(h.row.total_bytes, bundleDirTotals(b.root).totalBytes);

    assert.equal((await h.call("PUT", ["big.mp4"], new Uint8Array(MB + 1))).status, 413);

    assert.equal((await h.call("DELETE", ["index.html"])).status, 400);
    assert.equal((await h.call("DELETE", ["missing.mp4"])).status, 404);
    const del = await h.call("DELETE", ["media", "a.mp4"]);
    assert.equal(del.status, 200);
    assert.equal((await del.json()).deleted, "media/a.mp4");
    assert.equal(h.row.file_count, 1);
    assert.equal(existsSync(join(b.root, "media")), false); // emptied directory pruned
  } finally {
    b.cleanup();
  }
});

// ─── CLI: publish --dir splits small files (multipart) from large ones (PUT) ───

async function toRequest(req: IncomingMessage): Promise<Request> {
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(`http://127.0.0.1${req.url}`, {
    method: req.method,
    headers: req.headers as Record<string, string>,
    body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
    duplex: "half",
  } as RequestInit);
}

async function send(res: ServerResponse, response: Response) {
  res.writeHead(response.status, { "content-type": "application/json" });
  res.end(Buffer.from(await response.arrayBuffer()));
}

function fakeServer(dataDir: string) {
  const rows = new Map<string, { shortCode: string; url: string; rootPath: string; fileCount: number; totalBytes: number }>();
  const log: string[] = [];
  const deps: BundleFileRouteDeps = {
    sameOrigin: () => true,
    getSession: async (req) => (req.headers.get("authorization") === "Bearer fg_test" ? { role: "admin" } : null),
    getRow: (code) => (rows.has(code) ? { root_path: rows.get(code)!.rootPath } : null),
    bundleDir: (code) => join(dataDir, code),
    saveTotals: (code, t) => Object.assign(rows.get(code)!, { fileCount: t.fileCount, totalBytes: t.totalBytes }),
    maxFileBytes: 30 * MB,
    maxBundleBytes: 60 * MB,
  };
  const server = createServer(async (req, res) => {
    try {
      const request = await toRequest(req);
      const url = new URL(request.url);
      const files = /^\/api\/published-artifacts\/([^/]+)\/files\/(.+)$/.exec(url.pathname);
      if (files) {
        log.push(`${req.method} files/${decodeURIComponent(files[2])} ${req.headers["content-length"]}`);
        return send(res, await handleBundleFileRequest(request, files[1], files[2].split("/").map(decodeURIComponent), deps));
      }
      if (req.method === "POST" && url.pathname === "/api/published-artifacts") {
        const form = await request.formData();
        const writes = [];
        for (const [key, value] of form.entries()) {
          if (key.startsWith("file:")) writes.push({ path: key.slice(5), content: Buffer.from(await (value as Blob).arrayBuffer()) });
        }
        log.push(`POST multipart ${writes.map((w) => w.path).join(",")}`);
        const code = `c${rows.size + 1}`;
        const t = atomicReplaceDir(join(dataDir, code), writes, 20 * MB);
        rows.set(code, { shortCode: code, url: `/artifacts/${code}`, rootPath: String(form.get("rootPath")), ...t });
        return send(res, Response.json(rows.get(code), { status: 201 }));
      }
      const get = /^\/api\/published-artifacts\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && get && rows.has(get[1])) return send(res, Response.json(rows.get(get[1])));
      if (req.method === "PATCH" && get && rows.has(get[1])) {
        const form = await request.formData();
        const writes = [];
        for (const [key, value] of form.entries()) {
          if (key.startsWith("file:")) writes.push({ path: key.slice(5), content: Buffer.from(await (value as Blob).arrayBuffer()) });
        }
        log.push(`PATCH multipart ${writes.map((w) => w.path).join(",")}`);
        const t = atomicReplaceDir(join(dataDir, get[1]), writes, 20 * MB);
        Object.assign(rows.get(get[1])!, t);
        return send(res, Response.json(rows.get(get[1])));
      }
      return send(res, Response.json({ error: "unexpected" }, { status: 500 }));
    } catch (error) {
      return send(res, Response.json({ error: String(error) }, { status: 500 }));
    }
  });
  return { server, rows, log };
}

function runCli(args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "..", "bin", "agents-cli.mjs"), ...args], { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("CLI publish --dir sends small files multipart and streams a large one through PUT", async () => {
  const b = bundle();
  const { server, rows, log } = fakeServer(join(b.base, "data"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const dir = join(b.base, "site");
    mkdirSync(join(dir, "media"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<video src=media/talk.mp4></video>");
    writeFileSync(join(dir, "style.css"), "body{}");
    writeFileSync(join(dir, "media", "talk.mp4"), Buffer.alloc(25 * MB, 3));
    const port = (server.address() as { port: number }).port;
    const res = await runCli(["published-artifacts", "publish", "--dir", dir, "--title", "Talk"], {
      STRANGER_AGENTS_URL: `http://127.0.0.1:${port}`,
      STRANGER_AGENTS_API_KEY: "fg_test",
    });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(log, ["POST multipart index.html,style.css", `PUT files/media/talk.mp4 ${25 * MB}`]);
    assert.match(res.stderr, /uploaded media\/talk\.mp4 \(25\.0 MB\)/);
    assert.equal(res.stdout.trim(), `http://127.0.0.1:${port}/artifacts/c1`);
    assert.equal(statSync(join(b.base, "data", "c1", "media", "talk.mp4")).size, 25 * MB);
    assert.equal(rows.get("c1")!.fileCount, 3);

    const put = await runCli(["published-artifacts", "put", "c1", join(dir, "style.css"), "--path", "css/site.css"], {
      STRANGER_AGENTS_URL: `http://127.0.0.1:${port}`,
      STRANGER_AGENTS_API_KEY: "fg_test",
    });
    assert.equal(put.code, 0, put.stderr);
    assert.equal(JSON.parse(put.stdout).file.path, "css/site.css");
    assert.equal(rows.get("c1")!.fileCount, 4);
  } finally {
    server.close();
    b.cleanup();
  }
});

test("CLI update --dir replaces the bundle, then streams the large file back in", async () => {
  const b = bundle();
  const { server, rows, log } = fakeServer(join(b.base, "data"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const env = () => ({ STRANGER_AGENTS_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, STRANGER_AGENTS_API_KEY: "fg_test" });
  try {
    const dir = join(b.base, "site");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), "v1");
    assert.equal((await runCli(["published-artifacts", "publish", "--dir", dir], env())).code, 0);
    writeFileSync(join(dir, "index.html"), "<video src=cut.mp4></video>");
    writeFileSync(join(dir, "cut.mp4"), Buffer.alloc(12 * MB, 5));
    log.length = 0;
    const res = await runCli(["published-artifacts", "update", "c1", "--dir", dir], env());
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(log, ["PATCH multipart index.html", `PUT files/cut.mp4 ${12 * MB}`]);
    assert.equal(readFileSync(join(b.base, "data", "c1", "index.html"), "utf8"), "<video src=cut.mp4></video>");
    assert.equal(statSync(join(b.base, "data", "c1", "cut.mp4")).size, 12 * MB);
    assert.equal(rows.get("c1")!.fileCount, 2);
  } finally {
    server.close();
    b.cleanup();
  }
});

test("a failed upload into a new directory leaves no empty directories behind", async () => {
  const b = bundle();
  try {
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "clips/day1/b.webm", body: chunks(3, 512 * KB), maxFileBytes: MB, maxBundleBytes: 4 * MB }), 413);
    assert.equal(existsSync(join(b.root, "clips")), false);
    assert.deepEqual(tempFiles(b.root), []);
  } finally {
    b.cleanup();
  }
});

test("route answers 404 when the row disappears during an upload", async () => {
  const b = bundle();
  try {
    const { deps } = routeHarness(b);
    deps.saveTotals = () => null;
    const body = new Uint8Array(10).fill(1);
    const res = await handleBundleFileRequest(
      new Request("http://app.test/api/published-artifacts/abc123/files/media/x.bin", {
        method: "PUT",
        headers: { "content-length": "10" },
        body: Readable.toWeb(Readable.from([body])) as ReadableStream,
        duplex: "half",
      } as RequestInit),
      "abc123",
      ["media", "x.bin"],
      deps,
    );
    assert.equal(res.status, 404);
  } finally {
    b.cleanup();
  }
});

test("upload temp-file names are refused as bundle paths, and stale temp files get swept", async () => {
  const b = bundle();
  try {
    await rejectsWith(streamFileIntoBundle({ root: b.root, relPath: "media/.upload-0123456789abcdef.tmp", body: chunks(1, 10), maxFileBytes: MB, maxBundleBytes: MB }), 400);
    const stale = join(b.root, "media", ".upload-aaaaaaaaaaaaaaaa.tmp");
    const fresh = join(b.root, "media", ".upload-bbbbbbbbbbbbbbbb.tmp");
    writeFileSync(stale, "x");
    writeFileSync(fresh, "y");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(stale, old, old);
    await streamFileIntoBundle({ root: b.root, relPath: "media/a.mp4", body: chunks(1, 10), maxFileBytes: MB, maxBundleBytes: MB });
    assert.equal(existsSync(stale), false);
    assert.equal(existsSync(fresh), true);
  } finally {
    b.cleanup();
  }
});

test("CLI refuses a file over the per-file cap before touching the server", async () => {
  const b = bundle();
  const { server, log } = fakeServer(join(b.base, "data"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const dir = join(b.base, "site");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), "<video src=big.mp4></video>");
    writeFileSync(join(dir, "big.mp4"), Buffer.alloc(12 * MB, 1));
    const res = await runCli(["published-artifacts", "publish", "--dir", dir], {
      STRANGER_AGENTS_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      STRANGER_AGENTS_API_KEY: "fg_test",
      PUBLISHED_MEDIA_MAX_FILE_BYTES: "10mb",
    });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /big\.mp4 .* per-file cap; nothing was uploaded/);
    assert.deepEqual(log, []);
  } finally {
    server.close();
    b.cleanup();
  }
});
