/**
 * Mode system for Stranger Agents.
 *
 * Modes are behavioral presets that affect system prompt injection
 * and can boost "sometimes" references to auto-include.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Mode = {
  id: string;
  name: string;
  icon: string;
  prompt: string;
};

let modesCache: Mode[] | null = null;

export function getModes(): Mode[] {
  if (modesCache) return modesCache;
  try {
    const raw = readFileSync(join(process.cwd(), "content", "modes.json"), "utf-8");
    modesCache = JSON.parse(raw) as Mode[];
  } catch {
    modesCache = [
      { id: "chat", name: "Chat", icon: "💬", prompt: "You are in conversational mode." },
    ];
  }
  return modesCache;
}
