/**
 * Whether a workspace's folder may be used on this machine. A workspace whose
 * sessions run on a remote herdr server (or was created with its folder there)
 * has no folder here, and one naming a herdr server missing from config is
 * unknown: both fail closed, so a path that happens to exist on this box is
 * never read, written, or run in instead.
 */
import { herdrServers } from "@/lib/sessions/herdr.js";
import { workspaceHerdrServer } from "@/lib/sessions/workspace-config";

type WorkspaceLike = { kind?: string | null; root_path?: string | null; meta?: string | Record<string, unknown> | null } | null | undefined;

export type LocalDiskBlock = { code: "remote_server" | "unknown_server"; server: string; message: string };

export class WorkspaceNotLocalError extends Error {
  code: LocalDiskBlock["code"];
  server: string;
  constructor(block: LocalDiskBlock) {
    super(block.message);
    this.code = block.code;
    this.server = block.server;
  }
}

function metaObject(meta: unknown): Record<string, unknown> {
  if (!meta) return {};
  if (typeof meta === "object") return meta as Record<string, unknown>;
  try { const v = JSON.parse(String(meta)); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

/** The remote server key stored at creation (`meta.remote`), or null. */
export function workspaceRemoteMarker(ws: WorkspaceLike): string | null {
  const v = metaObject(ws?.meta).remote;
  return typeof v === "string" && v ? v : null;
}

/** Why this workspace's folder can't be used on this machine, or null when it can. */
export function workspaceLocalDiskBlock(ws: WorkspaceLike): LocalDiskBlock | null {
  if (!ws) return null;
  const server = workspaceHerdrServer(ws);
  const marker = workspaceRemoteMarker(ws);
  if (marker) {
    const name = server ?? marker;
    return { code: "remote_server", server: name, message: `This workspace's folder is on the remote herdr server "${name}", not on this machine` };
  }
  if (!server) return null;
  const srv = herdrServers().get(server);
  if (!srv) return { code: "unknown_server", server, message: `This workspace runs on herdr server "${server}", which isn't configured, so its folder isn't used from here` };
  if (srv.remote) return { code: "remote_server", server, message: `This workspace's folder is on the remote herdr server "${server}", not on this machine` };
  return null;
}

/** Throws WorkspaceNotLocalError unless the workspace's folder is on this machine. */
export function assertWorkspaceLocal(ws: WorkspaceLike): void {
  const block = workspaceLocalDiskBlock(ws);
  if (block) throw new WorkspaceNotLocalError(block);
}
