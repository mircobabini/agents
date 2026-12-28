import test from "node:test";
import assert from "node:assert/strict";

process.env.AUTOMEM_API_KEY = process.env.AUTOMEM_API_KEY || "test-key";

const { recallTagsFor, recallMemories, lookupMemories } = await import("../src/memory/automem.js");

test("recallTagsFor falls back to store tags when recall_tags is absent", () => {
  assert.deepEqual(recallTagsFor({ tags: ["gateway"] }), ["gateway"]);
  assert.deepEqual(recallTagsFor({}), []);
});

test("recallTagsFor drops falsy entries", () => {
  assert.deepEqual(recallTagsFor({ recall_tags: ["a", "", null, "b"] }), ["a", "b"]);
  assert.deepEqual(recallTagsFor({ tags: ["a", undefined] }), ["a"]);
});

test("recallMemories queries with recall_tags, not store tags", async (t) => {
  let requestedUrl = null;
  t.mock.method(globalThis, "fetch", async (url) => {
    requestedUrl = new URL(url);
    return {
      ok: true,
      async json() {
        return { results: [] };
      },
    };
  });

  await recallMemories("test query", {
    enabled: true,
    tags: ["gateway"],
    recall_tags: [],
  });
  assert.deepEqual(requestedUrl.searchParams.getAll("tags"), []);

  await recallMemories("test query", {
    enabled: true,
    tags: ["gateway"],
    recall_tags: ["acme-lms"],
  });
  assert.deepEqual(requestedUrl.searchParams.getAll("tags"), ["acme-lms"]);

  await recallMemories("test query", {
    enabled: true,
    tags: ["gateway"],
  });
  assert.deepEqual(requestedUrl.searchParams.getAll("tags"), ["gateway"]);
});

test("tag_match passes through so a namespace tag can match exactly", async (t) => {
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(new URL(url));
    return { ok: true, async json() { return { results: [] }; } };
  });

  await recallMemories("q", { enabled: true, recall_tags: ["botley"], tag_match: "exact" });
  await lookupMemories({ query: "q", tags: ["botley"], tagMatch: "exact" });
  await recallMemories("q", { enabled: true, recall_tags: ["botley"] });
  assert.deepEqual(urls.map((u) => u.searchParams.get("tag_match")), ["exact", "exact", null]);
});

test("recall queries remain below URI limits for large documents and multibyte text", async (t) => {
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(new URL(url));
    return { ok: true, async json() { return { results: [] }; } };
  });
  for (const query of ["x".repeat(500000), "🧪".repeat(50000), "合成内容".repeat(50000), "\ud800broken"]) {
    await recallMemories(query, { enabled: true });
    await lookupMemories({ query });
  }
  assert.equal(urls.length, 8);
  assert.ok(urls.every((u) => u.href.length < 3500));
  assert.ok(urls.every((u) => u.searchParams.get("query").length > 0));
});

test("turn recall uses the clean human message instead of inlined attachment content", async (t) => {
  const { handleTurn } = await import("../src/runtime/turn-handler.js");
  let query;
  t.mock.method(globalThis, "fetch", async (url) => {
    query = new URL(url).searchParams.get("query");
    return { ok: true, async json() { return { results: [] }; } };
  });
  await assert.rejects(handleTurn({
    deployment: { memory: { enabled: true }, model_policies: {} },
    context: { workspace: "acme", permissionLevel: "chat", profileName: "chat", profile: {} },
    text: "Read this\n\n--- Attached file: report.txt ---\n" + "synthetic ".repeat(40000),
    userText: "Read this",
  }), /Unknown model policy/);
  assert.equal(query, "Read this");
});

test("bounded recall query stays under the limit once URLSearchParams escapes it", async (t) => {
  const { boundedRecallQuery } = await import("../src/memory/automem.js");
  // encodeURIComponent leaves !'()~ bare but URLSearchParams escapes each to 3 bytes.
  for (const char of ["!", "'", "(", ")", "~", "*", " ", "é", "🧪", "a"]) {
    const bounded = boundedRecallQuery(char.repeat(4000));
    const encoded = new URLSearchParams({ query: bounded }).toString().length - "query=".length;
    assert.ok(encoded <= 3000, `${JSON.stringify(char)} encoded to ${encoded}`);
    assert.ok(encoded > 2990, `${JSON.stringify(char)} leaves headroom unused: ${encoded}`);
  }
  assert.equal(boundedRecallQuery("!".repeat(4000)).length, 1000);
  assert.equal(boundedRecallQuery("short query"), "short query");
  assert.equal(boundedRecallQuery(undefined), "");

  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(String(url));
    return { ok: true, async json() { return { results: [] }; } };
  });
  await recallMemories("!".repeat(4000), { enabled: true });
  assert.ok(urls[0].length < 3500);

  // Linear: a megabyte of input is cut after ~3000 encoded bytes instead of re-encoding the growing prefix.
  const started = performance.now();
  boundedRecallQuery("!".repeat(1_000_000));
  assert.ok(performance.now() - started < 500);
});
