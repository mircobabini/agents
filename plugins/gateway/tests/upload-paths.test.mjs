import { after, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { finished } from "node:stream/promises";
import { classifyUploadPaths, filterUploadPaths, isPlaceholderUploadPath, PLACEHOLDER_ONLY_NOTICE } from "../src/runtime/upload-paths.js";
import { uploadFilesToThread } from "../src/platforms/slack/helpers.js";
import { postSkillOutput } from "../src/runtime/skills/output.js";

const dir = mkdtempSync(fileURLToPath(new URL("upload-paths-", import.meta.url)));
after(() => rmSync(dir, { recursive: true, force: true }));
const realFile = join(dir, "real.png");
writeFileSync(realFile, "png");
const missingFile = join(dir, "nope.png");
const placeholder = "/tmp/imgen-<short-slug>.png";

function captureClient() {
  const posts = [];
  const uploads = [];
  return {
    posts,
    uploads,
    chat: { async postMessage(a) { posts.push(a); return { ts: String(posts.length) }; } },
    files: { async uploadV2(a) {
      uploads.push(a);
      for (const { file } of a.file_uploads) {
        file.resume();
        await finished(file);
      }
    } },
  };
}

test("isPlaceholderUploadPath flags angle brackets, JSON debris, and doc examples", () => {
  assert.ok(isPlaceholderUploadPath(placeholder));
  assert.ok(!isPlaceholderUploadPath(realFile));
  // JSON-bleed debris: a marker scraped across a stringified tool result.
  // Botley claymation thread, acme Slack 2026-08-06.
  assert.ok(isPlaceholderUploadPath('/tmp/imge","tags":["homebase","botley"'));
  assert.ok(isPlaceholderUploadPath("/tmp/a\\nb.png"));
  assert.ok(isPlaceholderUploadPath("/tmp/multi\nline.png"));
  // Doc-example sentinel: skill docs stamp sample filenames with EXAMPLE.
  assert.ok(isPlaceholderUploadPath("/tmp/imgen-EXAMPLE-dawn-mountains.png"));
  assert.ok(isPlaceholderUploadPath("/home/botley/videos/minimax-h3/videogen-EXAMPLE-slug.mp4"));
  // Sentinel only applies to the filename, not parent directories.
  assert.ok(!isPlaceholderUploadPath("/tmp/EXAMPLE-dir/real.png"));
  // System-prompt syntax examples quoted back by the model.
  // TypeSafe AI thread, acme Slack 2026-09-16: `[UPLOAD:/absolute/path]`.
  assert.ok(isPlaceholderUploadPath("/absolute/path"));
  assert.ok(isPlaceholderUploadPath("/absolute/path/to/file"));
  assert.ok(isPlaceholderUploadPath("/some/dir/path"));
  assert.ok(isPlaceholderUploadPath("/some/dir/file"));
  assert.ok(isPlaceholderUploadPath("/tmp/..."));
  assert.ok(!isPlaceholderUploadPath("/home/botley/absolute/report.pdf"));
  assert.ok(!isPlaceholderUploadPath("/tmp/path.txt"));
});

test("classifyUploadPaths splits valid/missing/placeholders, dedupes, keeps order", () => {
  const { valid, missing, placeholders } = classifyUploadPaths([
    placeholder, realFile, realFile, missingFile, placeholder, " ", null,
  ]);
  assert.deepEqual(valid, [realFile]);
  assert.deepEqual(missing, [missingFile]);
  assert.deepEqual(placeholders, [placeholder]);
});

test("classifyUploadPaths treats a directory as missing, not valid", () => {
  const { valid, missing } = classifyUploadPaths([dir]);
  assert.deepEqual(valid, []);
  assert.deepEqual(missing, [dir]);
});

test("placeholder + real file: uploads the real file, no user-facing message", async () => {
  const client = captureClient();
  await uploadFilesToThread(client, "C", "1.0", [placeholder, realFile]);
  assert.equal(client.posts.length, 0);
  assert.equal(client.uploads.length, 1);
  assert.deepEqual(client.uploads[0].file_uploads.map((f) => f.filename), ["real.png"]);
});

test("placeholder only: no upload, exactly one notice", async () => {
  const client = captureClient();
  await uploadFilesToThread(client, "C", "1.0", [placeholder, placeholder]);
  assert.equal(client.uploads.length, 0);
  assert.equal(client.posts.length, 1);
  assert.equal(client.posts[0].text, PLACEHOLDER_ONLY_NOTICE);
});

test("missing concrete path: keeps the attachment-failed message", async () => {
  const client = captureClient();
  await uploadFilesToThread(client, "C", "1.0", [missingFile]);
  assert.equal(client.uploads.length, 0);
  assert.equal(client.posts.length, 1);
  assert.ok(client.posts[0].text.includes("nope.png"));
  assert.ok(client.posts[0].text.includes("Attachment failed"));
});

test("placeholder + missing path: only the concrete missing-file message", async () => {
  const client = captureClient();
  await uploadFilesToThread(client, "C", "1.0", [placeholder, missingFile]);
  assert.equal(client.posts.length, 1);
  assert.ok(client.posts[0].text.includes("Attachment failed"));
});

test("skills pipeline: allowed placeholder-only marker posts notice on both platforms", async () => {
  for (const platform of ["slack", "discord"]) {
    const client = captureClient();
    await postSkillOutput({
      client, channelId: "C", threadTs: "1.0",
      rawOutput: `Done!\n[UPLOAD:${placeholder}]`,
      skillName: "t", params: {}, platform,
      allowedRoots: ["/tmp"],
    });
    const notice = client.posts.filter((p) => p.text === PLACEHOLDER_ONLY_NOTICE);
    assert.equal(notice.length, 1, `${platform}: one placeholder notice`);
    assert.equal(client.uploads.length, 0, `${platform}: nothing uploaded`);
  }
});

test("skills pipeline: placeholder + real marker uploads real file without notice", async () => {
  const client = captureClient();
  await postSkillOutput({
    client, channelId: "C", threadTs: "1.0",
    rawOutput: `Done!\n[UPLOAD:${placeholder}]\n[UPLOAD:${realFile}]`,
    skillName: "t", params: {}, platform: "slack",
  });
  assert.equal(client.uploads.length, 1);
  assert.deepEqual(client.uploads[0].file_uploads.map((f) => f.filename), ["real.png"]);
  assert.ok(!client.posts.some((p) => p.text === PLACEHOLDER_ONLY_NOTICE));
});

test("upload filtering accepts files under a root and rejects outside files and prefix tricks", () => {
  const root = join(dir, "data");
  const sibling = join(dir, "data2");
  mkdirSync(root);
  mkdirSync(sibling);
  const inside = join(root, "report.txt");
  const trick = join(sibling, "report.txt");
  writeFileSync(inside, "report");
  writeFileSync(trick, "outside");
  const result = filterUploadPaths([inside, realFile, trick], { allowedRoots: [root] });
  assert.deepEqual(result.allowed, [inside]);
  assert.deepEqual(result.denied, [realFile, trick].map((path) => ({ path, reason: "outside allowed roots" })));
});

for (const name of [
  ".hidden", "wp-config.php", "WP-CONFIG-backup.php", "prod.env", "config.ENV",
  "env", "env.local", ".env", ".ENV.production", "id_rsa", "ID_ED25519.pub",
  "id_ecdsa", "id_dsa.backup", "private.pem", "private.KEY", "cert.p12", "cert.pfx",
  "credential", "credentials.json", "secret", "secrets.yml", "token", "tokens.txt",
  "database.yml", "DATABASE.yaml", "messages.db", "data.sqlite", "data.sqlite3",
  "data.sqlite-wal", "data.sqlite3-shm", "messages.db-wal", "messages.DB-SHM",
]) {
  test(`upload filtering denies sensitive basename ${name}`, () => {
    const path = join(dir, name);
    writeFileSync(path, "sensitive");
    assert.deepEqual(filterUploadPaths([path], { allowedRoots: [dir] }), {
      allowed: [], denied: [{ path, reason: "sensitive basename" }],
    });
  });
}

test("upload filtering denies system prefixes even with permissive roots", () => {
  const paths = ["/etc/passwd", "/proc/status", "/sys/config", "/root/report.txt", "/var/run/report.txt"];
  assert.deepEqual(filterUploadPaths(paths, { allowedRoots: ["/"] }), {
    allowed: [], denied: paths.map((path) => ({ path, reason: "system path" })),
  });
});

test("upload filtering resolves relative files and roots against cwd", () => {
  const root = join(dir, "relative");
  mkdirSync(root);
  const path = join(root, "report.txt");
  writeFileSync(path, "report");
  assert.deepEqual(filterUploadPaths(["relative/report.txt"], { allowedRoots: ["relative"], cwd: dir }), {
    allowed: [path], denied: [],
  });
});

test("upload filtering defaults only to cwd/data/uploads", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "gateway-upload-default-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "data", "uploads"), { recursive: true });
  writeFileSync(join(cwd, "data", "messages.db"), "history");
  writeFileSync(join(cwd, "data", "uploads", "report.csv"), "a,b");
  const paths = ["data/messages.db", "data/uploads/report.csv", "data/discord-files/other/report.csv", join(tmpdir(), "gateway-report.csv")];
  assert.deepEqual(filterUploadPaths(paths, { cwd }), {
    allowed: [join(cwd, "data", "uploads", "report.csv")], denied: [
      { path: paths[0], reason: "sensitive basename" },
      ...paths.slice(2).map((path) => ({ path, reason: "outside allowed roots" })),
    ],
  });
  assert.deepEqual(filterUploadPaths(["data/messages.db"], { cwd, allowedRoots: [join(cwd, "data")] }).allowed, []);
  assert.deepEqual(filterUploadPaths([paths[1]], { cwd, allowedRoots: [] }).allowed, []);
});

