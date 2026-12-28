import { test } from "node:test";
import assert from "node:assert/strict";
import type { UIMessageChunk } from "ai";
import { startTurn, runTurn, subscribeTurn, getTurn, stopTurn, isServerOwnedMessage } from "../lib/chat-turns.ts";

function source() {
  let controller!: ReadableStreamDefaultController<UIMessageChunk>;
  const stream = new ReadableStream<UIMessageChunk>({ start(c) { controller = c; } });
  return { stream, push: (c: UIMessageChunk) => controller.enqueue(c), end: () => controller.close() };
}

async function collect(stream: ReadableStream<UIMessageChunk>): Promise<UIMessageChunk[]> {
  const out: UIMessageChunk[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    out.push(value);
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("a late subscriber gets the buffered chunks replayed, then live ones", async () => {
  const src = source();
  const turn = startTurn("t-replay", 1);
  const run = runTurn(turn, src.stream);
  src.push({ type: "start", messageId: "m1" });
  src.push({ type: "text-start", id: "x" });
  await tick();
  const late = collect(subscribeTurn(turn));
  src.push({ type: "text-delta", id: "x", delta: "hi" });
  src.end();
  await run;
  const chunks = await late;
  assert.deepEqual(chunks.map((c) => c.type), ["start", "text-start", "text-delta"]);
  assert.equal(turn.messageId, "m1");
  assert.equal(turn.done, true);
});

test("cancelling a subscriber leaves the turn running", async () => {
  const src = source();
  const turn = startTurn("t-cancel", 1);
  const run = runTurn(turn, src.stream);
  const sub = subscribeTurn(turn);
  await sub.cancel();
  src.push({ type: "start", messageId: "m2" });
  src.end();
  await run;
  assert.equal(turn.abort.signal.aborted, false);
  assert.equal(turn.done, true);
  assert.equal(turn.listeners.size, 0);
});

test("stopTurn aborts and hands persistence back to the client", async () => {
  const src = source();
  const turn = startTurn("t-stop", 1);
  void runTurn(turn, src.stream);
  src.push({ type: "start", messageId: "m3" });
  await tick();
  assert.equal(isServerOwnedMessage("t-stop", "m3"), true);
  assert.equal(stopTurn("t-stop"), true);
  assert.equal(turn.abort.signal.aborted, true);
  assert.equal(isServerOwnedMessage("t-stop", "m3"), false);
  src.end();
});

test("a new turn on the same thread aborts the old one", () => {
  const first = startTurn("t-replace", 1);
  const second = startTurn("t-replace", 1);
  assert.equal(first.abort.signal.aborted, true);
  assert.equal(getTurn("t-replace"), second);
});

test("a stop that arrives before its turn starts the turn already stopped", () => {
  assert.equal(stopTurn("t-early", "u1"), true);
  const turn = startTurn("t-early", 1, "u1");
  assert.equal(turn.abort.signal.aborted, true);
  assert.equal(turn.stopped, true);
  const next = startTurn("t-early", 1, "u2");
  assert.equal(next.abort.signal.aborted, false);
});

test("an early stop only applies to the message it names", () => {
  stopTurn("t-other", "u1");
  const turn = startTurn("t-other", 1, "u2");
  assert.equal(turn.abort.signal.aborted, false);
});

test("a stop naming the running turn's message aborts it", () => {
  const turn = startTurn("t-named", 1, "u1");
  assert.equal(stopTurn("t-named", "u1"), true);
  assert.equal(turn.abort.signal.aborted, true);
});
