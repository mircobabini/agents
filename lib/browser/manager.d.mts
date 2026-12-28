// Types for the plain-JS shared browser module (lib/browser/manager.mjs).
export type BrowserDevice = "fit" | "desktop" | "tablet" | "phone";
export type BrowserTab = { id: number; url: string; title: string; active: boolean };
export type BrowserStateMsg = {
  type: "state"; running: boolean; url: string; title: string; canGoBack: boolean; canGoForward: boolean;
  viewport: { width: number; height: number }; device: BrowserDevice; tabs: BrowserTab[]; restricted: boolean;
};
export type AgentTarget = { ref?: string; role?: string; name?: string; text?: string; selector?: string };
export type ActResult = Record<string, unknown> & { settled: string; url: string; title: string; openedTabs?: { id: number; url: string }[] };

export declare class BrowserSession {
  restricted: boolean;
  viewers: Set<unknown>;
  userControl: boolean;
  /** Private origins the user opened from the address bar, which the agent may also use. */
  userOrigins: Set<string>;
  state(): Promise<BrowserStateMsg>;
  agentSnapshot(opts?: { maxChars?: number }): Promise<{ url: string; title: string; tabs: BrowserTab[]; snapshot: string; truncated: boolean }>;
  agentScreenshot(): Promise<{ url: string; title: string; base64: string; mediaType: string }>;
  agentGoto(url: string): Promise<ActResult>;
  agentClick(target: AgentTarget): Promise<ActResult>;
  agentType(target: AgentTarget, text: string, opts?: { clear?: boolean; submit?: boolean }): Promise<ActResult>;
  agentPress(key: string): Promise<ActResult>;
  agentScroll(direction?: "up" | "down", amount?: number): Promise<ActResult>;
  agentTabs(action?: "list" | "new" | "select" | "close", id?: number, url?: string): Promise<{ tabs: BrowserTab[] }>;
  requestHuman(reason: string): { requested: boolean };
}

export declare function getBrowserSession(opts: { dataDir: string; userId: number | string; profile?: string; restricted: boolean }): BrowserSession;
export declare function peekBrowserSession(opts: { userId: number | string; profile?: string }): BrowserSession | null;
export declare function isPrivateAddress(ip: string): boolean;
export declare function allowedForRestricted(url: string): Promise<boolean>;
export declare function normalizeAddress(input: string): string;
