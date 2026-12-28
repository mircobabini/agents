"use client";

/**
 * Live job cards for the chat thread. JobsProvider polls
 * GET /api/jobs?thread=<id> every 4s while any job in the thread is live (or a
 * card references a job it hasn't loaded yet) and calls onSettled when a job
 * it saw live reaches a final state, so the workspace can pull in the
 * completion message the app posted.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

export type ClientJob = {
  id: number;
  type: string;
  label: string;
  title: string | null;
  status: string;
  live: boolean;
  attempt: number;
  maxAttempts: number;
  cancelRequested: boolean;
  progress: { line: string; percent?: number; at: string } | null;
  recentProgress: Array<{ line: string; percent?: number; at: string }>;
  summary: string | null;
  outputs: Array<{ path: string; url: string | null }>;
  artifacts: Array<{ code: string; url: string }>;
  /** Page link plus labelled videos (e.g. a video job's review page and options). */
  preview?: { url: string; title: string | null; items: Array<{ label: string; video: string | null; poster: string | null }> } | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number | null;
  requestedBy: number | null;
};

type JobsCtx = {
  jobs: Map<number, ClientJob>;
  track(id: number): void;
  cancel(id: number): Promise<void>;
};

const JobsContext = createContext<JobsCtx | null>(null);
const POLL_MS = 4000;

export function JobsProvider({ threadId, onSettled, children }: { threadId: string; onSettled?: (job: ClientJob) => void; children: ReactNode }) {
  const [jobs, setJobs] = useState<Map<number, ClientJob>>(new Map());
  // Ids a card asked for that the last poll didn't return, with tries left.
  const [wanted, setWanted] = useState<Map<number, number>>(new Map());
  const liveSeen = useRef<Set<number>>(new Set());
  const onSettledRef = useRef(onSettled);
  useEffect(() => {
    onSettledRef.current = onSettled;
  }, [onSettled]);

  const load = useCallback(async () => {
    if (!threadId) return;
    try {
      const res = await fetch(`/api/jobs?thread=${encodeURIComponent(threadId)}&limit=50`);
      if (!res.ok) return;
      const data = (await res.json()) as { jobs?: ClientJob[] };
      const next = new Map<number, ClientJob>();
      for (const job of data.jobs ?? []) next.set(job.id, job);
      for (const job of next.values()) {
        if (job.live) liveSeen.current.add(job.id);
        else if (liveSeen.current.has(job.id)) {
          liveSeen.current.delete(job.id);
          onSettledRef.current?.(job);
        }
      }
      setJobs(next);
      setWanted((prev) => {
        if (!prev.size) return prev;
        const rest = new Map<number, number>();
        for (const [id, tries] of prev) if (!next.has(id) && tries > 1) rest.set(id, tries - 1);
        return rest;
      });
    } catch {
      // transient; next poll retries
    }
  }, [threadId]);

  useEffect(() => {
    liveSeen.current = new Set();
    const t = window.setTimeout(() => {
      setJobs(new Map());
      setWanted(new Map());
      void load();
    }, 0);
    return () => window.clearTimeout(t);
  }, [threadId, load]);

  const anyLive = useMemo(() => [...jobs.values()].some((j) => j.live), [jobs]);
  useEffect(() => {
    if (!anyLive && wanted.size === 0) return;
    const iv = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(iv);
  }, [anyLive, wanted, load]);

  const track = useCallback((id: number) => {
    setWanted((prev) => (prev.has(id) ? prev : new Map(prev).set(id, 5)));
  }, []);

  const cancel = useCallback(
    async (id: number) => {
      await fetch(`/api/jobs/${id}/cancel`, { method: "POST" }).catch(() => {});
      await load();
    },
    [load],
  );

  const value = useMemo(() => ({ jobs, track, cancel }), [jobs, track, cancel]);
  return <JobsContext.Provider value={value}>{children}</JobsContext.Provider>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Job run ids referenced by a message: queueJob tool results and data-job parts. */
export function jobRefsFromParts(parts: unknown[] | undefined): Array<{ id: number; compact: boolean }> {
  const out: Array<{ id: number; compact: boolean }> = [];
  const seen = new Set<number>();
  for (const p of (parts ?? []) as any[]) {
    let id: unknown = null;
    let compact = false;
    if (p?.type === "tool-queueJob" || (p?.type === "dynamic-tool" && p?.toolName === "queueJob")) id = p?.output?.runId;
    else if (p?.type === "data-job") {
      id = p?.data?.runId;
      compact = true;
    }
    if (typeof id === "number" && !seen.has(id)) {
      seen.add(id);
      out.push({ id, compact });
    }
  }
  return out;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export function JobCards({ parts }: { parts: unknown[] | undefined }) {
  const refs = jobRefsFromParts(parts);
  if (!refs.length) return null;
  return (
    <div className="my-2 flex flex-col gap-2">
      {refs.map((r) => (
        <JobCard id={r.id} key={r.id} compact={r.compact} />
      ))}
    </div>
  );
}

const STATUS_STYLE: Record<string, { label: string; color: string }> = {
  queued: { label: "Queued", color: "var(--fg-text-muted)" },
  running: { label: "Running", color: "var(--fg-accent)" },
  waiting_children: { label: "Waiting on steps", color: "var(--fg-accent)" },
  ok: { label: "Done", color: "#22c55e" },
  error: { label: "Failed", color: "#ef4444" },
  timed_out: { label: "Timed out", color: "#f59e0b" },
  cancelled: { label: "Cancelled", color: "var(--fg-text-dim)" },
  orphaned: { label: "Lost", color: "#f59e0b" },
};

export function formatElapsed(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const iv = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(iv);
  }, [active]);
  return now;
}

