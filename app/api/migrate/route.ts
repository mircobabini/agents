/**
 * POST /api/migrate — Import/sync localStorage threads into the DB.
 *
 * For each thread:
 * - If it doesn't exist in DB: creates it with messages
 * - If it exists and belongs to the current user: updates local metadata
 * - Upserts messages only for the current user's threads
 */
import { isValidThreadId } from "@/lib/thread-id";
import {
  getThread,
  createThread,
  updateThread,
  bulkUpsertMessages,
  upsertArtifactByPath,
} from "@/lib/db";
import { getApiSession } from "@/lib/api-auth";

export async function POST(request: Request) {
  const session = await getApiSession(request);
  if (!session) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const body = await request.json();
  const threads = Array.isArray(body.threads) ? body.threads : [];
  const artifacts = Array.isArray(body.artifacts) ? body.artifacts : [];

  let created = 0;
  let updated = 0;
  let skipped = 0;

  for (const t of threads) {
    if (!t || !isValidThreadId(t.id)) {
      skipped++;
      continue;
    }

    const existing = getThread(t.id);
    if (existing && existing.user_id !== session.userId) {
      skipped++;
      continue;
    }

    if (!existing) {
      // New thread — create it
      createThread({
        id: t.id,
        title: t.title || "New chat",
        model: t.model || "claude-sonnet-4-6",
        userId: session.userId,
        projectId: t.projectId || undefined,
      });
      created++;
    } else {
      // Existing thread — update title if localStorage has a better one
      const localTitle = t.title || "New chat";
      if (localTitle !== "New chat" && existing.title === "New chat") {
        updateThread(t.id, { title: localTitle });
      }
      // Also update model/project if set
      if (t.model && t.model !== existing.model) {
        updateThread(t.id, { model: t.model });
      }
      if (t.projectId && t.projectId !== existing.project_id) {
        updateThread(t.id, { projectId: t.projectId });
      }
      updated++;
    }

    // Upsert messages (fills in any the DB is missing)
    if (Array.isArray(t.messages) && t.messages.length > 0) {
      bulkUpsertMessages(
        t.id,
        t.messages.map((m: { id: string; role: string; parts: unknown[] }) => ({
          id: m.id,
          role: m.role,
          parts: m.parts || [],
        }))
      );
    }
  }

  // Import artifacts
  let artifactsImported = 0;
  for (const a of artifacts) {
    if (!a.threadId) {
      skipped++;
      continue;
    }
    const thread = getThread(a.threadId);
    if (!thread || thread.user_id !== session.userId) {
      skipped++;
      continue;
    }
    try {
      upsertArtifactByPath(a.threadId, a.path || "document.md", {
        title: a.title || "",
        content: a.content || "",
        contentType: a.contentType || "markdown",
        renderMode: a.renderMode,
        versions: a.versions || [],
        skillId: a.skillId,
      });
      artifactsImported++;
    } catch {
      // Skip on error
    }
  }

  return Response.json({ ok: true, created, updated, skipped, artifactsImported });
}
