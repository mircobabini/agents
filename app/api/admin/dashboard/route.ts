import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import { getDb } from "@/lib/db";
import "@/lib/plugins/registry";
import { getPlugins } from "@/lib/plugins/registry";
import { evaluateToolRequirements, toolRequirementWarnings } from "@/lib/tools/requirements";
import { isFileInboxEnabled, getFileInboxDir, countFileInboxFiles } from "@/lib/file-inbox";

type CountRow = { count: number };
type UsageRow = {
  usage: string;
};
type UsageSummary = {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

function count(sql: string, ...values: unknown[]): number {
  const row = getDb().prepare(sql).get(...values) as CountRow | undefined;
  return row?.count ?? 0;
}

function summarizeUsage(rows: UsageRow[]) {
  const byModel = new Map<string, UsageSummary>();
  const totals: UsageSummary = {
    model: "all",
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };

  for (const row of rows) {
    try {
      const usage = JSON.parse(row.usage || "{}") as Partial<UsageSummary>;
      const model = usage.model || "unknown";
      const entry = byModel.get(model) || {
        model,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      const inputTokens = Number(usage.inputTokens || 0);
      const outputTokens = Number(usage.outputTokens || 0);
      const cacheReadTokens = Number(usage.cacheReadTokens || 0);
      const cacheWriteTokens = Number(usage.cacheWriteTokens || 0);

      entry.calls += 1;
      entry.inputTokens += inputTokens;
      entry.outputTokens += outputTokens;
      entry.cacheReadTokens += cacheReadTokens;
      entry.cacheWriteTokens += cacheWriteTokens;
      byModel.set(model, entry);

      totals.calls += 1;
      totals.inputTokens += inputTokens;
      totals.outputTokens += outputTokens;
      totals.cacheReadTokens += cacheReadTokens;
      totals.cacheWriteTokens += cacheWriteTokens;
    } catch {
      // Ignore malformed historical usage payloads.
    }
  }

  return {
    totals,
    byModel: [...byModel.values()].sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens)),
  };
}

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;

  const db = getDb();
  const now = new Date();
  const url = new URL(request.url);
  const requestedPeriod = Number(url.searchParams.get("period") || 7);
  const periodDays = [1, 7, 30].includes(requestedPeriod) ? requestedPeriod : 7;
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const usageSince = new Date(now.getTime() - periodDays * 24 * 60 * 60 * 1000).toISOString();

  const recentChats = db
    .prepare(
      `SELECT
        t.id,
        t.title,
        t.model,
        t.skill_id,
        t.voice_id,
        t.mode,
        t.starred,
        t.created_at,
        t.updated_at,
        u.id AS user_id,
        u.email AS user_email,
        u.name AS user_name,
        p.name AS project_name,
        COUNT(DISTINCT m.id) AS message_count,
        COUNT(DISTINCT a.id) AS artifact_count
       FROM threads t
       LEFT JOIN users u ON u.id = t.user_id
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN messages m ON m.thread_id = t.id
       LEFT JOIN artifacts a ON a.thread_id = t.id
       GROUP BY t.id
       ORDER BY t.updated_at DESC
       LIMIT 50`,
    )
    .all();

  const recentArtifacts = db
    .prepare(
      `SELECT
        a.id,
        a.thread_id,
        a.path,
        a.title,
        a.content,
        a.content_type,
        a.updated_at,
        t.title AS thread_title,
        p.name AS project_name,
        u.email AS user_email,
        u.name AS user_name
       FROM artifacts a
       LEFT JOIN threads t ON t.id = a.thread_id
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN users u ON u.id = t.user_id
       ORDER BY a.updated_at DESC
       LIMIT 30`,
    )
    .all();

  const users = db
    .prepare(
      `SELECT
        u.id,
        u.email,
        u.name,
        u.role,
        u.last_login,
        COUNT(DISTINCT t.id) AS thread_count,
        MAX(t.updated_at) AS last_thread_at
       FROM users u
       LEFT JOIN threads t ON t.user_id = u.id
       GROUP BY u.id
       ORDER BY COALESCE(MAX(t.updated_at), u.last_login, u.created_at) DESC
       LIMIT 50`,
    )
    .all();

  const topModels = db
    .prepare(
      `SELECT COALESCE(model, 'auto') AS model, COUNT(*) AS count
       FROM threads
       GROUP BY COALESCE(model, 'auto')
       ORDER BY count DESC
       LIMIT 8`,
    )
    .all();

  const usage = summarizeUsage(
    db
      .prepare("SELECT usage FROM messages WHERE role = 'assistant' AND usage IS NOT NULL AND created_at >= ?")
      .all(usageSince) as UsageRow[],
  );

  const loadedPlugins = getPlugins().map((plugin) => ({
    name: plugin.name,
    label: plugin.label,
    description: plugin.description ?? null,
  }));

  const warnings = [
    !process.env.AUTOMEM_ENDPOINT ? "AutoMem endpoint is not configured." : null,
    loadedPlugins.length === 0 ? "No plugins are currently loaded." : null,
    ...toolRequirementWarnings(evaluateToolRequirements({ fresh: true })),
  ].filter(Boolean);

  return Response.json({
    stats: {
      totalUsers: count("SELECT COUNT(*) AS count FROM users"),
      totalThreads: count("SELECT COUNT(*) AS count FROM threads"),
      threadsToday: count("SELECT COUNT(*) AS count FROM threads WHERE updated_at >= ?", dayAgo),
      threadsThisWeek: count("SELECT COUNT(*) AS count FROM threads WHERE updated_at >= ?", weekAgo),
      totalMessages: count("SELECT COUNT(*) AS count FROM messages"),
      messagesToday: count("SELECT COUNT(*) AS count FROM messages WHERE created_at >= ?", dayAgo),
      messagesThisWeek: count("SELECT COUNT(*) AS count FROM messages WHERE created_at >= ?", weekAgo),
      totalArtifacts: count("SELECT COUNT(*) AS count FROM artifacts"),
      artifactsThisWeek: count("SELECT COUNT(*) AS count FROM artifacts WHERE updated_at >= ?", weekAgo),
      loadedPlugins: loadedPlugins.length,
      warnings: warnings.length,
    },
    recentChats,
    recentArtifacts,
    users,
    topModels,
    usage,
    usagePeriodDays: periodDays,
    plugins: loadedPlugins,
    fileInbox: {
      enabled: isFileInboxEnabled(),
      path: getFileInboxDir(),
      fileCount: isFileInboxEnabled() ? countFileInboxFiles() : 0,
    },
    system: {
      app: "agents",
      now: now.toISOString(),
      nodeEnv: process.env.NODE_ENV ?? null,
      automemConfigured: Boolean(process.env.AUTOMEM_ENDPOINT),
      autohubConfigured: Boolean(process.env.AUTOHUB_BASE_URL),
      build: {
        timestamp: process.env.NEXT_PUBLIC_BUILD_TIMESTAMP || null,
        sha: process.env.NEXT_PUBLIC_BUILD_SHA || null,
        branch: process.env.NEXT_PUBLIC_BUILD_BRANCH || null,
      },
    },
    warnings,
  });
}
