import { compressedJson } from "@/lib/json-response";
import { countResolvedDecisions, createOrUpsertDecision, listDecisions, normalizeSteps, type DecisionPriority, type DecisionReversibility } from "@/lib/orchestrator/store";
import { continuedThreadId } from "@/lib/orchestrator/rollover";
import type { DecisionOption } from "@/lib/orchestrator/parser";
import { requireThreadAccess } from "@/lib/thread-auth";
import { getTask } from "@/lib/orchestrator/tasks";
import { decisionModeOf, decisionsOffResponse, threadDecisionsOffResponse } from "@/lib/orchestrator/enabled";

const PRIORITIES = new Set<DecisionPriority>(["high", "normal", "low"]);
const REVERSIBILITIES = new Set<DecisionReversibility>(["reversible", "irreversible", "unknown"]);

/** List decisions for an orchestrator or decision-card session thread (owner-only). */
export async function GET(request: Request) {
  const off = decisionsOffResponse();
  if (off) return off;
  const url = new URL(request.url);
  const threadId = continuedThreadId(url.searchParams.get("threadId") ?? "");
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request, { scope: "inbox:read" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can view decisions" }, { status: 403 });
  const offThread = threadDecisionsOffResponse(threadId);
  if (offThread) return offThread;

  const rawStatus = url.searchParams.get("status");
  const status = rawStatus === "open" || rawStatus === "pending" || rawStatus === "awaiting" || rawStatus === "resolved" ? rawStatus : "all";
  const items = listDecisions({ threadId, userId: auth.userId, status });
  if (status === "open") {
    return compressedJson(request, { items, resolvedCount: countResolvedDecisions(threadId, auth.userId) });
  }
  return compressedJson(request, { items });
}

/** Create (or idempotently upsert by sourceKey) a 1-3-1 decision, or an action card (kind "action" + steps), for an orchestrator or decision-card session thread. */
export async function POST(request: Request) {
  const off = decisionsOffResponse();
  if (off) return off;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }

  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
  const threadId = continuedThreadId(str("threadId"));
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request);
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can create decisions" }, { status: 403 });
  const offThread = threadDecisionsOffResponse(threadId);
  if (offThread) return offThread;
  // Only an orchestrator files for its workers; a decision-card session chat files its own asks.
  const takesWorkers = decisionModeOf(threadId) !== "session";

  const title = str("title");
  const problem = str("problem") || title;
  if (!title || !problem) return Response.json({ error: "title is required" }, { status: 400 });

  const rawOptions = Array.isArray(body.options) ? body.options : [];
  const options: DecisionOption[] = [];
  for (const o of rawOptions) {
    if (typeof o === "string" && o.trim()) {
      options.push({ label: o.trim().slice(0, 240) });
    } else if (o && typeof o === "object") {
      const rec = o as Record<string, unknown>;
      const label = typeof rec.label === "string" ? rec.label.trim() : "";
      if (!label) continue;
      options.push({
        label: label.slice(0, 240),
        ...(typeof rec.description === "string" && rec.description.trim() ? { description: rec.description.trim().slice(0, 500) } : {}),
        ...(typeof rec.value === "string" && rec.value.trim() ? { value: rec.value.trim().slice(0, 120) } : {}),
      });
    }
  }
  const kind = str("kind") === "action" ? "action" : "choice";
  if (kind === "choice" && options.length === 0) return Response.json({ error: "At least one option is required" }, { status: 400 });

  // A card about a ledger task names it; it must be a task on this thread.
  const taskId = str("taskId") || null;
  if (taskId && getTask(taskId)?.orchestratorThreadId !== threadId) return Response.json({ error: "taskId is not a task on this thread", code: "task_not_found" }, { status: 400 });

  const rawPriority = str("priority") as DecisionPriority;
  const rawRev = str("reversibility") as DecisionReversibility;
  const evidence = Array.isArray(body.evidence)
    ? body.evidence.filter((e): e is string => typeof e === "string" && e.trim().length > 0).map((e) => e.trim().slice(0, 300)).slice(0, 10)
    : [];

  const { decision, created } = createOrUpsertDecision({
    threadId,
    userId: auth.userId,
    workerThreadId: takesWorkers && str("workerThreadId") ? continuedThreadId(str("workerThreadId")) : null,
    sourceKey: str("sourceKey") || null,
    title,
    problem,
    options: options.slice(0, 8),
    recommendedIndex: typeof body.recommendedIndex === "number" ? body.recommendedIndex : null,
    recommendationReason: str("recommendationReason") || null,
    priority: PRIORITIES.has(rawPriority) ? rawPriority : "normal",
    reversibility: REVERSIBILITIES.has(rawRev) ? rawRev : "reversible",
    category: str("category") || null,
    confidence: typeof body.confidence === "number" ? body.confidence : null,
    evidence,
    kind,
    steps: normalizeSteps(body.steps),
    taskId,
  });

  return Response.json({ decision, created }, { status: created ? 201 : 200 });
}
