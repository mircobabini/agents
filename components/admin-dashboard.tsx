"use client";

import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { applyFilters } from "@/lib/plugins/hooks";
import { featureAllows, useFeatures } from "@/lib/features-client";
import { getComponent, type DashboardWidget } from "@/lib/plugins/types";
import { UsageWidgetCard, UsageWidgetDetail } from "./admin-usage-widget";

type DashboardChat = {
  id: string;
  title: string | null;
  model: string | null;
  skill_id: string | null;
  voice_id: string | null;
  mode: string | null;
  starred: number;
  created_at: string;
  updated_at: string;
  user_id: number | null;
  user_email: string | null;
  user_name: string | null;
  project_name: string | null;
  message_count: number;
  artifact_count: number;
};

type DashboardArtifact = {
  id: string;
  thread_id: string;
  path: string;
  title: string | null;
  content?: string | null;
  content_type: string | null;
  updated_at: string;
  thread_title: string | null;
  project_name?: string | null;
  user_email: string | null;
  user_name: string | null;
};

type DashboardUser = {
  id: number;
  email: string;
  name: string | null;
  role: string;
  last_login: string | null;
  thread_count: number;
  last_thread_at: string | null;
};

export type AdminDashboardData = {
  stats: {
    totalUsers: number;
    totalThreads: number;
    threadsToday: number;
    threadsThisWeek: number;
    totalMessages: number;
    messagesToday: number;
    messagesThisWeek: number;
    totalArtifacts: number;
    artifactsThisWeek: number;
    loadedPlugins: number;
    warnings: number;
  };
  recentChats: DashboardChat[];
  recentArtifacts: DashboardArtifact[];
  users: DashboardUser[];
  topModels: Array<{ model: string; count: number }>;
  usage: {
    totals: UsageSummary;
    byModel: UsageSummary[];
  };
  usagePeriodDays: number;
  plugins: Array<{ name: string; label: string; description: string | null }>;
  fileInbox: {
    enabled: boolean;
    path: string | null;
    fileCount: number;
  };
  system: {
    now: string;
    nodeEnv: string | null;
    automemConfigured: boolean;
    autohubConfigured: boolean;
    build: { timestamp: string | null; sha: string | null; branch: string | null };
  };
  warnings: string[];
};

