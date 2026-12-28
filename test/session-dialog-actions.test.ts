// Service + route validation tests for semantic session dialog actions.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ServiceModule from "../lib/sessions/service";

const tmp = mkdtempSync(join(tmpdir(), "dialog-actions-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.HERDR_BIN = "/bin/false";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { performSessionDialogAction, SessionError }: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const { parseDialogActionBody } = await import("../app/api/sessions/[threadId]/answer/route" + ".ts");
const { DIALOG_ANSWER_MAX_CHARS } = await import("../lib/sessions/dialog" + ".ts");

after(() => rmSync(tmp, { recursive: true, force: true }));

const fakeSession = {
  thread_id: "t1",
  pane_id: "w1:p1",
  tab_id: "w1:t1",
  herdr_workspace_id: "w1",
  harness: "claude",
  model: null,
  cwd: "/tmp",
  workspace_id: null,
  agent_id: null,
  created_at: "2026-11-27 00:00:00",
  closed_at: null,
  pending_prompt: null,
  transcript_source: null,
  transcript_path: null,
  last_status: "blocked",
  terminal_id: "term_1",
  client_id: null,
  native_session_id: null,
  skip_permissions: 1,
  continued_in: null,
  herdr_server: null,
} as ServiceModule.AgentSession;

const CLAUDE_DIALOG = [
  "←  ☐ Color  ☐ Size  ✔ Submit  →",
  "",
  "Pick a color?",
  "",
  "❯ 1. Red",
  "     Warm",
  "  2. Blue",
  "     Cool",
  "  3. Type something.",
  "  4. Chat about this",
  "",
  "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
].join("\n");

const CHAT_ONLY_DIALOG = [
  "Pick a color?",
  "❯ 1. Red",
  "  2. Blue",
  "  3. Chat about this",
  "Enter to select · Esc to cancel",
].join("\n");

function makeDeps(screen: Record<string, unknown>, opts: { afterScreen?: Record<string, unknown>; readScreens?: Record<string, unknown>[]; onPrompt?: (text: string) => void; onSteps?: (steps: unknown[]) => void } = {}): ServiceModule.DialogActionDeps {
  let reads = 0;
  return {
    openSession: () => fakeSession,
    boundPane: async () => ({ pane_id: "w1:p1", terminal_id: "term_1" }),
    actOnDialog: (async (_paneId: string, plan: (scr: Record<string, unknown>) => Promise<{ steps: unknown[]; meta?: unknown } | null> | { steps: unknown[]; meta?: unknown } | null) => {
      const planned = await plan(screen);
      if (!planned) return { sent: false, screen };
      opts.onSteps?.(planned.steps);
      return { sent: true, screen: opts.afterScreen ?? { status: "idle", dialog_text: null }, meta: planned.meta };
    }) as ServiceModule.DialogActionDeps["actOnDialog"],
    readPane: (async () => {
      const list = opts.readScreens ?? [{ status: "idle", dialog_text: null }];
      return list[Math.min(reads++, list.length - 1)];
    }) as ServiceModule.DialogActionDeps["readPane"],
    promptSession: (async (_tid: string, text: string) => {
      opts.onPrompt?.(text);
      return { ok: true };
    }) as ServiceModule.DialogActionDeps["promptSession"],
    publishInboxChange: () => {},
    sleep: async () => {},
  };
}

test("performSessionDialogAction rejects stale question or stale step with 409 dialog_changed", async () => {
  const screen = { status: "blocked", harness: "claude", dialog_text: CLAUDE_DIALOG, dialog_active_tab: 0, dialog_questions: null };
  await assert.rejects(
    () => performSessionDialogAction("t1", { action: "pick", index: 0, question: "Different question?" }, 1, makeDeps(screen)),
    (err: unknown) => err instanceof SessionError && err.status === 409 && err.code === "dialog_changed",
  );
  await assert.rejects(
    () => performSessionDialogAction("t1", { action: "pick", index: 0, question: "Pick a color?", step: 1 }, 1, makeDeps(screen)),
    (err: unknown) => err instanceof SessionError && err.status === 409 && err.code === "dialog_changed",
  );
  // Whitespace-normalized question match passes cleanly (e.g. wrapped screen vs JSONL text).
  const sent: unknown[][] = [];
  const ok = await performSessionDialogAction("t1", { action: "pick", index: 1, question: "Pick  a\ncolor?", step: 0 }, 1, makeDeps(screen, { onSteps: (s) => sent.push(s) }));
  assert.equal(ok.via, "pick");
  assert.deepEqual(sent[0], ["Down", "Enter"]);
});

test("performSessionDialogAction returns 409 invalid_dialog_action for unavailable actions", async () => {
  const screen = { status: "blocked", harness: "claude", dialog_text: CLAUDE_DIALOG, dialog_active_tab: 0, dialog_questions: null };
  await assert.rejects(
    () => performSessionDialogAction("t1", { action: "pick", index: 9, question: "Pick a color?" }, 1, makeDeps(screen)),
    (err: unknown) => err instanceof SessionError && err.status === 409 && err.code === "invalid_dialog_action",
  );
  await assert.rejects(
    () => performSessionDialogAction("t1", { action: "submit_review", question: "Pick a color?" }, 1, makeDeps(screen)),
    (err: unknown) => err instanceof SessionError && err.status === 409 && err.code === "invalid_dialog_action",
  );
});

test("performSessionDialogAction falls back custom answer to chat when no freeText row exists", async () => {
  const screen = { status: "blocked", harness: "claude", dialog_text: CHAT_ONLY_DIALOG, dialog_active_tab: null, dialog_questions: null };
  const prompts: string[] = [];
  const steps: unknown[][] = [];
  const res = await performSessionDialogAction(
    "t1",
    { action: "custom", text: "Let's try yellow", question: "Pick a color?" },
    7,
    makeDeps(screen, {
      afterScreen: { status: "blocked", dialog_text: CHAT_ONLY_DIALOG },
      readScreens: [{ status: "blocked" }, { status: "idle" }],
      onPrompt: (t) => prompts.push(t),
      onSteps: (s) => steps.push(s),
    }),
  );
  assert.equal(res.via, "chat");
  assert.deepEqual(steps[0], ["Down", "Down", "Enter"]);
  assert.deepEqual(prompts, ["Let's try yellow"]);
});

test("performSessionDialogAction throws 409 dialog_stuck when chat fallback never closes the dialog", async () => {
  const screen = { status: "blocked", harness: "claude", dialog_text: CHAT_ONLY_DIALOG, dialog_active_tab: null, dialog_questions: null };
  await assert.rejects(
    () =>
      performSessionDialogAction(
        "t1",
        { action: "custom", text: "Let's discuss", question: "Pick a color?" },
        7,
        makeDeps(screen, {
          afterScreen: { status: "blocked", dialog_text: CHAT_ONLY_DIALOG },
          readScreens: [{ status: "blocked" }],
        }),
      ),
    (err: unknown) => err instanceof SessionError && err.status === 409 && err.code === "dialog_stuck",
  );
});

test("parseDialogActionBody validates every action payload and rejects invalid inputs", () => {
  // Legacy custom answer (action omitted)
  assert.deepEqual(parseDialogActionBody({ text: "Purple", question: "Color?" }), {
    req: { action: "custom", text: "Purple", question: "Color?", step: null },
  });
  // Explicit actions
  assert.deepEqual(parseDialogActionBody({ action: "pick", index: 2, step: 0 }), {
    req: { action: "pick", index: 2, question: null, step: 0 },
  });
  assert.deepEqual(parseDialogActionBody({ action: "step", index: 1 }), {
    req: { action: "step", index: 1, question: null, step: null },
  });
  for (const simple of ["advance", "back", "submit_review", "cancel"]) {
    assert.deepEqual(parseDialogActionBody({ action: simple }), {
      req: { action: simple, question: null, step: null },
    });
  }
  assert.deepEqual(parseDialogActionBody({ action: "chat", text: "Discuss" }), {
    req: { action: "chat", text: "Discuss", question: null, step: null },
  });
  assert.deepEqual(parseDialogActionBody({ action: "chat" }), {
    req: { action: "chat", text: null, question: null, step: null },
  });

  // Invalid cases
  assert.deepEqual(parseDialogActionBody({ action: "pick", index: 51 }), { error: "index must be an integer from 0 to 50" });
  assert.deepEqual(parseDialogActionBody({ action: "step", index: -1 }), { error: "index must be an integer from 0 to 50" });
  assert.deepEqual(parseDialogActionBody({ action: "pick", index: 1.5 }), { error: "index must be an integer from 0 to 50" });
  // Past the inline size a long answer goes as a file; only past the answer limit is it refused.
  assert.equal("req" in parseDialogActionBody({ action: "custom", text: "x".repeat(8001) }), true);
  const tooLong = parseDialogActionBody({ action: "custom", text: "x".repeat(DIALOG_ANSWER_MAX_CHARS + 1) });
  assert.equal("error" in tooLong && tooLong.status, 413);
  assert.equal("error" in tooLong && tooLong.code, "text_too_long");
  assert.equal("error" in parseDialogActionBody({ action: "chat", text: "x".repeat(DIALOG_ANSWER_MAX_CHARS + 1) }), true);
  assert.deepEqual(parseDialogActionBody({ action: "chat", text: 123 }), { error: "text must be a string" });
  assert.deepEqual(parseDialogActionBody({ action: "bogus" }), { error: "Unsupported dialog action" });
});
