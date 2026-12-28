/**
 * Links between chats (threads) and published bundles. A link is a pointer:
 * the bundle stays the one source of truth, and every chat it's linked to shows
 * it live in its Artifacts view.
 */
import { getDb, getPublishedArtifact, getThread, type DbPublishedArtifact } from "@/lib/db";
import { isFeatureEnabled } from "@/lib/features";
import {
  cleanLinkId,
  LINK_PANE_HEADER,
  LINK_THREAD_HEADER,
  linkTarget,
  PUBLISHED_LINKS_FEATURE,
  threadForPane,
  type PaneCandidate,
} from "@/lib/published-links-core";

export type LinkedPublished = DbPublishedArtifact & { linked_at: string };

export function linksEnabled(): boolean {
  return isFeatureEnabled(PUBLISHED_LINKS_FEATURE);
}

export function linkPublished(threadId: string, shortCode: string, userId: number | null): boolean {
  const res = getDb()
    .prepare("INSERT OR IGNORE INTO thread_published_links (thread_id, short_code, linked_by) VALUES (?, ?, ?)")
    .run(threadId, shortCode, userId);
  return res.changes > 0;
}

export function unlinkPublished(threadId: string, shortCode: string): boolean {
  return getDb()
    .prepare("DELETE FROM thread_published_links WHERE thread_id = ? AND short_code = ?")
    .run(threadId, shortCode).changes > 0;
}

export function listLinkedPublished(threadId: string): LinkedPublished[] {
  return getDb()
    .prepare(
      `SELECT p.*, l.linked_at FROM thread_published_links l
         JOIN published_artifacts p ON p.short_code = l.short_code
        WHERE l.thread_id = ?
        ORDER BY p.updated_at DESC`,
    )
    .all(threadId) as LinkedPublished[];
}

/** Open sessions on a herdr pane, with each chat's owner. Empty when sessions aren't set up. */
function paneCandidates(paneId: string): PaneCandidate[] {
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_sessions'").get()) return [];
  try {
    return db
      .prepare(
        `SELECT s.thread_id, t.user_id FROM agent_sessions s
           JOIN threads t ON t.id = s.thread_id
          WHERE s.pane_id = ? AND s.closed_at IS NULL`,
      )
      .all(paneId) as PaneCandidate[];
  } catch (err) {
    console.warn("[published-links] pane lookup failed:", err instanceof Error ? err.message : err);
    return [];
  }
}

/**
 * The caller's chat a publish request came from: the x-agents-thread header,
 * `fallbackThreadId` (the source thread, on create only), or the herdr pane in
 * x-agents-pane. Only chats the caller owns qualify.
 */
export function resolveLinkThread(request: Request, userId: number, fallbackThreadId: string | null = null): string | null {
  const explicit = cleanLinkId(request.headers.get(LINK_THREAD_HEADER)) || cleanLinkId(fallbackThreadId);
  const paneId = explicit ? null : cleanLinkId(request.headers.get(LINK_PANE_HEADER));
  return linkTarget({
    explicitThreadId: explicit,
    explicitThreadOwner: explicit ? getThread(explicit)?.user_id : null,
    paneThreadId: paneId ? threadForPane(paneCandidates(paneId), userId) : null,
    userId,
  });
}

/** Link a bundle to the chat a request came from, when the feature is on. Never throws. */
export function autoLinkFromRequest(request: Request, userId: number, shortCode: string, fallbackThreadId: string | null = null): string | null {
  try {
    if (!linksEnabled()) return null;
    const threadId = resolveLinkThread(request, userId, fallbackThreadId);
    if (!threadId || !getPublishedArtifact(shortCode)) return null;
    linkPublished(threadId, shortCode, userId);
    return threadId;
  } catch (err) {
    console.warn("[published-links] auto-link failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * After a successful update, link the bundle to the caller's chat. Only an
 * explicit header or a pane match counts here: falling back to the source
 * thread would undo an unlink on every later edit. Returns `res` unchanged.
 */
export async function linkAfterWrite(request: Request, res: Response, shortCode: string, userId?: number): Promise<Response> {
  if (!res.ok || !linksEnabled()) return res;
  let uid = userId;
  if (uid == null) {
    const { getApiSession } = await import("@/lib/api-auth");
    const { PUBLISH_ARTIFACTS_SCOPE } = await import("@/lib/published-artifacts-auth");
    uid = (await getApiSession(request, { scope: PUBLISH_ARTIFACTS_SCOPE }))?.userId;
  }
  if (uid != null) autoLinkFromRequest(request, uid, shortCode);
  return res;
}

/** Link a bundle to a chat on behalf of the chat's owner (agent tools). Never throws. */
export function linkToThread(threadId: string, shortCode: string): void {
  try {
    if (!linksEnabled()) return;
    const thread = getThread(threadId);
    if (!thread || !getPublishedArtifact(shortCode)) return;
    linkPublished(threadId, shortCode, thread.user_id ?? null);
  } catch (err) {
    console.warn("[published-links] link failed:", err instanceof Error ? err.message : err);
  }
}
