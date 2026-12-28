// Types for the "My Chrome" relay (lib/browser/remote.mjs).
import type { BrowserSession } from "./manager.mjs";

export type RemoteTabInfo = { key: string; url: string; title: string };
/** A shared tab exposes the same agent API as a server browser session. */
export type RemoteTab = BrowserSession & { key: string; remote: true };

export declare class ExtensionConnection {
  constructor(opts: { userId: number; email: string; send: (m: object) => void; keyId?: string | null; label?: string; closeSocket?: () => void });
  handle(msg: unknown): void;
  close(): void;
}
export declare function noteView(userId: number | string, profile?: string, remoteKey?: string | null): void;
export declare function lastView(userId: number | string): { profile: string; remote: string | null; at: number } | null;
export declare function listConnections(userId: number | string): { keyId: string | null; label: string; tabs: number }[];
export declare function disconnectKey(userId: number | string, keyId: string): void;
export declare function listRemoteTabs(userId: number | string): RemoteTabInfo[];
export declare function getRemoteTab(userId: number | string, key: string): RemoteTab | null;
export declare function getAgentTarget(userId: number | string, profile?: string): RemoteTab | null;
export declare function setAgentTarget(userId: number | string, profile?: string, key?: string | null): void;