test("upload filtering denies sensitive components within allowed roots", () => {
  const paths = ["/tmp/.ssh/config", "data/uploads/.hidden/x.txt", "data/.hidden/notes.txt", "data/uploads/secrets/report.txt"];
  for (const filePath of paths) {
    assert.deepEqual(filterUploadPaths([filePath], { cwd: dir, allowedRoots: ["/tmp", join(dir, "data")] }), {
      allowed: [], denied: [{ path: filePath, reason: "sensitive basename" }],
    });
  }
  const nestedRoot = join(dir, ".hidden", "uploads");
  const filePath = join(nestedRoot, "report.txt");
  assert.deepEqual(filterUploadPaths([filePath], { allowedRoots: [nestedRoot] }), {
    allowed: [filePath], denied: [],
  });
});

test("upload filtering follows symlinks for files and roots and rejects escapes", () => {
  const root = join(dir, "symlink-root");
  mkdirSync(root);
  const path = join(root, "report.txt");
  writeFileSync(path, "report");
  const alias = join(dir, "root-alias");
  symlinkSync(root, alias);
  const insideAlias = join(root, "inside.txt");
  symlinkSync(path, insideAlias);
  const escape = join(root, "escape.txt");
  symlinkSync(realFile, escape);
  const secretAlias = join(root, "safe.txt");
  writeFileSync(join(dir, "prod.env"), "sensitive");
  symlinkSync(join(dir, "prod.env"), secretAlias);
  assert.deepEqual(filterUploadPaths([join(alias, "report.txt"), insideAlias, escape, secretAlias], { allowedRoots: [alias] }), {
    allowed: [path, path], denied: [
      { path: escape, reason: "outside allowed roots" },
      { path: secretAlias, reason: "sensitive basename" },
    ],
  });
});

