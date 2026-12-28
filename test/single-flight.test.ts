import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type * as SingleFlightModule from "../lib/sessions/single-flight";

register("../scripts/test-ts-loader.mjs", import.meta.url);
const { createSingleFlight }: typeof SingleFlightModule = await import("../lib/sessions/single-flight" + ".ts");

const tick = () => new Promise((r) => setTimeout(r, 0));

function deferredFetch() {
  const calls: Array<{ label: string; resolve: () => void }> = [];
  const make = (label: string) => () => new Promise<void>((resolve) => { calls.push({ label, resolve }); });
  return { calls, make };
}

test("overlapping calls collapse into one in flight plus one trailing run with the latest fn", async () => {
  const sf = createSingleFlight();
  const { calls, make } = deferredFetch();
  sf.run(make("a"));
  await tick();
  sf.run(make("b"));
  sf.run(make("c"));
  sf.run(make("d"));
  await tick();
  assert.deepEqual(calls.map((c) => c.label), ["a"], "only one fetch while the first is in flight");
  calls[0].resolve();
  await tick(); await tick();
  assert.deepEqual(calls.map((c) => c.label), ["a", "d"], "one trailing run, the latest trigger");
  calls[1].resolve();
  await tick(); await tick();
  assert.equal(calls.length, 2);
  assert.equal(sf.busy(), false);
});

test("a failed fetch still releases the slot and runs the trailing call", async () => {
  const sf = createSingleFlight();
  let n = 0;
  let rejectFirst!: (e: Error) => void;
  sf.run(() => new Promise<void>((_r, rej) => { n++; rejectFirst = rej; }));
  await tick();
  sf.run(async () => { n++; });
  rejectFirst(new Error("offline"));
  await tick(); await tick(); await tick();
  assert.equal(n, 2);
  assert.equal(sf.busy(), false);
});

test("a call that never settles is aborted after timeoutMs and the trailing call then runs", async () => {
  const sf = createSingleFlight({ timeoutMs: 30 });
  let aborted = false;
  const ran: string[] = [];
  sf.run((signal) => new Promise<void>((_r, rej) => {
    ran.push("hung");
    signal.addEventListener("abort", () => { aborted = true; rej(new Error("aborted")); });
  }));
  await tick();
  sf.run(async () => { ran.push("next"); });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(aborted, true);
  assert.deepEqual(ran, ["hung", "next"]);
  assert.equal(sf.busy(), false);
});

test("a call older than timeoutMs that ignores its signal is replaced, not waited on", async () => {
  let clock = 0;
  const sf = createSingleFlight({ timeoutMs: 1000, now: () => clock });
  const ran: string[] = [];
  let signalOfHung: AbortSignal | null = null;
  sf.run((signal) => { signalOfHung = signal; ran.push("hung"); return new Promise<void>(() => {}); });
  await tick();
  sf.run(async () => { ran.push("queued"); });
  await tick();
  assert.deepEqual(ran, ["hung"], "still waiting inside the timeout");
  clock = 1000;
  sf.run(async () => { ran.push("fresh"); });
  await tick(); await tick();
  assert.deepEqual(ran, ["hung", "fresh"]);
  assert.equal(signalOfHung!.aborted, true);
  assert.equal(sf.busy(), false);
});

test("reset drops the trailing call and ignores the stale one settling", async () => {
  const sf = createSingleFlight();
  const { calls, make } = deferredFetch();
  sf.run(make("old"));
  await tick();
  sf.run(make("queued"));
  sf.reset();
  sf.run(make("new"));
  await tick();
  assert.deepEqual(calls.map((c) => c.label), ["old", "new"]);
  calls[0].resolve();
  await tick(); await tick();
  assert.equal(sf.busy(), true, "the stale settle must not free the new call's slot");
  calls[1].resolve();
  await tick(); await tick();
  assert.deepEqual(calls.map((c) => c.label), ["old", "new"]);
  assert.equal(sf.busy(), false);
});
