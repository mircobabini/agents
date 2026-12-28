import { bulkUpsertMessages } from "@/lib/db";
import { requireThreadAccess } from "@/lib/thread-auth";
import { isServerOwnedMessage } from "@/lib/chat-turns";
import { syncDecisionsFromText } from "@/lib/orchestrator/store";
import { threadTakesDecisionFences } from "@/lib/orchestrator/enabled";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, true, request);
  if (!auth.ok) return auth.response;

  let body: { messages?: unknown };
  try {
    body = await request.json();
  } catch {
    // Next's proxy body buffer truncates oversized bodies, which lands here
    // as a JSON parse error. 413 tells the client the batch was too big.
    return Response.json({ error: "Message batch too large or truncated" }, { status: 413 });
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];

  // Skip the assistant message of a live server turn — the route persists the
  // complete one, and a client's partial copy must not overwrite it.
  const writable = messages.filter((m: { id: string }) => !isServerOwnedMessage(id, m.id)).map((m: { id: string; role: string; parts: unknown[] }) => ({
    id: m.id,
    role: m.role,
    parts: m.parts,
  }));
  bulkUpsertMessages(id, writable);
  const fencesOn = writable.some((m) => m.role === "assistant") && threadTakesDecisionFences(id);
  for (const m of fencesOn ? writable : []) {
    if (m.role !== "assistant" || !Array.isArray(m.parts)) continue;
    const text = m.parts
      .filter((p): p is { type: string; text: string } => !!p && typeof p === "object" && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string")
      .map((p) => p.text)
      .join("\n");
    if (text.includes("```decision")) {
      try { syncDecisionsFromText(id, text, m.id); } catch { /* ignore malformed block */ }
    }
  }

  return Response.json({ ok: true, count: messages.length });
}
