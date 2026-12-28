import { getCompactionConfig, resolveCompactionModelId } from "@/lib/compaction-config";
import { createConversationCheckpoint } from "@/lib/context-checkpoint";
import {
  estimateTokens,
  resolveContextBudget,
  selectConversationWindow,
  type ContextMessage,
  type ContextModel,
} from "@/lib/context-compaction";
import { getMessagesForThread, updateThread } from "@/lib/db";
import { getAutoTierModel, getChatModels } from "@/lib/models";
import { requireThreadAccess } from "@/lib/thread-auth";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, true, request);
  if (!auth.ok) return auth.response;
  if (!auth.isAdmin) return Response.json({ error: "Admin required" }, { status: 403 });

  try {
    const thread = auth.thread;
    let messages = getMessagesForThread(id).map((message) => ({
      id: message.id,
      role: message.role,
      parts: JSON.parse(message.parts) as Array<Record<string, unknown>>,
    }));
    const existingSummary = thread.context_summary || "";
    let priorCompaction: { throughMessageId?: string } = {};
    try {
      priorCompaction = JSON.parse(thread.context_compaction || "{}") as { throughMessageId?: string };
    } catch {}
    if (existingSummary && priorCompaction.throughMessageId) {
      const throughIndex = messages.findIndex((message) => message.id === priorCompaction.throughMessageId);
      const firstUserIndex = messages.findIndex((message) => message.role === "user");
      if (throughIndex >= 0) {
        messages = messages.filter((_, index) => index === firstUserIndex || index > throughIndex);
      }
    }

    const threadModelId = thread.model || "auto";
    const modelDef: ContextModel = threadModelId === "auto"
      ? {}
      : getChatModels().find((model) => model.id === threadModelId) || {};
    const compactionConfig = getCompactionConfig();
    const contextBudget = resolveContextBudget(modelDef, {
      reserveTokens: compactionConfig.reserveTokens,
      keepRecentTokens: compactionConfig.keepRecentTokens,
      highWaterRatio: compactionConfig.highWaterRatio,
    });
    const window = selectConversationWindow(messages, contextBudget.keepRecentTokens);
    const preEstimatedTokens = estimateTokens(messages) + estimateTokens(existingSummary);
    if (window.compacted.length === 0) {
      return Response.json({
        compacted: false,
        reason: "nothing_to_compact",
        messageCount: messages.length,
        estimatedTokens: preEstimatedTokens,
      });
    }

    const summaryModelId = resolveCompactionModelId(
      modelDef.compactionModel,
      compactionConfig.model,
      threadModelId,
      getAutoTierModel("base"),
    );
    const summary = await createConversationCheckpoint(
      window.compacted as ContextMessage[],
      existingSummary,
      summaryModelId,
      request.signal,
    );
    const summaryVersion = (thread.context_summary_version || 0) + 1;
    const throughMessageId = [...window.compacted].reverse().find((message) => message.id)?.id;
    const postEstimatedTokens = estimateTokens(window.kept) + estimateTokens(summary);
    const metadata = {
      timestamp: new Date().toISOString(),
      preEstimatedTokens,
      postEstimatedTokens,
      keptRecentTargetTokens: contextBudget.keepRecentTokens,
      summaryVersion,
      trigger: "manual",
      throughMessageId,
    };
    updateThread(id, {
      contextSummary: summary,
      contextSummaryVersion: summaryVersion,
      contextSummaryAt: metadata.timestamp,
      contextCompaction: JSON.stringify(metadata),
    });
    console.info("[context_compacted]", metadata);

    return Response.json({
      compacted: true,
      summaryVersion,
      preEstimatedTokens,
      postEstimatedTokens,
      compactedMessages: window.compacted.length,
      keptMessages: window.kept.length,
    });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Compaction failed" },
      { status: 500 },
    );
  }
}
