"use client";

/** Jobs page: background runs (your own; everyone's for admins), with details and cancel. */
import { useCallback, useEffect, useMemo, useState } from "react";
import { registerComponent } from "@/lib/plugins/types";
import { formatElapsed, type ClientJob } from "./job-cards";

type JobDetail = ClientJob & {
  progressLog?: Array<{ line: string; at: string }>;
  input?: unknown;
  threadId: string | null;
  workspaceId: string | null;
  runnerId: string | null;
  usage: unknown;
};

const STATUSES = ["", "queued", "running", "waiting_children", "ok", "error", "timed_out", "cancelled", "orphaned"];

function statusColor(status: string): string {
  if (status === "ok") return "#22c55e";
  if (status === "error") return "#ef4444";
  if (status === "timed_out" || status === "orphaned") return "#f59e0b";
  if (status === "running" || status === "waiting_children") return "var(--fg-accent)";
  return "var(--fg-text-muted)";
}

function JobsView() {
  const [jobs, setJobs] = useState<ClientJob[]>([]);
  const [status, setStatus] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<{ job: JobDetail; children: ClientJob[] } | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams({ all: "1", limit: "100" });
      if (status) q.set("status", status);
      const res = await fetch(`/api/jobs?${q}`);
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
      setJobs(((await res.json()) as { jobs: ClientJob[] }).jobs);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [status]);

  const loadDetail = useCallback(async (id: number) => {
    const res = await fetch(`/api/jobs/${id}`);
    if (res.ok) setDetail(await res.json());
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(t);
  }, [load]);

  const anyLive = useMemo(() => jobs.some((j) => j.live), [jobs]);
  useEffect(() => {
    if (!anyLive) return;
    const iv = window.setInterval(() => {
      void load();
      if (selected) void loadDetail(selected);
    }, 5000);
    return () => window.clearInterval(iv);
  }, [anyLive, load, loadDetail, selected]);

  useEffect(() => {
    if (selected === null) return;
    const t = window.setTimeout(() => void loadDetail(selected), 0);
    return () => window.clearTimeout(t);
  }, [selected, loadDetail]);

  const cancel = async (id: number) => {
    await fetch(`/api/jobs/${id}/cancel`, { method: "POST" });
    await load();
    if (selected === id) await loadDetail(id);
  };

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row" style={{ color: "var(--fg-text)" }}>
      <div className="flex min-h-0 flex-1 flex-col border-r" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <div className="flex items-center gap-2 border-b px-4 py-3" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <h2 className="text-sm font-semibold">Jobs</h2>
          <select
            className="ml-auto rounded border bg-transparent px-2 py-1 text-xs"
            onChange={(e) => setStatus(e.target.value)}
            style={{ borderColor: "var(--fg-elevated-border)" }}
            value={status}
          >
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s || "all statuses"}
              </option>
            ))}
          </select>
          <button className="rounded border px-2 py-1 text-xs hover:opacity-70" onClick={() => void load()} style={{ borderColor: "var(--fg-elevated-border)" }} type="button">
            Refresh
          </button>
        </div>
        {error && <div className="px-4 py-2 text-xs text-red-500">{error}</div>}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {jobs.length === 0 && !error && <div className="px-4 py-6 text-sm opacity-60">No jobs yet.</div>}
          {jobs.map((job) => (
            <button
              className="flex w-full items-center gap-3 border-b px-4 py-2 text-left text-xs transition hover:opacity-80"
              key={job.id}
              onClick={() => setSelected(job.id)}
              style={{ borderColor: "var(--fg-elevated-border)", background: selected === job.id ? "var(--fg-accent-subtle-bg)" : "transparent" }}
              type="button"
            >
              <span className="w-10 shrink-0 tabular-nums opacity-60">#{job.id}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium" style={{ color: "var(--fg-text)" }}>{job.title || job.label}</span>
                <span className="block truncate" style={{ color: "var(--fg-text-muted)" }}>
                  {job.type} · {job.progress?.line || job.summary || job.error || "—"}
                </span>
              </span>
              <span className="shrink-0" style={{ color: statusColor(job.status) }}>{job.status}</span>
              <span className="w-16 shrink-0 text-right tabular-nums opacity-60">{formatElapsed(job.elapsedMs)}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-xs">
        {!detail || detail.job.id !== selected ? (
          <div className="opacity-50">{selected ? "Loading…" : "Select a job."}</div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold">#{detail.job.id} {detail.job.title || detail.job.label}</h3>
              <span style={{ color: statusColor(detail.job.status) }}>{detail.job.status}</span>
              {detail.job.live && !detail.job.cancelRequested && (
                <button className="ml-auto rounded border px-2 py-1 hover:opacity-70" onClick={() => void cancel(detail.job.id)} style={{ borderColor: "var(--fg-elevated-border)" }} type="button">
                  Cancel
                </button>
              )}
            </div>
            <div className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1" style={{ color: "var(--fg-text-muted)" }}>
              <span>Type</span><span>{detail.job.type}</span>
              <span>Attempt</span><span>{detail.job.attempt} of {detail.job.maxAttempts}</span>
              <span>Runner</span><span>{detail.job.runnerId || "—"}</span>
              <span>Created</span><span>{new Date(detail.job.createdAt).toLocaleString()}</span>
              <span>Elapsed</span><span>{formatElapsed(detail.job.elapsedMs)}</span>
              <span>Thread</span><span>{detail.job.threadId || "—"}</span>
              <span>Workspace</span><span>{detail.job.workspaceId || "—"}</span>
            </div>
            {detail.job.summary && <div className="whitespace-pre-wrap" style={{ color: "var(--fg-text)" }}>{detail.job.summary}</div>}
            {detail.job.error && <div className="whitespace-pre-wrap text-red-500">{detail.job.error}</div>}
            {(detail.job.preview || detail.job.artifacts.length > 0) && (
              <div>
                <div className="mb-1 uppercase tracking-wider opacity-60">Published</div>
                {detail.job.preview && (
                  <div><a className="hover:underline" href={detail.job.preview.url} rel="noreferrer" style={{ color: "var(--fg-accent)" }} target="_blank">{detail.job.preview.title || "Review page"}</a></div>
                )}
                {detail.job.preview?.items.map((i) => i.video && (
                  <div key={i.video}><a className="hover:underline" href={i.video} rel="noreferrer" style={{ color: "var(--fg-accent)" }} target="_blank">{i.label}</a></div>
                ))}
                {!detail.job.preview && detail.job.artifacts.map((a) => (
                  <div key={a.code}><a className="hover:underline" href={a.url} rel="noreferrer" style={{ color: "var(--fg-accent)" }} target="_blank">{a.url}</a></div>
                ))}
              </div>
            )}
            {detail.job.outputs.length > 0 && (
              <div>
                <div className="mb-1 uppercase tracking-wider opacity-60">Outputs</div>
                {detail.job.outputs.map((o) => (
                  <div key={o.path}>{o.url ? <a className="hover:underline" href={o.url} rel="noreferrer" style={{ color: "var(--fg-accent)" }} target="_blank">{o.path}</a> : o.path}</div>
                ))}
              </div>
            )}
            {detail.children.length > 0 && (
              <div>
                <div className="mb-1 uppercase tracking-wider opacity-60">Child runs</div>
                {detail.children.map((c) => (
                  <button className="block hover:underline" key={c.id} onClick={() => setSelected(c.id)} type="button">
                    #{c.id} {c.title || c.label} · <span style={{ color: statusColor(c.status) }}>{c.status}</span>
                  </button>
                ))}
              </div>
            )}
            {detail.job.progressLog && detail.job.progressLog.length > 0 && (
              <div>
                <div className="mb-1 uppercase tracking-wider opacity-60">Progress</div>
                {detail.job.progressLog.map((p, i) => (
                  <div key={`${p.at}-${i}`}><span className="tabular-nums opacity-50">{new Date(p.at).toLocaleTimeString()}</span> {p.line}</div>
                ))}
              </div>
            )}
            {detail.job.input !== undefined && (
              <details>
                <summary className="cursor-pointer opacity-60">Input</summary>
                <pre className="mt-1 overflow-x-auto whitespace-pre-wrap">{JSON.stringify(detail.job.input, null, 2)}</pre>
              </details>
            )}
            {detail.job.usage != null && (
              <details>
                <summary className="cursor-pointer opacity-60">Usage</summary>
                <pre className="mt-1 overflow-x-auto whitespace-pre-wrap">{JSON.stringify(detail.job.usage, null, 2)}</pre>
              </details>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

registerComponent("jobs/View", JobsView);
