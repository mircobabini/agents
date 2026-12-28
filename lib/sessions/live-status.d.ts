import type { LiveStep, LiveTask } from "./herdr.js";

export type MergedBackgroundTask = {
  key: string;
  title: string;
  command: string | null;
  startedAt: string | null;
  status: string;
};

export type RunningToolHint = {
  id?: string;
  name?: string;
  summary?: string;
  detail?: string;
  ts?: string | null;
};

export function mergeBackgroundTasks(
  liveTasks?: LiveTask[],
  runningTools?: RunningToolHint[],
  opts?: { allowToolFallback?: boolean },
): MergedBackgroundTask[];

export function parseLive(
  plainLines: string[],
  opts?: { harness?: string | null; agentStatus?: string; stop?: number | null; composerEnd?: number | null; now?: Date },
): {
  state: string;
  verb: string | null;
  elapsed: string | null;
  done_at: string | null;
  shells: number;
  detail?: string;
  tasks?: LiveTask[];
  steps?: LiveStep[];
  recap: string | null;
  raw: string | null;
  now: string;
};

export function screenModel(plainLines: string[], harness?: string | null): string | null;
export function screenContext(plainLines: string[], harness?: string | null): { pct: number; tokens: number | null } | null;
export function dialogText(plainLines: string[], opts?: { max?: number; harness?: string | null }): string | null;
export function assistantSnippet(text: string, max?: number): string | null;
export function stripMarkdown(text: string): string;
