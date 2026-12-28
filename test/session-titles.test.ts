import test from "node:test";
import assert from "node:assert/strict";
import { isSessionResetCommand, sessionTitleChange, sessionTitleFrom } from "../lib/session-titles.ts";

test("reset commands are bare /clear, /new, /reset", () => {
  for (const s of ["/clear", " /NEW ", "/reset"]) assert.equal(isSessionResetCommand(s), true, s);
  for (const s of ["/clear now", "/clearance", "clear", "/model"]) assert.equal(isSessionResetCommand(s), false, s);
});

test("prompts title untitled chats; slash commands never do", () => {
  assert.equal(sessionTitleFrom("  fix   the login bug "), "fix the login bug");
  assert.equal(sessionTitleFrom("/model opus"), null);
  assert.equal(sessionTitleFrom("x".repeat(80))?.length, 60);
  assert.equal(sessionTitleFrom('<pasted_content id="eb5e">\nlook into the videos db</pasted_content>'), "look into the videos db");
  assert.equal(sessionTitleFrom("fix the <div> spacing in Array<string>"), "fix the <div> spacing in Array<string>");
});

test("a reset drops generated and older titles but keeps renames; the next prompt retitles", () => {
  assert.equal(sessionTitleChange("fix the login bug", 0, "/clear"), "New chat");
  assert.equal(sessionTitleChange("fix the login bug", null, "/clear"), "New chat");
  assert.equal(sessionTitleChange("Release work", 1, "/clear"), null);
  assert.equal(sessionTitleChange("New chat", 0, "/clear"), null);
  assert.equal(sessionTitleChange("New chat", 0, "write the release notes"), "write the release notes");
  assert.equal(sessionTitleChange("fix the login bug", 0, "and the tests"), null);
});
