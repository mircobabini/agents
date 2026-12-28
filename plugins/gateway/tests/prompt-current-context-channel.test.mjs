import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

const config = { identity: { assistant_name: "Botley" }, deployment: { name: "test" } };
const base = { platform: "discord", permissionLevel: "admin", userName: "Alex", workspace: "g1", workspaceLabel: "Acme Lounge", channelId: "t1" };
const channelLine = (context) => {
  const { dynamic, stable } = buildSystemPromptParts({ config, context: { ...base, ...context }, profile: null, memories: [], history: [] });
  return `${stable}\n${dynamic}`.split("\n").find((l) => l.startsWith("- Channel: "));
};

test("mention path: thread name plus parent channel", () => {
  assert.equal(channelLine({ channelName: "Can you see me here?", parentChannelName: "wow" }), '- Channel: #wow, thread "Can you see me here?"');
});

test("thread-watcher path: parent channel plus thread name", () => {
  assert.equal(channelLine({ channelName: "wow", threadName: "Can you see me here?" }), '- Channel: #wow, thread "Can you see me here?"');
});

test("no thread: plain channel name", () => {
  assert.equal(channelLine({ channelName: "general" }), "- Channel: general");
});
