import test from "node:test";
import assert from "node:assert/strict";

process.env.AUTOMEM_API_KEY = process.env.AUTOMEM_API_KEY || "test-key";

const { filterMemoriesForWorkspace } = await import("../src/memory/automem.js");

const privacy = {
  allowUntagged: true,
  privateTags: {
    "private:finance": {
      deny: ["work"],
      allow: ["investing"],
      when_query_matches: ["portfolio", "holding", "crypto", "net worth"],
    },
  },
};
const finance = { id: "f", tags: ["botley", "private:finance"] };
const plain = { id: "p", tags: ["botley"] };
const ids = (list) => list.map((m) => m.id);

test("private tag is never served in a deny workspace, even on a matching query", () => {
  assert.deepEqual(ids(filterMemoriesForWorkspace([finance, plain], "work", privacy, "my portfolio")), ["p"]);
});

test("private tag is always served in an allow workspace", () => {
  assert.deepEqual(ids(filterMemoriesForWorkspace([finance, plain], "investing", privacy, "accounts page")), ["f", "p"]);
});

test("elsewhere a private tag needs a matching query word", () => {
  assert.deepEqual(ids(filterMemoriesForWorkspace([finance, plain], "family", privacy, "what can we do with all the accounts")), ["p"]);
  assert.deepEqual(ids(filterMemoriesForWorkspace([finance, plain], "friends", privacy, "top Holdings?")), ["f", "p"]);
  assert.deepEqual(ids(filterMemoriesForWorkspace([finance, plain], "family", privacy, "what's my net  worth")), ["f", "p"]);
});

test("ws: scoping still applies after private rules", () => {
  const scoped = { id: "s", tags: ["private:finance", "ws:investing"] };
  assert.deepEqual(ids(filterMemoriesForWorkspace([scoped], "family", privacy, "crypto basis")), []);
});

test("no privateTags config leaves behavior unchanged", () => {
  assert.deepEqual(ids(filterMemoriesForWorkspace([finance, plain], "work", { allowUntagged: true })), ["f", "p"]);
});
