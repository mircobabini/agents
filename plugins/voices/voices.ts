/**
 * Voice profile loading and formatting.
 *
 * Voices load from two locations:
 * 1. plugins/voices/content/ — bundled defaults that ship with the repo
 * 2. {DATA_DIR}/voices/ — instance-specific voices (custom, personal)
 *
 * Instance voices with the same filename override bundled defaults.
 */

import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { appConfig } from "@/config/app";

export type VoiceProfile = {
  id: string;
  name: string;
  content: string;
  /** Whether this voice is a bundled default or instance-specific */
  source: "bundled" | "instance";
};

const BUNDLED_DIR = join(process.cwd(), "plugins", "voices", "content");
const instanceDir = () => join(appConfig.paths.dataDir, "voices");

let voiceCache: VoiceProfile[] | null = null;

function parseVoice(id: string, content: string, source: "bundled" | "instance"): VoiceProfile {
  const nameMatch = content.match(/^#\s+(.+)/m);
  const name = nameMatch
    ? nameMatch[1]
        .replace("'s Voice Profile", "")
        .replace("'s Voice", "")
        .replace(" Voice", "")
        .trim()
    : id.charAt(0).toUpperCase() + id.slice(1);
  return { id, name, content, source };
}

function loadFromDir(dir: string, source: "bundled" | "instance"): VoiceProfile[] {
  try {
    if (!existsSync(dir)) return [];
    const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
    return files.map((file) => {
      const content = readFileSync(join(dir, file), "utf-8");
      const id = file.replace(/\.md$/, "");
      return parseVoice(id, content, source);
    });
  } catch {
    return [];
  }
}

/** Load all available voice profiles (bundled + instance, instance wins on conflict) */
export function getVoices(): VoiceProfile[] {
  if (voiceCache !== null) return voiceCache;

  const bundled = loadFromDir(BUNDLED_DIR, "bundled");
  const instance = loadFromDir(instanceDir(), "instance");

  // Merge: instance voices override bundled ones with the same id
  const merged = new Map<string, VoiceProfile>();
  for (const v of bundled) merged.set(v.id, v);
  for (const v of instance) merged.set(v.id, v);

  voiceCache = [...merged.values()].sort((a, b) => {
    // "default" first, then alphabetical
    if (a.id === "default") return -1;
    if (b.id === "default") return 1;
    return a.name.localeCompare(b.name);
  });

  return voiceCache;
}

/** Get a specific voice by ID */
export function getVoice(id: string): VoiceProfile | null {
  return getVoices().find((v) => v.id === id) || null;
}

/** Clear cache (call after adding/removing voice files) */
export function clearVoiceCache(): void {
  voiceCache = null;
}

/** Save a voice to the instance directory */
export function saveVoice(id: string, content: string): VoiceProfile {
  const dir = instanceDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.md`), content, "utf-8");
  clearVoiceCache();
  return parseVoice(id, content, "instance");
}

/** Delete an instance voice. Returns false if it's a bundled voice (can't delete). */
export function deleteVoice(id: string): boolean {
  const filePath = join(instanceDir(), `${id}.md`);
  if (!existsSync(filePath)) return false;
  unlinkSync(filePath);
  clearVoiceCache();
  return true;
}

/** Format a voice profile for system prompt injection */
export function formatVoiceForPrompt(voice: VoiceProfile): string {
  return `## Active Voice Profile: ${voice.name}\n\nWhen creating or editing documents/artifacts, write in this voice:\n\n${voice.content}`;
}
