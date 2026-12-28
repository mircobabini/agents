import type { ZodType } from "zod";

export type SchedulerRunContext = {
  signal: AbortSignal;
  jobId: number;
  runId: number;
  log(line: string): void;
};

export interface SchedulerJobType {
  id: string;
  label: string;
  description?: string;
  /** Repo-relative path to the module implementing run(); fed to the describe LLM. */
  sourcePath?: string;
  /** Feature flag (lib/features.ts) that must be on for runs to execute. */
  feature?: string;
  configSchema: ZodType;
  defaults: object;
  maxRuntimeMs: number;
  run(
    config: unknown,
    ctx: SchedulerRunContext,
  ): Promise<{ status?: "ok" | "partial"; summary: string }>;
}
