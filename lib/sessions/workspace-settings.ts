/**
 * The checks an admin's workspace `sessions` config gets, shared by create
 * (POST /api/workspaces) and update (PATCH /api/workspaces/:id).
 */
import { getDb } from "@/lib/db";
import { harnessCatalog, herdrServerKeys, isRemoteServer, runAsServerKeys } from "./herdr.js";
import { CHAT_HARNESS, type CatalogHarness, type WorkspaceSessionsConfig, normalizeSessionsConfig } from "./workspace-config";

/**
 * `agentId`: the agent the workspace is (or will be) bound to. `remote`: the remote
 * server its folder is on (meta.remote), whose harnesses must stay on a remote server.
 */
export function validateWorkspaceSessions(input: unknown, { agentId, remote = null }: { agentId: string | null | undefined; remote?: string | null }): WorkspaceSessionsConfig {
  const catalog = harnessCatalog() as CatalogHarness[];
  const userIds = (getDb().prepare("SELECT id FROM users").all() as Array<{ id: number }>).map((u) => u.id);
  const sessions = normalizeSessionsConfig(input, catalog, herdrServerKeys(), userIds, runAsServerKeys());
  // A harness reads its persona from the folder, so the workspace must name its agent.
  const persona = sessions.harnesses.find((h) => catalog.find((c) => c.id === h.id)?.kind);
  if (persona && !agentId) throw new Error("Bind this workspace to an agent before adding a harness");
  const runsHarness = sessions.harnesses.some((h) => h.id !== CHAT_HARNESS);
  if (remote && runsHarness && !(sessions.server && isRemoteServer(sessions.server))) {
    throw new Error(`This workspace's folder is on another machine (${remote}); its sessions must run on a remote herdr server`);
  }
  return sessions;
}
