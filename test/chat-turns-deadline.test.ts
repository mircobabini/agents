import { test } from "node:test";
import assert from "node:assert/strict";
import type { UIMessageChunk } from "ai";

// Deadlines are read at import, so set them before loading the module.
process.env.CHAT_TURN_IDLE_TIMEOUT_MS = "30";
process.env.CHAT_TURN_MAX_DURATION_MS = "1000";
const { startTurn, runTurn, subscribeTurn, isServerOwnedMessage } = await import("../lib/chat-turns.ts");

test("a turn that goes quiet past the idle deadline is aborted and errors out", async () => {
  let controller!: ReadableStreamDefaultController<UIMessageChunk>;
  const stream = new ReadableStream<UIMessageChunk>({
    start(c) { controller = c; c.enqueue({ type: "start", messageId: "m-idle" }); },
  });
  const turn = startTurn("t-idle", 1, "u1");
  // Stands in for streamText winding down on abort.
  turn.abort.signal.addEventListener("abort", () => controller.close());
  const run = runTurn(turn, stream);
  const sub = subscribeTurn(turn);
  const reader = sub.getReader();
  const seen: string[] = [];
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      seen.push(value.type);
    }
  })();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(turn.abort.signal.aborted, true);
  assert.equal(turn.stopped, true);
  assert.equal(isServerOwnedMessage("t-idle", "m-idle"), false);
  await run;
  await reading;
  assert.ok(seen.includes("error"));
  assert.equal(turn.done, true);
});
