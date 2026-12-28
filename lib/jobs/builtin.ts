import { z } from "zod";
import type { JobTypeDefinition } from "./types";

const PROGRESS_AND_RESULT = [
  "## Reporting",
  "- Progress: after each milestone, append ONE short line to the file named by $JOB_PROGRESS_FILE, e.g. `echo \"Drafted the outline\" >> \"$JOB_PROGRESS_FILE\"`. The user sees these lines live.",
  "- Result: when you finish, write JSON to the file named by $JOB_RESULT_FILE: {\"summary\": \"two or three sentences for the user\", \"files\": [\"workspace-relative paths of outputs\"]}.",
  "- Put user-facing deliverables under artifacts/ so they show up in the chat's file list.",
].join("\n");

/** Generic background agent task: a `claude -p` run in the thread's workspace. */
export const agentTaskJobType: JobTypeDefinition<{ prompt: string; instructions?: string }> = {
  id: "agent:task",
  label: "Agent task",
  description: "A background agent works on a written brief in this chat's project workspace and posts back when done.",
  input: z.object({
    prompt: z.string().min(1).max(20_000).describe("The full brief: what to do and what done looks like"),
    instructions: z.string().max(20_000).optional().describe("Extra constraints or house rules"),
  }),
  executor: "claude",
  effort: "medium",
  timeoutMs: 45 * 60_000,
  maxAttempts: 2,
  allowedProfiles: ["*"],
  workspace: { mode: "thread" },
  prompt: (input, ctx) =>
    [
      "You are running as a background job, not in a live chat. Nobody will answer questions mid-run: make reasonable choices and note them in your summary.",
      `Your current directory is the project workspace${ctx.workspacePath ? ` (${ctx.workspacePath})` : ""}. Work only inside it.`,
      ctx.title ? `Job: ${ctx.title}` : "",
      "## Task",
      input.prompt,
      input.instructions ? `## Instructions\n${input.instructions}` : "",
      PROGRESS_AND_RESULT,
    ]
      .filter(Boolean)
      .join("\n\n"),
};

const ECHO_SCRIPT = `
const fs = require("fs");
const input = JSON.parse(process.env.JOB_INPUT || "{}");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const n = input.lines || 0;
  for (let k = 1; k <= n; k++) {
    fs.appendFileSync(process.env.JOB_PROGRESS_FILE, "step " + k + " of " + n + "\\n");
    await sleep(input.sleepMs || 0);
  }
  if (input.fail) { console.error("failing on request"); process.exit(3); }
  fs.writeFileSync(process.env.JOB_RESULT_FILE, JSON.stringify({ summary: input.message }));
  console.log(input.message);
})();
`;

/** Deterministic test job: prints a message, optional progress lines and delay, optional fan-out. */
export const execEchoJobType: JobTypeDefinition<{ message: string; lines: number; sleepMs: number; fail: boolean; fanout: number }> = {
  id: "exec:echo",
  label: "Echo (test)",
  description: "Test job: echoes a message after writing progress lines.",
  promptHidden: true,
  input: z.object({
    message: z.string().min(1).max(2000),
    lines: z.number().int().min(0).max(20).default(0),
    sleepMs: z.number().int().min(0).max(60_000).default(0),
    fail: z.boolean().default(false),
    fanout: z.number().int().min(0).max(8).default(0),
  }),
  executor: "exec",
  timeoutMs: 5 * 60_000,
  allowedProfiles: ["admin"],
  workspace: { mode: "none" },
  spawns: ["exec:echo"],
  command: () => ["node", "-e", ECHO_SCRIPT],
  children: (input) =>
    Array.from({ length: input.fanout }, (_, i) => ({
      type: "exec:echo",
      title: `${input.message} #${i + 1}`,
      input: { message: `${input.message} #${i + 1}`, lines: input.lines, sleepMs: input.sleepMs, fail: input.fail },
    })),
};

/** In-process test job: runs inside the app, no worker needed. */
export const coreEchoJobType: JobTypeDefinition<{ message: string; fail: boolean }> = {
  id: "core:echo",
  label: "Echo in-process (test)",
  description: "Test job that runs inside the app process.",
  promptHidden: true,
  input: z.object({ message: z.string().min(1).max(2000), fail: z.boolean().default(false) }),
  executor: "in-process",
  timeoutMs: 60_000,
  allowedProfiles: ["admin"],
  async run(input, ctx) {
    ctx.progress(`echoing ${input.message.length} chars`);
    if (input.fail) throw new Error("failing on request");
    return { summary: input.message };
  },
};

export const builtinJobTypes: JobTypeDefinition[] = [agentTaskJobType, execEchoJobType, coreEchoJobType];