type UsageSummary = {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

type AdminDashboardProps = {
  currentUser: { email: string; role: string } | null;
  selectedWidgetId: string | null;
  compactWidgetIds: string[];
  usagePeriod: number;
  onSelectWidget: (widgetId: string | null) => void;
  onOpenUsageTab?: (tab: "overview" | "models" | "configure") => void;
  onToggleCompact: (widgetId: string) => void;
  onOpenThread: (threadId: string, artifactPath?: string) => void;
  onDataLoad?: (data: AdminDashboardData | null) => void;
};

const CORE_WIDGETS: DashboardWidget[] = [
  { id: "chats", title: "Recent Chats", description: "Browse chats across users.", compactLabel: "chats", position: 10 },
  { id: "file-inbox", title: "File Inbox", description: "Drop files for external processing.", compactLabel: "inbox", position: 15, adminOnly: true },
  { id: "artifacts", title: "Recent Artifacts", description: "See generated files and documents.", compactLabel: "files", position: 20 },
  { id: "usage", title: "Usage", description: "Message and model activity.", compactLabel: "usage", position: 30 },
  { id: "plugins", title: "Plugins", description: "Loaded dashboard-capable extensions.", compactLabel: "plugins", position: 40 },
  { id: "system", title: "System Health", description: "Provider and runtime status.", compactLabel: "health", position: 50 },
  { id: "attention", title: "Attention Needed", description: "Configuration warnings and setup gaps.", compactLabel: "alerts", position: 60 },
];

function formatRelative(iso?: string | null): string {
  if (!iso) return "never";
  const date = new Date(iso);
  const diff = Date.now() - date.getTime();
  if (!Number.isFinite(diff)) return iso;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function userLabel(chat: { user_name?: string | null; user_email?: string | null }) {
  return chat.user_name || chat.user_email || "Unknown user";
}

function widgetMetric(id: string, data: AdminDashboardData): string {
  if (id === "chats") return data.stats.threadsToday.toLocaleString();
  if (id === "file-inbox") return data.fileInbox.fileCount.toLocaleString();
  if (id === "artifacts") return data.stats.artifactsThisWeek.toLocaleString();
  if (id === "usage") return (data.usage.totals.inputTokens + data.usage.totals.outputTokens).toLocaleString();
  if (id === "plugins") return data.stats.loadedPlugins.toLocaleString();
  if (id === "system") return data.system.autohubConfigured ? "Hub" : "Direct";
  if (id === "attention") return data.stats.warnings.toLocaleString();
  return "";
}

function widgetSubtitle(id: string, data: AdminDashboardData): string {
  if (id === "chats") return `${data.stats.threadsToday} today · ${data.stats.threadsThisWeek} this week`;
  if (id === "file-inbox") return `${data.fileInbox.fileCount} file${data.fileInbox.fileCount === 1 ? "" : "s"} waiting`;
  if (id === "artifacts") return `${data.stats.artifactsThisWeek} updated this week`;
  if (id === "usage") return `${data.usage.totals.calls} measured responses · past ${data.usagePeriodDays} day${data.usagePeriodDays === 1 ? "" : "s"}`;
  if (id === "plugins") return data.plugins.map((p) => p.label).slice(0, 3).join(", ") || "No loaded plugins";
  if (id === "system") return `AutoHub ${data.system.autohubConfigured ? "configured" : "off"} · AutoMem ${data.system.automemConfigured ? "configured" : "off"}`;
  if (id === "attention") return data.warnings[0] || "No setup warnings";
  return "";
}

export function AdminDashboard({
  currentUser,
  selectedWidgetId,
  compactWidgetIds,
  usagePeriod,
  onSelectWidget,
  onOpenUsageTab,
  onToggleCompact,
  onOpenThread,
  onDataLoad,
}: AdminDashboardProps) {
  const [data, setData] = useState<AdminDashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const compactSet = useMemo(() => new Set(compactWidgetIds), [compactWidgetIds]);
  const { isEnabled: featureEnabled } = useFeatures();

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/admin/dashboard?period=${usagePeriod}`)
      .then((response) => response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`)))
      .then((payload: AdminDashboardData) => {
        if (cancelled) return;
        setData(payload);
        onDataLoad?.(payload);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Unable to load dashboard.");
        onDataLoad?.(null);
      });
    return () => { cancelled = true; };
  }, [onDataLoad, usagePeriod]);

  if (currentUser?.role !== "admin") {
    return <DashboardEmpty title="Admin only" body="The dashboard is only available to admin users." />;
  }
  if (error) {
    return <DashboardEmpty title="Dashboard unavailable" body={error} />;
  }
  if (!data) {
    return <DashboardEmpty title="Loading dashboard" body="Collecting chats, artifacts, plugins, and system status." />;
  }

  const usageSpendOn = featureEnabled("dashboard.usage_spend");
  const widgets = applyFilters("dashboard:widgets", CORE_WIDGETS, { data, currentUser })
    .filter((widget) => !widget.adminOnly || currentUser.role === "admin")
    .filter((widget) => featureAllows(widget, featureEnabled))
    .filter((widget) => widget.id !== "file-inbox" || data.fileInbox.enabled)
    .map((widget) =>
      widget.id === "usage" && usageSpendOn
        ? { ...widget, title: "Usage & Spend", description: "Provider quotas, daily costs, and model activity." }
        : widget,
    )
    .sort((a, b) => (a.position ?? 50) - (b.position ?? 50));
  const normalWidgets = widgets.filter((widget) => !compactSet.has(widget.id));
  const compactWidgets = widgets.filter((widget) => compactSet.has(widget.id));

  return (
    <div className="flex-1 overflow-y-auto px-5 py-5">
      <div className="mx-auto flex max-w-6xl flex-col gap-5">
        {compactWidgets.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {compactWidgets.map((widget) => (
              <button
                key={widget.id}
                className="flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs transition hover:opacity-80"
                onClick={() => onToggleCompact(widget.id)}
                style={{ background: "var(--fg-elevated)", borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
                title={`Restore ${widget.title}`}
                type="button"
              >
                <span className="font-medium" style={{ color: "var(--fg-text)" }}>{widget.compactLabel || widget.title}</span>
                <span>{widgetMetric(widget.id, data)}</span>
              </button>
            ))}
          </div>
        )}

        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(310px,1fr))]">
          {normalWidgets.map((widget) => {
            const WidgetComponent = widget.component ? getComponent(widget.component) : null;
            const active = selectedWidgetId === widget.id;
            return (
              <section
                key={widget.id}
                className={`min-h-[150px] rounded-lg border p-4 transition ${widget.id === "usage" && usageSpendOn ? "lg:col-span-2" : ""}`}
                style={{
                  background: active ? "var(--fg-accent-subtle-bg)" : "var(--fg-panel)",
                  borderColor: active ? "var(--fg-accent)" : "var(--fg-panel-border)",
                }}
              >
                <div className="mb-3 flex items-start justify-between gap-3">
                  <button
                    className="min-w-0 flex-1 text-left"
                    onClick={() => {
                      if (widget.navigateView) {
                        window.dispatchEvent(new CustomEvent("agents:navigate-view", { detail: { view: widget.navigateView } }));
                        return;
                      }
                      onSelectWidget(widget.id);
                    }}
                    type="button"
                  >
                    <div className="truncate text-sm font-semibold" style={{ color: "var(--fg-text)" }}>{widget.title}</div>
                    {widget.description && <div className="mt-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>{widget.description}</div>}
                  </button>
                  <button
                    className="rounded px-2 py-1 text-[10px] uppercase tracking-wider transition hover:opacity-70"
                    onClick={() => onToggleCompact(widget.id)}
                    style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}
                    type="button"
                  >
                    Minimize
                  </button>
                </div>
                {WidgetComponent ? (
                  <WidgetComponent data={data} widget={widget} selected={active} />
                ) : (
                  <CoreWidgetBody id={widget.id} data={data} onOpenThread={onOpenThread} onSelectWidget={onSelectWidget} onOpenUsageTab={onOpenUsageTab} usageSpendOn={usageSpendOn} />
                )}
              {(widget.id === "chats" || widget.id === "artifacts" || widget.id === "file-inbox") && (
                <button className="mt-3 text-xs transition hover:opacity-70" onClick={() => onSelectWidget(widget.id)} style={{ color: "var(--fg-accent)" }} type="button">
                  View more
                </button>
              )}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function DashboardEmpty({ title, body }: { title: string; body: string }) {
  return (
    <div className="flex flex-1 items-center justify-center px-5">
      <div className="max-w-sm rounded-lg border border-dashed px-5 py-6 text-center" style={{ borderColor: "var(--fg-dashed-border)", background: "var(--fg-dashed-bg)" }}>
        <h3 className="text-sm font-semibold" style={{ color: "var(--fg-text)" }}>{title}</h3>
        <p className="mt-2 text-xs" style={{ color: "var(--fg-text-muted)" }}>{body}</p>
      </div>
    </div>
  );
}

function CoreWidgetBody({
  id,
  data,
  onOpenThread,
  onSelectWidget,
  onOpenUsageTab,
  usageSpendOn,
}: {
  id: string;
  data: AdminDashboardData;
  onOpenThread: (threadId: string, artifactPath?: string) => void;
  onSelectWidget: (widgetId: string | null) => void;
  onOpenUsageTab?: (tab: "overview" | "models" | "configure") => void;
  usageSpendOn: boolean;
}) {
  if (id === "file-inbox") {
    return <FileInboxPanel compact path={data.fileInbox.path} initialCount={data.fileInbox.fileCount} />;
  }
  if (id === "chats") {
    return (
      <div>
        <div className="text-3xl font-semibold" style={{ color: "var(--fg-text)" }}>{data.stats.threadsToday}</div>
        <div className="mt-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>{widgetSubtitle(id, data)}</div>
        <RecentRows rows={data.recentChats.slice(0, 3).map((chat) => ({
          id: chat.id,
          title: chat.title || "New chat",
          meta: `${userLabel(chat)} · ${formatRelative(chat.updated_at)}`,
        }))} onSelect={onOpenThread} />
      </div>
    );
  }

  if (id === "artifacts") {
    return (
      <div>
        <div className="text-3xl font-semibold" style={{ color: "var(--fg-text)" }}>{data.stats.artifactsThisWeek}</div>
        <div className="mt-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>{widgetSubtitle(id, data)}</div>
        <RecentRows rows={data.recentArtifacts.slice(0, 3).map((artifact) => ({
          id: artifact.id,
          title: artifact.path,
          meta: `${artifact.user_email || "Unknown user"} · ${formatRelative(artifact.updated_at)}`,
        }))} onSelect={(artifactId) => {
          const artifact = data.recentArtifacts.find((item) => item.id === artifactId);
          if (artifact) onOpenThread(artifact.thread_id, artifact.path);
        }} />
      </div>
    );
  }
  if (id === "usage") {
    if (!usageSpendOn) {
      return <MetricWithList value={(data.usage.totals.inputTokens + data.usage.totals.outputTokens).toLocaleString()} subtitle={widgetSubtitle(id, data)} rows={data.usage.byModel.slice(0, 3).map((m) => `${m.model}: ${(m.inputTokens + m.outputTokens).toLocaleString()} tokens`)} />;
    }
    return (
      <UsageWidgetCard
        onOpenConfig={() => (onOpenUsageTab ? onOpenUsageTab("configure") : onSelectWidget("usage"))}
        onOpenDetail={() => (onOpenUsageTab ? onOpenUsageTab("overview") : onSelectWidget("usage"))}
      />
    );
  }
  if (id === "plugins") {
    return <MetricWithList value={data.stats.loadedPlugins} subtitle={widgetSubtitle(id, data)} rows={data.plugins.slice(0, 3).map((p) => p.label)} />;
  }
  if (id === "system") {
    return <MetricWithList value={data.system.autohubConfigured ? "AutoHub" : "Direct"} subtitle={widgetSubtitle(id, data)} rows={[data.system.nodeEnv || "runtime unknown", data.system.build.sha ? `build ${data.system.build.sha}` : "local build"]} />;
  }
  if (id === "attention") {
    return <MetricWithList value={data.stats.warnings} subtitle={widgetSubtitle(id, data)} rows={data.warnings.slice(0, 3)} />;
  }
  return <div className="text-xs" style={{ color: "var(--fg-text-muted)" }}>Plugin widget</div>;
}

function RecentRows({ rows, onSelect }: { rows: Array<{ id: string; title: string; meta: string }>; onSelect?: (id: string) => void }) {
  return (
    <div className="mt-4 space-y-2">
      {rows.map((row) => (
        <button key={row.id} className="min-w-0 w-full rounded border px-2.5 py-2 text-left text-xs transition hover:opacity-85" onClick={() => onSelect?.(row.id)} style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }} type="button">
          <div className="truncate font-medium" style={{ color: "var(--fg-text)" }}>{row.title}</div>
          <div className="mt-1 truncate" style={{ color: "var(--fg-text-dim)" }}>{row.meta}</div>
        </button>
      ))}
    </div>
  );
}

function MetricWithList({ value, subtitle, rows }: { value: string | number; subtitle: string; rows: string[] }) {
  return (
    <div>
      <div className="text-3xl font-semibold" style={{ color: "var(--fg-text)" }}>{value}</div>
      <div className="mt-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>{subtitle}</div>
      <div className="mt-4 space-y-1.5">
        {rows.length > 0 ? rows.map((row) => (
          <div key={row} className="truncate text-xs" style={{ color: "var(--fg-text-dim)" }}>{row}</div>
        )) : <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>No recent items</div>}
      </div>
    </div>
  );
}

export function AdminDashboardDetail({
  selectedWidgetId,
  dashboardData,
  usagePeriod,
  usageTabRequest,
  onClose,
  onOpenThread,
  onUsagePeriodChange,
}: {
  selectedWidgetId: string | null;
  dashboardData: AdminDashboardData | null;
  usagePeriod: number;
  usageTabRequest?: { tab: "overview" | "models" | "configure"; nonce: number };
  onClose: () => void;
  onOpenThread: (threadId: string, artifactPath?: string) => void;
  onUsagePeriodChange: (period: number) => void;
}) {
  const [search, setSearch] = useState("");
  const { isEnabled: featureEnabled } = useFeatures();
  const usageSpendOn = featureEnabled("dashboard.usage_spend");
  const selectedWidget = selectedWidgetId && dashboardData
    ? applyFilters("dashboard:widgets", CORE_WIDGETS, { data: dashboardData, currentUser: null }).find((widget) => widget.id === selectedWidgetId)
    : null;
  const DetailComponent = selectedWidget?.detailComponent ? getComponent(selectedWidget.detailComponent) : null;

  if (!selectedWidgetId || !dashboardData) return null;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex h-11 items-center justify-between border-b px-4" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <span className="truncate text-xs font-semibold uppercase tracking-[0.18em]" style={{ color: "var(--fg-brand-label)" }}>
          {selectedWidgetId === "usage" && usageSpendOn ? "Usage & Spend" : (selectedWidget?.title || "Details")}
        </span>
        <button className="rounded p-1.5 transition hover:opacity-70" onClick={onClose} style={{ color: "var(--fg-text-muted)" }} title="Close details" type="button">×</button>
      </div>
      {DetailComponent ? (
        createElement(DetailComponent, { data: dashboardData, widgetId: selectedWidgetId })
      ) : (
        <div className="flex-1 overflow-y-auto p-4">
          <CoreDetail
            data={dashboardData}
            onOpenThread={onOpenThread}
            search={search}
            setSearch={setSearch}
            usagePeriod={usagePeriod}
            usageSpendOn={usageSpendOn}
            usageTabRequest={usageTabRequest}
            widgetId={selectedWidgetId}
            onUsagePeriodChange={onUsagePeriodChange}
          />
        </div>
      )}
    </div>
  );
}

function CoreDetail({
  widgetId,
  data,
  search,
  usagePeriod,
  usageSpendOn,
  usageTabRequest,
  onOpenThread,
  onUsagePeriodChange,
  setSearch,
}: {
  widgetId: string;
  data: AdminDashboardData;
  search: string;
  usagePeriod: number;
  usageSpendOn: boolean;
  usageTabRequest?: { tab: "overview" | "models" | "configure"; nonce: number };
  onOpenThread: (threadId: string, artifactPath?: string) => void;
  onUsagePeriodChange: (period: number) => void;
  setSearch: (search: string) => void;
}) {
  if (widgetId === "chats") {
    const q = search.toLowerCase().trim();
    const chats = q
      ? data.recentChats.filter((chat) => `${chat.title || ""} ${chat.user_email || ""} ${chat.user_name || ""} ${chat.project_name || ""}`.toLowerCase().includes(q))
      : data.recentChats;
    return (
      <div className="space-y-4">
        <SearchBox value={search} onChange={setSearch} placeholder="Search chats" />
        <div className="space-y-2">
          {chats.map((chat) => (
            <button
              key={chat.id}
              className="w-full rounded-lg border px-3 py-2.5 text-left text-xs transition hover:opacity-85"
              onClick={() => onOpenThread(chat.id)}
              style={{
                background: "var(--fg-elevated)",
                borderColor: "var(--fg-elevated-border)",
              }}
              type="button"
            >
              <div className="truncate font-medium" style={{ color: "var(--fg-text)" }}>{chat.title || "New chat"}</div>
              <div className="mt-1 truncate" style={{ color: "var(--fg-text-muted)" }}>{userLabel(chat)} · {formatRelative(chat.updated_at)}</div>
              <div className="mt-1" style={{ color: "var(--fg-text-dim)" }}>{chat.project_name || "No project"} · {chat.message_count} messages · {chat.artifact_count} files · {chat.model || "auto"}</div>
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (widgetId === "artifacts") {
    const q = search.toLowerCase().trim();
    const artifacts = q
      ? data.recentArtifacts.filter((artifact) => `${artifact.path} ${artifact.title || ""} ${artifact.thread_title || ""} ${artifact.user_email || ""} ${artifact.project_name || ""}`.toLowerCase().includes(q))
      : data.recentArtifacts;
    return (
      <div className="space-y-4">
        <SearchBox value={search} onChange={setSearch} placeholder="Search artifacts" />
        <div className="space-y-2">
          {artifacts.map((artifact) => (
            <button
              key={artifact.id}
              className="w-full rounded-lg border px-3 py-2.5 text-left text-xs transition hover:opacity-85"
              onClick={() => onOpenThread(artifact.thread_id, artifact.path)}
              style={{
                background: "var(--fg-elevated)",
                borderColor: "var(--fg-elevated-border)",
              }}
              type="button"
            >
              <div className="truncate font-medium" style={{ color: "var(--fg-text)" }}>{artifact.path}</div>
              <div className="mt-1 truncate" style={{ color: "var(--fg-text-muted)" }}>{artifact.user_email || "Unknown user"} · {formatRelative(artifact.updated_at)}</div>
              <div className="mt-1 truncate" style={{ color: "var(--fg-text-dim)" }}>{artifact.thread_title || "New chat"} · {artifact.project_name || "No project"}</div>
            </button>
          ))}
        </div>
      </div>
    );
  }
  if (widgetId === "usage") {
    if (!usageSpendOn) {
      const totals = data.usage.totals;
      const totalTokens = totalUsageTokens(totals);
      return (
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-2xl font-semibold" style={{ color: "var(--fg-text)" }}>{totalTokens.toLocaleString()}</div>
              <div className="mt-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>{totals.calls.toLocaleString()} measured responses</div>
            </div>
            <select className="rounded border bg-transparent px-3 py-2 text-xs outline-none" onChange={(e) => onUsagePeriodChange(Number(e.target.value))} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }} value={usagePeriod}>
              <option value={1}>Past 1 day</option>
              <option value={7}>Past 7 days</option>
              <option value={30}>Past 30 days</option>
            </select>
          </div>
          <UsageTable totals={totals} rows={data.usage.byModel} />
        </div>
      );
    }
    return (
      <UsageWidgetDetail
        appUsage={data.usage}
        initialTab={usageTabRequest?.tab ?? "overview"}
        onUsagePeriodChange={onUsagePeriodChange}
        tabNonce={usageTabRequest?.nonce ?? 0}
        usagePeriod={usagePeriod}
      />
    );
  }
  if (widgetId === "file-inbox") {
    return <FileInboxPanel path={data.fileInbox.path} initialCount={data.fileInbox.fileCount} />;
  }
  if (widgetId === "plugins") {
    return <DetailList rows={data.plugins.map((plugin) => ({ title: plugin.label, meta: plugin.description || plugin.name }))} />;
  }
  if (widgetId === "system") {
    return <DetailList rows={[
      { title: "AutoHub", meta: data.system.autohubConfigured ? "Configured" : "Not configured" },
      { title: "AutoMem", meta: data.system.automemConfigured ? "Configured" : "Not configured" },
      { title: "Runtime", meta: data.system.nodeEnv || "unknown" },
      { title: "Build", meta: data.system.build.sha || data.system.build.timestamp || "local" },
    ]} />;
  }
  if (widgetId === "attention") {
    return <DetailList rows={(data.warnings.length ? data.warnings : ["No warnings"]).map((warning) => ({ title: warning, meta: "" }))} />;
  }
  return <div className="text-xs" style={{ color: "var(--fg-text-muted)" }}>No detail view registered.</div>;
}

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) {
  return (
    <input
      className="w-full rounded-lg border bg-transparent px-3 py-2 text-xs outline-none"
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
      value={value}
    />
  );
}

function totalUsageTokens(row: UsageSummary): number {
  return row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
}

function UsageTable({ totals, rows }: { totals: UsageSummary; rows: UsageSummary[] }) {
  const tableRows = rows.length > 0 ? rows : [];
  return (
    <div className="overflow-x-auto rounded-lg border" style={{ borderColor: "var(--fg-elevated-border)" }}>
      <table className="min-w-[680px] w-full border-collapse text-xs">
        <thead style={{ background: "var(--fg-elevated)" }}>
          <tr style={{ color: "var(--fg-text-dim)" }}>
            <th className="px-3 py-2 text-left font-medium">Model</th>
            <th className="px-3 py-2 text-right font-medium">Calls</th>
            <th className="px-3 py-2 text-right font-medium">Input</th>
            <th className="px-3 py-2 text-right font-medium">Output</th>
            <th className="px-3 py-2 text-right font-medium">Cache In</th>
            <th className="px-3 py-2 text-right font-medium">Cache Write</th>
            <th className="px-3 py-2 text-right font-medium">Total</th>
          </tr>
        </thead>
        <tbody>
          <UsageTableRow row={totals} label="Total" strong />
          {tableRows.map((row) => <UsageTableRow key={row.model} row={row} label={row.model} />)}
          <UsageTableRow row={totals} label="Total" strong />
        </tbody>
      </table>
    </div>
  );
}

function UsageTableRow({ row, label, strong = false }: { row: UsageSummary; label: string; strong?: boolean }) {
  return (
    <tr style={{ background: strong ? "var(--fg-panel)" : "transparent", color: strong ? "var(--fg-text)" : "var(--fg-text-muted)" }}>
      <td className={`px-3 py-2 ${strong ? "font-semibold" : "font-medium"}`}>{label}</td>
      <td className="px-3 py-2 text-right">{row.calls.toLocaleString()}</td>
      <td className="px-3 py-2 text-right">{row.inputTokens.toLocaleString()}</td>
      <td className="px-3 py-2 text-right">{row.outputTokens.toLocaleString()}</td>
      <td className="px-3 py-2 text-right">{row.cacheReadTokens.toLocaleString()}</td>
      <td className="px-3 py-2 text-right">{row.cacheWriteTokens.toLocaleString()}</td>
      <td className={`px-3 py-2 text-right ${strong ? "font-semibold" : ""}`}>{totalUsageTokens(row).toLocaleString()}</td>
    </tr>
  );
}

function DetailList({ rows }: { rows: Array<{ title: string; meta: string }> }) {
  return (
    <div className="space-y-2">
      {rows.map((row) => (
        <div key={`${row.title}-${row.meta}`} className="rounded-lg border px-3 py-2.5 text-xs" style={{ background: "var(--fg-elevated)", borderColor: "var(--fg-elevated-border)" }}>
          <div className="font-medium" style={{ color: "var(--fg-text)" }}>{row.title}</div>
          {row.meta && <div className="mt-1" style={{ color: "var(--fg-text-muted)" }}>{row.meta}</div>}
        </div>
      ))}
    </div>
  );
}

type FileInboxFile = { name: string; size: number; modified: string };

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/**
 * File inbox widget — drag-and-drop file upload that lands files in the configured
 * inbox directory. Self-fetches its file list so it can refresh after uploads
 * without reloading the whole dashboard. `compact` trims the card view; the
 * detail view shows the full list and destination path.
 */
function FileInboxPanel({ compact, path, initialCount }: { compact?: boolean; path: string | null; initialCount: number }) {
  const [files, setFiles] = useState<FileInboxFile[] | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/file-inbox", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as { files?: FileInboxFile[] };
      setFiles(payload.files ?? []);
    } catch {
      // Keep whatever we already have on a transient refresh error — never wipe
      // the list to empty (that reads as "upload failed" when it didn't).
      setFiles((prev) => prev ?? []);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const upload = useCallback(async (fileList: FileList | File[]) => {
    const items = Array.from(fileList);
    if (items.length === 0) return;
    setUploading(true);
    setError(null);
    setNotice(null);
    const failures: string[] = [];
    const uploaded: FileInboxFile[] = [];
    for (const file of items) {
      try {
        const form = new FormData();
        form.append("file", file);
        const res = await fetch("/api/file-inbox", { method: "POST", body: form });
        const body = (await res.json().catch(() => null)) as (FileInboxFile & { error?: string }) | null;
        if (!res.ok) {
          failures.push(`${file.name}: ${body?.error || `HTTP ${res.status}`}`);
        } else if (body?.name) {
          uploaded.push({ name: body.name, size: body.size, modified: body.modified });
        }
      } catch {
        failures.push(`${file.name}: upload failed`);
      }
    }
    setUploading(false);
    if (uploaded.length > 0) {
      // Optimistically show the uploaded file(s) immediately, independent of the
      // refresh GET, so success is visible even if that re-fetch hiccups.
      setFiles((prev) => {
        const names = new Set(uploaded.map((f) => f.name));
        return [...uploaded, ...(prev ?? []).filter((f) => !names.has(f.name))];
      });
      setNotice(`Uploaded ${uploaded.length} file${uploaded.length === 1 ? "" : "s"}.`);
    }
    if (failures.length > 0) setError(failures.join(" · "));
    await refresh();
  }, [refresh]);

  const onDrop = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    setDragOver(false);
    if (event.dataTransfer?.files?.length) upload(event.dataTransfer.files);
  }, [upload]);

  const count = files?.length ?? initialCount;
  const shown = compact ? (files ?? []).slice(0, 4) : (files ?? []);

  return (
    <div className={compact ? "" : "space-y-4"}>
      <div
        className="rounded-lg border border-dashed px-3 py-4 text-center transition"
        onClick={() => inputRef.current?.click()}
        onDragLeave={() => setDragOver(false)}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDrop={onDrop}
        role="button"
        style={{
          background: dragOver ? "var(--fg-accent-subtle-bg)" : "var(--fg-elevated)",
          borderColor: dragOver ? "var(--fg-accent)" : "var(--fg-dashed-border)",
          cursor: "pointer",
        }}
        tabIndex={0}
      >
        <div className="text-xs font-medium" style={{ color: "var(--fg-text)" }}>
          {uploading ? "Uploading…" : "Drop files here or click to choose"}
        </div>
        {!compact && path && (
          <div className="mt-1 truncate text-[11px]" style={{ color: "var(--fg-text-dim)" }} title={path}>
            → {path}
          </div>
        )}
        <input
          className="hidden"
          multiple
          onChange={(e) => { if (e.target.files) upload(e.target.files); e.target.value = ""; }}
          ref={inputRef}
          type="file"
        />
      </div>

      {notice && !error && (
        <div className="mt-2 rounded border px-2.5 py-2 text-[11px]" style={{ borderColor: "var(--fg-accent)", color: "var(--fg-text)", background: "var(--fg-accent-subtle-bg)" }}>
          ✓ {notice}
        </div>
      )}

      {error && (
        <div className="mt-2 rounded border px-2.5 py-2 text-[11px]" style={{ borderColor: "var(--fg-accent)", color: "var(--fg-accent)", background: "var(--fg-accent-subtle-bg)" }}>
          {error}
        </div>
      )}

      <div className={compact ? "mt-3" : ""}>
        <div className="mb-2 text-xs" style={{ color: "var(--fg-text-muted)" }}>
          {count} file{count === 1 ? "" : "s"} in inbox
        </div>
        <div className="space-y-1.5">
          {shown.length > 0 ? shown.map((file) => (
            <div key={file.name} className="flex items-center justify-between gap-2 rounded border px-2.5 py-2 text-xs" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
              <span className="min-w-0 flex-1 truncate font-medium" style={{ color: "var(--fg-text)" }} title={file.name}>{file.name}</span>
              <span className="shrink-0" style={{ color: "var(--fg-text-dim)" }}>{formatBytes(file.size)} · {formatRelative(file.modified)}</span>
            </div>
          )) : (
            <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>
              {files === null ? "Loading…" : "No files yet"}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
