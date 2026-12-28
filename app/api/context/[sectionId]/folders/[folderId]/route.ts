/**
 * Folder-level operations for folder-structured sections.
 *
 * PATCH  — select this folder (for select-one sections)
 * POST   — create a new folder with initial files
 * DELETE — delete the folder and all its files
 */
import { selectFile, createFolder, deleteFolder, folderAccess, getFolders, isInvitedUser, isSafePathSegment, saveFolderFile, writeFolderMeta } from "@/lib/context";
import { getDb } from "@/lib/db";

/** Keeps only ids of users that exist, so a typo can't share with whoever gets that id later. */
function existingUserIds(ids: unknown[]): number[] {
  const ints = [...new Set(ids.filter((n): n is number => Number.isInteger(n)))];
  if (!ints.length) return [];
  const rows = getDb()
    .prepare(`SELECT id FROM users WHERE id IN (${ints.map(() => "?").join(",")})`)
    .all(...ints) as Array<{ id: number }>;
  return rows.map((r) => r.id);
}
import { getSessionFromCookie } from "@/lib/auth";

type Params = { params: Promise<{ sectionId: string; folderId: string }> };

export async function PATCH(request: Request, { params }: Params) {
  const { sectionId, folderId } = await params;
  const body = await request.json();
  const session = await getSessionFromCookie();
  const userId = session?.userId;
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSafePathSegment(folderId) || folderAccess(sectionId, folderId, session) === "none") {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  if (body.selected === true) {
    selectFile(sectionId, folderId, userId);
    const folders = getFolders(sectionId, userId);
    const folder = folders.find((f) => f.id === folderId);
    return Response.json(folder || { ok: true });
  }

  // Meta update (scope / ownerId / sharedWith). Admin-only.
  // Visual identity (emoji / accentColor) lives on identity.md frontmatter, not meta.json.
  if (body.meta && typeof body.meta === "object") {
    if (session.role !== "admin") {
      return Response.json({ error: "Admin required" }, { status: 403 });
    }
    const requested = body.meta as { scope?: string; ownerId?: number | null; sharedWith?: unknown };
    const next = writeFolderMeta(sectionId, folderId, {
      scope: requested.scope === "user" || requested.scope === "shared" ? requested.scope : undefined,
      ownerId: requested.ownerId === null || typeof requested.ownerId === "number" ? requested.ownerId : undefined,
      sharedWith: Array.isArray(requested.sharedWith) ? existingUserIds(requested.sharedWith) : undefined,
    });
    return Response.json({ ok: true, meta: next });
  }

  return Response.json({ error: "No action" }, { status: 400 });
}

export async function POST(request: Request, { params }: Params) {
  const { sectionId, folderId } = await params;
  const body = await request.json();
  const session = await getSessionFromCookie();
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSafePathSegment(folderId)) return Response.json({ error: "Invalid folder id" }, { status: 400 });
  if (session.role !== "admin" && isInvitedUser(session.userId)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }
  // Creating agents is admin-only (the app's Create agent and the saveAgent tool are too).
  if (sectionId === "agents" && session.role !== "admin") {
    return Response.json({ error: "Only admins can create agents" }, { status: 403 });
  }

  const created = createFolder(sectionId, folderId);
  if (!created) {
    return Response.json({ error: "Folder already exists or invalid section" }, { status: 409 });
  }

  // Create initial files if provided
  const initialFiles = body.files as Array<{ id: string; name: string; content: string }> | undefined;
  if (Array.isArray(initialFiles)) {
    for (const f of initialFiles) {
      if (typeof f?.id !== "string" || !isSafePathSegment(f.id)) continue;
      saveFolderFile(sectionId, folderId, f.id, f.name, f.content);
    }
  }

  // New agents default to personal (owned by creator). Admins promote to
  // shared via the Personal/Shared pill on the agent card.
  if (sectionId === "agents") {
    writeFolderMeta(sectionId, folderId, { scope: "user", ownerId: session.userId });
  }

  return Response.json({ ok: true, folderId }, { status: 201 });
}

export async function DELETE(_request: Request, { params }: Params) {
  const { sectionId, folderId } = await params;
  const session = await getSessionFromCookie();
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSafePathSegment(folderId)) return Response.json({ error: "Not found" }, { status: 404 });
  const access = folderAccess(sectionId, folderId, session);
  if (access === "none") return Response.json({ error: "Not found" }, { status: 404 });
  if (access !== "write") return Response.json({ error: "Forbidden" }, { status: 403 });
  const deleted = deleteFolder(sectionId, folderId);
  if (!deleted) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  return Response.json({ ok: true });
}