test("upload filtering checks lexical and realpath parent components of symlinks", () => {
  const root = join(dir, "component-root");
  const hidden = join(root, ".hidden");
  const sensitive = join(root, "credentials");
  mkdirSync(hidden, { recursive: true });
  mkdirSync(sensitive);
  const target = join(root, "report.txt");
  writeFileSync(target, "report");
  const lexicalHidden = join(hidden, "safe.txt");
  symlinkSync(target, lexicalHidden);
  const hiddenTarget = join(hidden, "notes.txt");
  writeFileSync(hiddenTarget, "private notes");
  const resolvedHidden = join(root, "hidden-alias.txt");
  symlinkSync(hiddenTarget, resolvedHidden);
  const sensitiveTarget = join(sensitive, "notes.txt");
  writeFileSync(sensitiveTarget, "private notes");
  const resolvedSensitive = join(root, "sensitive-alias.txt");
  symlinkSync(sensitiveTarget, resolvedSensitive);
  const paths = [lexicalHidden, resolvedHidden, resolvedSensitive];
  assert.deepEqual(filterUploadPaths(paths, { allowedRoots: [root] }), {
    allowed: [], denied: paths.map((path) => ({ path, reason: "sensitive basename" })),
  });
  const alias = join(dir, "component-root-alias");
  symlinkSync(root, alias);
  const aliasPaths = [...paths, join(alias, ".hidden", "safe.txt")];
  assert.deepEqual(filterUploadPaths(aliasPaths, { allowedRoots: [alias] }), {
    allowed: [], denied: aliasPaths.map((path) => ({ path, reason: "sensitive basename" })),
  });
});


test("built-in temp upload prefixes cannot hide sensitive basenames", () => {
  const denied = ["credentials.json", "secret.yml", "tokens.txt", "id_rsa", "wp-config.php"]
    .map((name) => join(tmpdir(), `agents-gateway-${name}`));
  const allowed = join(tmpdir(), "agents-gateway-export-1.md");
  assert.deepEqual(filterUploadPaths([...denied, allowed], { allowedRoots: [] }), {
    allowed: [allowed], denied: denied.map((path) => ({ path, reason: "sensitive basename" })),
  });
});

test("default upload roots allow only direct built-in tmp files with safe basenames", (t) => {
  const builtin = join(tmpdir(), `agents-gateway-export-test-${process.pid}.md`);
  writeFileSync(builtin, "export");
  t.after(() => rmSync(builtin, { force: true }));
  const other = join(tmpdir(), "other.md");
  const nested = join(tmpdir(), "sub", "agents-gateway-x.md");
  const sensitive = join(tmpdir(), "agents-gateway-export-test.key");
  assert.deepEqual(filterUploadPaths([builtin, other, nested, sensitive]), {
    allowed: [builtin], denied: [
      { path: other, reason: "outside allowed roots" },
      { path: nested, reason: "outside allowed roots" },
      { path: sensitive, reason: "sensitive basename" },
    ],
  });
});

test("upload roots beneath dot-directories allow reports but deny hidden descendants", (t) => {
  const fixture = join(tmpdir(), `.fixture-${process.pid}`);
  const root = join(fixture, "uploads");
  mkdirSync(join(root, ".hidden"), { recursive: true });
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const report = join(root, "report.csv");
  const hidden = join(root, ".hidden", "x.txt");
  writeFileSync(report, "a,b");
  writeFileSync(hidden, "private");
  assert.deepEqual(filterUploadPaths([report, hidden], { allowedRoots: [root] }), {
    allowed: [report], denied: [{ path: hidden, reason: "sensitive basename" }],
  });
});
