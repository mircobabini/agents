/**
 * `jobs` tool group — queue and track background jobs from chat.
 *
 * Built per-request: thread, agent, and user come from the tool context, never
 * from the model, so a job always lands in (and posts back to) this chat.
 * Authorization (allowedProfiles + jobs:<pattern> capability) is enforced in
 * lib/jobs/service.ts at enqueue.
 */
import { tool } from "ai";
import { z } from "zod";
import type { ToolResolveContext } from "./index";
import { getDb } from "@/lib/db";
import { registerJobsPromptSection } from "@/lib/jobs/prompt";
import {
  afterTransition,
  canUserCancelRun,
  canUserReadRun,
  enqueueJob,
  getJobUser,
  JobError,
  serializeRun,
} from "@/lib/jobs/service";
import { cancelRun, getRun, listRuns } from "@/lib/jobs/store";

registerJobsPromptSection();

function brief(run: ReturnType<typeof serializeRun>) {
  return {
    runId: run.id,
    type: run.type,
    title: run.title,
    status: run.status,
    attempt: run.attempt,
    progress: run.progress?.line ?? null,
    summary: run.summary,
    outputs: run.outputs.map((o) => o.path),
    error: run.error,
    elapsedSeconds: run.elapsedMs === null ? null : Math.round(run.elapsedMs / 1000),
  };
}

export function createJobTools(ctx: ToolResolveContext = {}) {
  const userId = ctx.user?.userId;
  const who = () => (userId ? getJobUser(userId) : null);

  return {
    queueJob: tool({
      description:
        "Queue a background job (see 'Background jobs' in your instructions for the types and their input fields). " +
        "It runs after this turn in this chat's workspace and posts its result back here. " +
        "Confirm the brief with the user first; the job can't ask questions.",
      inputSchema: z.object({
        type: z.string().describe("Job type id, e.g. 'agent:task'"),
        input: z.record(z.string(), z.unknown()).describe("Input object matching the job type's fields"),
        title: z.string().max(200).optional().describe("Short human title shown on the job card"),
      }),
      execute: async ({ type, input, title }) => {
        if (!userId) return { error: "Not authenticated." };
        try {
          const run = enqueueJob({
            userId,
            type,
            input,
            title,
            threadId: ctx.threadId ?? null,
            agentSlug: ctx.agentSlug ?? null,
            trigger: "chat",
          });
          return {
            action: "job_queued",
            ...brief(serializeRun(run)),
            workspaceId: run.workspace_id,
            note: "Queued. Tell the user it's running in the background and the result will be posted in this chat.",
          };
        } catch (error) {
          if (error instanceof JobError) return { error: error.message, ...(error.issues ? { issues: error.issues } : {}) };
          throw error;
        }
      },
    }),

    getJob: tool({
      description: "Status of one background job: status, latest progress line, summary, outputs, error.",
      inputSchema: z.object({ id: z.number().int().describe("Job run id (runId from queueJob)") }),
      execute: async ({ id }) => {
        const user = who();
        const run = getRun(getDb(), id);
        if (!user || !run || !canUserReadRun(user, run)) return { error: `Job ${id} not found.` };
        const s = serializeRun(run);
        return { ...brief(s), recentProgress: s.recentProgress.map((p) => p.line) };
      },
    }),

    listJobs: tool({
      description: "List background jobs in this chat (or your recent jobs when there's no chat), newest first.",
      inputSchema: z.object({
        status: z.array(z.enum(["queued", "running", "waiting_children", "ok", "error", "timed_out", "cancelled", "orphaned"])).optional(),
      }),
      execute: async ({ status }) => {
        const user = who();
        if (!user) return { error: "Not authenticated." };
        const runs = listRuns(getDb(), {
          threadId: ctx.threadId ?? undefined,
          userId: ctx.threadId ? undefined : user.userId,
          statuses: status,
          topLevelOnly: true,
          limit: 20,
        }).filter((r) => canUserReadRun(user, r));
        return { count: runs.length, jobs: runs.map((r) => brief(serializeRun(r))) };
      },
    }),

    cancelJob: tool({
      description: "Cancel a queued or running background job (and its child jobs). Only when the user asks.",
      inputSchema: z.object({ id: z.number().int() }),
      execute: async ({ id }) => {
        const user = who();
        const run = getRun(getDb(), id);
        if (!user || !run || !canUserReadRun(user, run)) return { error: `Job ${id} not found.` };
        if (!canUserCancelRun(user, run)) return { error: "Only the person who queued it (or an admin) can cancel it." };
        const out = cancelRun(getDb(), id);
        if (!out.ok) return { error: `Job ${id} is already ${out.status}.` };
        await afterTransition(id);
        return { action: "job_cancel_requested", runId: id, status: getRun(getDb(), id)!.status };
      },
    }),
  };
}
