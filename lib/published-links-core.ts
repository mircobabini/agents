/**
 * Pure rules for linking published bundles to chats (no DB, so tests can import it).
 */

export const PUBLISHED_LINKS_FEATURE = "artifacts.published_links";

/** Request headers the CLI and the artifact pane send to name the chat a publish came from. */
export const LINK_THREAD_HEADER = "x-agents-thread";
export const LINK_PANE_HEADER = "x-agents-pane";

const ID_RE = /^[A-Za-z0-9_:.-]{1,128}$/;

/** A header value usable as a thread or pane id, or null. */
export function cleanLinkId(value: string | null | undefined): string | null {
  const v = (value || "").trim();
  return ID_RE.test(v) ? v : null;
}

export type PaneCandidate = { thread_id: string; user_id: number | null };

/**
 * The chat a herdr pane id belongs to: exactly one open session on that pane,
 * owned by the caller. Pane ids are only unique per herdr server, so an
 * ambiguous match links nothing.
 */
export function threadForPane(candidates: PaneCandidate[], userId: number): string | null {
  const own = candidates.filter((c) => c.user_id === userId);
  return own.length === 1 && candidates.length === 1 ? own[0].thread_id : null;
}

/** Pick the chat to link: an explicit thread wins over a pane lookup. */
export function linkTarget(opts: {
  explicitThreadId: string | null;
  explicitThreadOwner: number | null | undefined;
  paneThreadId: string | null;
  userId: number;
}): string | null {
  if (opts.explicitThreadId) {
    return opts.explicitThreadOwner === opts.userId ? opts.explicitThreadId : null;
  }
  return opts.paneThreadId;
}

/** A cache-busting viewer URL for a bundle, so the pane reloads when it changes. */
export function publishedViewerSrc(shortCode: string, updatedAt: string): string {
  return `/artifacts/${encodeURIComponent(shortCode)}/?v=${encodeURIComponent(updatedAt)}`;
}

/** Reload message the workspace viewer posts into a framed bundle page. */
export const FRAME_RELOAD_MESSAGE = "agents:artifact-reload";
