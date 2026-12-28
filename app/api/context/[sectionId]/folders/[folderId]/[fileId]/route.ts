/**
 * File operations within a folder.
 *
 * GET    — read file content (auto-creates agents/<id>/{identity,soul}.md if missing)
 * PUT    — create/replace file
 * PATCH  — update file content/name
 * DELETE — blocked for agent folders (agents always need both files)
 */
import { deleteFolderFile, folderAccess, folderExists, getFolderFile, isSafePathSegment, saveFolderFile } from "@/lib/context";
import { getApiSession } from "@/lib/api-auth";
import { syncAgents } from "@/lib/agents";

/** Refreshes the agents cache table after an identity.md save so name/emoji/accent show everywhere. */
function syncAgentCache(sectionId: string, fileId: string): void {
  if (sectionId !== "agents" || fileId !== "identity") return;
  try {
    syncAgents();
  } catch (e) {
    console.error("[context] syncAgents failed after identity save:", e);
  }
}

type Params = { params: Promise<{ sectionId: string; folderId: string; fileId: string }> };

/**
 * Auto-create only applies to canonical agent files. Otherwise the editor
 * could end up persisting `identity.md`/`soul.md`/anything-else into
 * non-agent folders just because the UI opened the editor with that fileId.
 */
function isAutoCreatable(sectionId: string, fileId: string): boolean {
  return sectionId === "agents" && (fileId === "identity" || fileId === "soul");
}

/** Resolves the caller's access, or the error response to return instead. */
async function authorize(
  request: Request,
  sectionId: string,
  folderId: string,
  fileId: string,
  need: "read" | "write",
): Promise<Response | null> {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSafePathSegment(folderId) || !isSafePathSegment(fileId)) {
    return Response.json({ error: "File not found" }, { status: 404 });
  }
  const access = folderAccess(sectionId, folderId, session);
  if (access === "none") return Response.json({ error: "File not found" }, { status: 404 });
  if (need === "write" && access !== "write") return Response.json({ error: "Forbidden" }, { status: 403 });
  // Writing into an agent folder that doesn't exist yet creates a new (shared) agent: admins only,
  // like POST /api/context/agents/folders/:id and the saveAgent tool.
  if (need === "write" && sectionId === "agents" && session.role !== "admin" && !folderExists(sectionId, folderId)) {
    return Response.json({ error: "Only admins can create agents" }, { status: 403 });
  }
  return null;
}

/** Default content for auto-created agent files */
function agentFileDefaults(folderId: string, fileId: string): { name: string; content: string } {
  const agentName = folderId.charAt(0).toUpperCase() + folderId.slice(1);
  if (fileId === "identity") {
    return { name: agentName, content: `# ${agentName}\n\nDescribe this agent's identity.\n` };
  }
  return { name: `${agentName}'s Soul`, content: `# ${agentName}'s Soul\n\nDescribe this agent's personality and values.\n` };
}

export async function GET(request: Request, { params }: Params) {
  const { sectionId, folderId, fileId } = await params;
  const denied = await authorize(request, sectionId, folderId, fileId, "read");
  if (denied) return denied;
  let file = getFolderFile(sectionId, folderId, fileId);
  if (!file) {
    if (!isAutoCreatable(sectionId, fileId)) {
      return Response.json({ error: "File not found" }, { status: 404 });
    }
    const cannotCreate = await authorize(request, sectionId, folderId, fileId, "write");
    if (cannotCreate) return cannotCreate;
    const defaults = agentFileDefaults(folderId, fileId);
    file = saveFolderFile(sectionId, folderId, fileId, defaults.name, defaults.content);
  }
  return Response.json(file);
}

export async function PUT(request: Request, { params }: Params) {
  const { sectionId, folderId, fileId } = await params;
  const denied = await authorize(request, sectionId, folderId, fileId, "write");
  if (denied) return denied;
  const body = await request.json();

  if (!body.name || body.content === undefined) {
    return Response.json({ error: "name and content are required" }, { status: 400 });
  }

  // Preserve existing identity-card fields (emoji/accentColor) unless the body explicitly
  // sets them. The editor only PUTs name+content, so without this they'd get clobbered.
  const existing = getFolderFile(sectionId, folderId, fileId);
  const file = saveFolderFile(sectionId, folderId, fileId, body.name, body.content, {
    emoji: body.emoji ?? existing?.emoji,
    accentColor: body.accentColor ?? existing?.accentColor,
  });
  syncAgentCache(sectionId, fileId);
  return Response.json(file);
}

export async function PATCH(request: Request, { params }: Params) {
  const { sectionId, folderId, fileId } = await params;
  const denied = await authorize(request, sectionId, folderId, fileId, "write");
  if (denied) return denied;
  const body = await request.json();

  let existing = getFolderFile(sectionId, folderId, fileId);
  if (!existing) {
    if (!isAutoCreatable(sectionId, fileId)) {
      return Response.json({ error: "File not found" }, { status: 404 });
    }
    const defaults = agentFileDefaults(folderId, fileId);
    existing = saveFolderFile(sectionId, folderId, fileId, defaults.name, defaults.content);
  }

  const file = saveFolderFile(
    sectionId,
    folderId,
    fileId,
    body.name || existing.name,
    body.content !== undefined ? body.content : existing.content,
    {
      emoji: body.emoji ?? existing.emoji,
      accentColor: body.accentColor ?? existing.accentColor,
    },
  );
  syncAgentCache(sectionId, fileId);
  return Response.json(file);
}

export async function DELETE(request: Request, { params }: Params) {
  const { sectionId, folderId, fileId } = await params;
  const denied = await authorize(request, sectionId, folderId, fileId, "write");
  if (denied) return denied;

  // Agent folders always need identity + soul; delete the whole folder instead.
  if (sectionId === "agents") {
    return Response.json(
      { error: "Cannot delete individual agent files. Delete the agent instead." },
      { status: 403 },
    );
  }

  const ok = deleteFolderFile(sectionId, folderId, fileId);
  if (!ok) return Response.json({ error: "File not found" }, { status: 404 });
  return Response.json({ success: true });
}
