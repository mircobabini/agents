// Which reply gets the Archive link after /done (lib/sessions/wrap-up.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register("../scripts/test-ts-loader.mjs", import.meta.url);
const { wrapUpReply } = await import("../lib/sessions/wrap-up" + ".ts");

const u = (id: string, text: string) => ({ id, role: "user", text });
const a = (id: string, text = "ok") => ({ id, role: "assistant", text });
const t = (id: string) => ({ id, role: "tool", text: "" });

test("the last assistant reply after /done gets the link", () => {
  assert.deepEqual(wrapUpReply([u("1", "fix it"), a("2"), u("3", "/done"), a("4"), t("5"), a("6")]), { id: "6", latest: true });
  assert.deepEqual(wrapUpReply([u("1", "/done wrap the icon work"), a("2")]), { id: "2", latest: true });
});

test("no link without /done, before its reply, or for look-alikes", () => {
  assert.equal(wrapUpReply([u("1", "fix it"), a("2")]), null);
  assert.equal(wrapUpReply([u("1", "/done"), t("2")]), null);
  assert.equal(wrapUpReply([u("1", "/doneish"), a("2")]), null);
  assert.equal(wrapUpReply([u("1", "we are /done"), a("2")]), null);
});

test("chatting on after /done keeps the link on the /done reply", () => {
  assert.deepEqual(wrapUpReply([u("1", "/done"), a("2"), u("3", "one more thing"), a("4")]), { id: "2", latest: false });
  // A second /done moves it to the newer reply.
  assert.deepEqual(wrapUpReply([u("1", "/done"), a("2"), u("3", "/done"), a("4")]), { id: "4", latest: true });
});

test("asking the agent to run /done counts too: the done skill call marks the turn", () => {
  const skill = (id: string, summary: string) => ({ id, role: "tool", text: "", tool: { name: "Skill", summary } });
  assert.deepEqual(wrapUpReply([u("1", "okay run /done now for reals"), a("2", "on it"), skill("3", "done"), t("4"), a("5", "wrapped")]), { id: "5", latest: true });
  assert.equal(wrapUpReply([u("1", "run the checkpoint"), skill("2", "checkpoint"), a("3")]), null);
  // Other tools named like the skill don't count.
  assert.equal(wrapUpReply([u("1", "go"), { id: "2", role: "tool", text: "", tool: { name: "Bash", summary: "done" } }, a("3")]), null);
  // Chatting on after a skill-run wrap-up keeps the link on that turn's reply.
  assert.deepEqual(wrapUpReply([u("1", "wrap it up"), skill("2", "done"), a("3"), u("4", "one more"), a("5")]), { id: "3", latest: false });
});

test("namespaced or capitalized done skills count; a queued prompt mid-turn doesn't lose the link", () => {
  const skill = (id: string, summary: string) => ({ id, role: "tool", text: "", tool: { name: "Skill", summary } });
  assert.deepEqual(wrapUpReply([u("1", "wrap up"), skill("2", "botley:done"), a("3")]), { id: "3", latest: true });
  assert.deepEqual(wrapUpReply([u("1", "wrap up"), skill("2", "Done"), a("3")]), { id: "3", latest: true });
  // The queued prompt lands as its own user item before the wrap-up reply.
  assert.deepEqual(wrapUpReply([u("1", "run /done"), skill("2", "done"), u("3", "also this"), a("4", "wrapped")]), { id: "4", latest: true });
});
