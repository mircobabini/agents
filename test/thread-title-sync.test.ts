// A chat's title stays in step across clients: renames publish an inbox change (lib/db.ts) and the list follows row titles (lib/inbox-state.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as DbModule from "../lib/db";
import type * as EventsModule from "../lib/inbox-events";
import { followedTitles, type TitleRow } from "../lib/inbox-state.ts";

const dataDir = mkdtempSync(join(tmpdir(), "title-sync-"));
process.env.DATA_DIR = dataDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { createThread, updateThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { subscribeInbox }: typeof EventsModule = await import("../lib/inbox-events" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

test("a title write publishes an inbox change; other updates don't", () => {
  const t = createThread({ title: "Old title" });
  const heard: string[] = [];
  const stop = subscribeInbox((id) => heard.push(id));
  try {
    updateThread(t.id, { starred: 1 });
    assert.deepEqual(heard, []);
    updateThread(t.id, { title: "New title", titleManual: true });
    assert.deepEqual(heard, [t.id]);
  } finally {
    stop();
  }
});

test("a session chat follows its row title from the first sighting", () => {
  const seen = new Map<string, string | null>();
  const rows = (title: string): Array<[string, TitleRow]> => [["orch", { title, harness: "claude" }]];
  assert.deepEqual([...followedTitles(rows("New title"), seen)], [["orch", "New title"]]);
  assert.equal(followedTitles(rows("New title"), seen).size, 0, "an unchanged row changes nothing");
});

test("a plain chat follows a rename made elsewhere, but not its first row or a placeholder", () => {
  const seen = new Map<string, string | null>();
  const rows = (title: string | null): Array<[string, TitleRow]> => [["plain", { title, harness: null }]];
  assert.equal(followedTitles(rows("New chat"), seen).size, 0, "first sighting: the client titles it");
  assert.equal(followedTitles(rows("New chat"), seen).size, 0);
  assert.deepEqual([...followedTitles(rows("Q4 planning"), seen)], [["plain", "Q4 planning"]]);
  assert.deepEqual([...followedTitles(rows("Planning, renamed"), seen)], [["plain", "Planning, renamed"]]);
  assert.equal(followedTitles(rows("New chat"), seen).size, 0, "a placeholder never replaces a title");
  assert.equal(followedTitles(rows(null), seen).size, 0);
});

test("a smart-titled chat follows like a session chat", () => {
  const seen = new Map<string, string | null>();
  assert.deepEqual([...followedTitles([["c", { title: "Smart name", titleSmart: true }]], seen)], [["c", "Smart name"]]);
});