export function JobCard({ id, compact = false }: { id: number; compact?: boolean }) {
  const ctx = useContext(JobsContext);
  const job = ctx?.jobs.get(id) ?? null;
  const track = ctx?.track;
  useEffect(() => {
    if (!job && track) track(id);
  }, [job, id, track]);
  const now = useNow(Boolean(job?.live));
  const [cancelling, setCancelling] = useState(false);

  const boxStyle = { borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-muted)" };
  if (!job) {
    return (
      <div className="rounded-lg border px-3 py-2 text-xs" style={boxStyle}>
        Background job #{id}…
      </div>
    );
  }
  const st = STATUS_STYLE[job.status] ?? { label: job.status, color: "var(--fg-text-muted)" };
  const startMs = Date.parse(job.startedAt || job.createdAt);
  const elapsed = job.live && Number.isFinite(startMs) ? now - startMs : job.elapsedMs;
  const lines = compact ? [] : job.recentProgress.slice(-3);
  const percent = job.progress?.percent;

  return (
    <div className="rounded-lg border px-3 py-2 text-xs" style={boxStyle} data-job-id={job.id}>
      <div className="flex items-center gap-2">
        {job.live ? (
          <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" style={{ color: st.color }} />
        ) : (
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: st.color }} />
        )}
        <span className="min-w-0 truncate font-medium" style={{ color: "var(--fg-text)" }}>
          {job.title || job.label}
        </span>
        <span className="shrink-0" style={{ color: st.color }}>
          {job.cancelRequested && job.live ? "Cancelling…" : st.label}
        </span>
        {typeof percent === "number" && job.live && <span className="shrink-0">{Math.round(percent)}%</span>}
        <span className="ml-auto shrink-0 tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
          {formatElapsed(elapsed ?? null)}
          {job.attempt > 1 ? ` · try ${job.attempt}/${job.maxAttempts}` : ""}
        </span>
        {job.live && !job.cancelRequested && !compact && ctx && (
          <button
            className="shrink-0 rounded px-1.5 py-0.5 transition hover:opacity-70"
            disabled={cancelling}
            onClick={async () => {
              setCancelling(true);
              await ctx.cancel(job.id);
              setCancelling(false);
            }}
            style={{ color: "var(--fg-text-muted)", border: "1px solid var(--fg-elevated-border)" }}
            title="Cancel this job"
            type="button"
          >
            Cancel
          </button>
        )}
      </div>
      {lines.length > 0 && (
        <div className="mt-1.5 flex flex-col gap-0.5 pl-5">
          {lines.map((l, i) => (
            <div className="truncate" key={`${l.at}-${i}`} style={{ opacity: i === lines.length - 1 ? 1 : 0.6 }} title={l.line}>
              {l.line}
            </div>
          ))}
        </div>
      )}
      {!job.live && job.status !== "ok" && job.error && job.status !== "cancelled" && (
        <div className="mt-1.5 pl-5" style={{ color: "#ef4444" }}>
          {job.error.slice(0, 300)}
        </div>
      )}
      {!job.live && job.preview && <JobPreview preview={job.preview} showVideos={compact} />}
      {!job.live && !job.preview && (job.outputs.length > 0 || job.artifacts.length > 0) && (
        <div className="mt-1.5 flex flex-wrap gap-1.5 pl-5">
          {job.outputs.slice(0, 12).map((o) =>
            o.url ? (
              <a className="rounded border px-1.5 py-0.5 underline-offset-2 hover:underline" href={o.url} key={o.path} rel="noreferrer" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-accent)" }} target="_blank">
                {o.path.replace(/^artifacts\//, "")}
              </a>
            ) : (
              <span className="rounded border px-1.5 py-0.5" key={o.path} style={{ borderColor: "var(--fg-elevated-border)" }}>
                {o.path}
              </span>
            ),
          )}
          {job.artifacts.map((a) => (
            <a className="rounded border px-1.5 py-0.5 hover:underline" href={a.url} key={a.code} rel="noreferrer" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-accent)" }} target="_blank">
              /artifacts/{a.code}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

/** Finished job with a published page: the page link, and (in the completion message) its videos. */
function JobPreview({ preview, showVideos }: { preview: NonNullable<ClientJob["preview"]>; showVideos: boolean }) {
  const videos = preview.items.filter((i) => i.video);
  return (
    <div className="mt-2 pl-5">
      <a
        className="inline-block rounded border px-2 py-1 font-medium hover:underline"
        href={preview.url}
        rel="noreferrer"
        style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-accent)" }}
        target="_blank"
      >
        Open review page{preview.title ? `: ${preview.title}` : ""}
      </a>
      {showVideos && videos.length > 0 && (
        <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {videos.map((item) => (
            <figure className="m-0 min-w-0" key={item.video!}>
              <video
                className="block w-full rounded"
                controls
                playsInline
                poster={item.poster ?? undefined}
                preload="none"
                src={item.video!}
                style={{ aspectRatio: "16 / 9", background: "#000" }}
              />
              <figcaption className="mt-0.5 truncate" title={item.label}>
                {item.label}
              </figcaption>
            </figure>
          ))}
        </div>
      )}
      {!showVideos && videos.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1.5">
          {videos.map((item) => (
            <a className="rounded border px-1.5 py-0.5 hover:underline" href={item.video!} key={item.video!} rel="noreferrer" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-accent)" }} target="_blank">
              {item.label}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
