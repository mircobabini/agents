/**
 * Music Plugin for Stranger Agents.
 *
 * Music generation tools backed by Modal serverless GPU apps:
 * - generateSong — text-to-music via ACE-Step 1.5 (general/instrumental,
 *   default), MiniMax Music 3 (full vocal songs), or HeartMuLa (older vocal)
 * - splitStems — spleeter stem separation for a workspace audio file
 * - checkMusicJob — poll a job and save finished audio into artifacts/
 *
 * Also contributes the "Write Lyrics" skill (skills/write-lyrics.md) — the
 * phased lyric-writing engine used standalone or via the suno-prompt skill.
 * The skill auto-loads when a message asks for lyrics, and new lyrics files
 * in a disk workspace are gated on its Phase 1 draft (lyrics-gate.ts).
 *
 * Jobs run async on Modal. Tools talk to the "music-api" Modal app via
 * token-authed JSON endpoints. Requires env: MUSIC_API_BASE
 * (e.g. https://<workspace>--music-api) and MUSIC_API_TOKEN.
 * Disk-backed workspaces only — outputs are binary files.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tool } from "ai";
import { z } from "zod";
import { addFilter } from "@/lib/plugins/hooks";
import type { StrangerAgentsPlugin } from "@/lib/plugins/types";
import {
  resolveWorkspacePath,
  touchWorkspace,
  workspacePluginAllows,
  type DbWorkspace,
  type WorkspacePolicyContext,
} from "@/lib/workspaces";
import { gateLyricsWrites } from "./lyrics-gate";

const TOOL_NAMES = ["generateSong", "splitStems", "checkMusicJob"];
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const POLL_BUDGET_MS = 50_000;
const POLL_INTERVAL_MS = 5_000;

// Auto-load write-lyrics when a message asks for lyrics to be written or reworked.
const WRITE_LYRICS_TRIGGERS = [
  String.raw`\b(write|rewrite|re-write|draft|redo|revise|finish|complete)\b.{0,40}\blyrics?\b`,
  String.raw`\blyrics?\b.{0,30}\b(write|rewrite|re-write|draft|redo|revise)\b`,
  String.raw`\b(write|draft)\b.{0,20}\b(a|the|another|new|this)\b.{0,20}\bsong\b`,
];

const CONFIG_ERROR = "Music generation is not configured (MUSIC_API_BASE / MUSIC_API_TOKEN missing).";
const WORKSPACE_ERROR = "Music tools need a disk-backed workspace (e.g. Music Studio) so audio files can be saved.";

const MUSIC_PROMPT = `## Music Generation Tools

You can generate real audio, not just prompts. Three models are available via **generateSong**:

- **acestep** (default) — ACE-Step 1.5, the general model. Takes a prose style description (the tags field), optional lyrics, and a real instrumental flag. Handles instrumental, ambient, cinematic, and electronic tracks properly, and generates in seconds rather than minutes.
- **music3** — MiniMax Music 3, the long-form vocal model. Takes full lyrics with [Verse]/[Chorus] tags on their own lines plus a prose (or structured) music description in tags. Best for complete songs with vocals, arrangement, and structure — up to five minutes. Minutes, not seconds.
- **heartmula** — older VOCAL song model. Takes full lyrics with [verse]/[chorus] plus comma-separated style tags. It always sings, and lyric length drives song length: short or bracket-tags-only lyrics produce broken output. Prefer **music3** for new vocal songs.

Choosing a model:
- Instrumental / ambient / background music → **acestep** with instrumental: true. Never try to coax an instrumental out of heartmula.
- A song with your lyrics where the vocal performance is the point → **music3**. Put each section tag on its own line. Write tags as a real description (genre, vocal gender/timbre, arrangement), not comma-tags. Spell a *full band that stays in* — name guitars + bass + drums + a color instrument. "Simple/raw/close" makes a hollow bed. No reference audio (no guitar loops); describe the riff in the caption. Full songs: lengthMs 180000–240000.
- Quick sketches and iterations → **acestep**; it's fast enough to iterate on style descriptions in near real time.
- Want vocals removed from any finished track → **splitStems** and drop the vocals stem.

All models return a jobId. **checkMusicJob** polls it (waits up to ~1 minute per call); when the job finishes it saves the audio into artifacts/ and tells you the paths. ACE-Step jobs usually finish by the first check; music3 and heartmula take a few checks — if it's still pending after a couple, tell the user it's cooking and to ask again in a few minutes rather than polling forever.`;

function apiConfig(): { base: string; token: string } | null {
  const base = process.env.MUSIC_API_BASE?.trim().replace(/\/+$/, "");
  const token = process.env.MUSIC_API_TOKEN?.trim();
  if (!base || !token) return null;
  return { base, token };
}

function endpoint(base: string, name: string): string {
  return `${base}-${name}.modal.run`;
}

async function callApi(name: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const config = apiConfig();
  if (!config) return { error: CONFIG_ERROR };
  try {
    const res = await fetch(endpoint(config.base, name), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, token: config.token }),
    });
    if (!res.ok) return { error: `Music API ${name} failed: HTTP ${res.status}` };
    return (await res.json()) as Record<string, unknown>;
  } catch (err) {
    return { error: `Music API ${name} failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function writeBinary(ws: DbWorkspace, relPath: string, data: Buffer): string {
  const abs = resolveWorkspacePath(ws, relPath.replace(/^\/+/, ""));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, data);
  touchWorkspace(ws.id);
  return relPath.replace(/^\/+/, "");
}

function slugify(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "track";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createMusicTools(ws: DbWorkspace | null | undefined) {
  return {
    generateSong: tool({
      description:
        "Generate a track (MP3) on GPU. model 'acestep' (default): prose style description in tags, optional lyrics, supports instrumental — fast (seconds). model 'music3': MiniMax Music 3 full song from lyrics + music description — minutes, best vocal path. model 'heartmula': older vocal model, comma-separated style tags. Returns a jobId — follow up with checkMusicJob.",
      inputSchema: z.object({
        title: z.string().describe("Track title, used for the output filename"),
        model: z.enum(["acestep", "music3", "heartmula"]).optional().describe("acestep (default): general/instrumental/ambient, prose caption. music3: MiniMax Music 3 vocal songs. heartmula: older vocal model."),
        tags: z.string().describe("For acestep/music3: a prose style description, e.g. 'warm acoustic pop, soft female vocal, 96 BPM'. For heartmula: comma-separated style tags, e.g. 'piano,drum and bass,female vocal'"),
        lyrics: z.string().optional().describe("Full lyrics with [Verse]/[Chorus] section tags on their own lines. Required for music3 and heartmula unless music3 instrumental is set. Optional for acestep."),
        lyricsPath: z.string().optional().describe("Workspace path of a lyrics file to use instead of inline lyrics"),
        instrumental: z.boolean().optional().describe("acestep/music3: no vocals. acestep defaults to true when no lyrics are given."),
        lengthMs: z.number().optional().describe("Track length in ms. music3: cap, default 180000, max 300000. heartmula: ceiling, default 240000. acestep: target duration, omit to let the model decide."),
        seed: z.number().optional().describe("music3 only: reproducibility seed, default 42."),
      }),
      execute: async ({ title, model, tags, lyrics, lyricsPath, instrumental, lengthMs, seed }) => {
        if (!ws?.root_path) return { error: WORKSPACE_ERROR };
        const chosen = model || "acestep";
        let lyricsText = lyrics?.trim() || "";
        if (!lyricsText && lyricsPath) {
          try {
            lyricsText = readFileSync(resolveWorkspacePath(ws, lyricsPath), "utf-8").trim();
          } catch {
            return { error: `Could not read lyrics file: ${lyricsPath}` };
          }
        }
        if (chosen === "heartmula" && !lyricsText) {
          return { error: "heartmula needs lyrics (or lyricsPath) — it's a vocal model. For instrumentals use model: acestep." };
        }
        if (chosen === "music3" && !lyricsText && !instrumental) {
          return { error: "music3 needs lyrics (or lyricsPath), or instrumental: true." };
        }
        const body: Record<string, unknown> = { model: chosen, lyrics: lyricsText, tags };
        if (chosen === "acestep") {
          body.instrumental = instrumental ?? !lyricsText;
          if (lengthMs) body.max_audio_length_ms = lengthMs;
        } else if (chosen === "music3") {
          body.instrumental = Boolean(instrumental);
          body.max_audio_length_ms = lengthMs || 180_000;
          if (seed != null) body.seed = seed;
        } else {
          body.max_audio_length_ms = lengthMs || 240_000;
        }
        const result = await callApi("submit-song", body);
        if (result.error) return { error: result.error };
        return {
          jobId: result.call_id,
          kind: "song",
          model: chosen,
          outPath: `artifacts/${slugify(title)}.mp3`,
          note: chosen === "acestep"
            ? "Generating — acestep is fast, checkMusicJob will usually have it on the first call."
            : "Song is generating (takes a few minutes). Call checkMusicJob with this jobId, kind, and outPath.",
        };
      },
    }),

    splitStems: tool({
      description:
        "Split a workspace audio file into stems (vocals/drums/bass/other) with spleeter on GPU. Returns a jobId — follow up with checkMusicJob. Takes a minute or two.",
      inputSchema: z.object({
        path: z.string().describe("Workspace path of the audio file to split, e.g. artifacts/my-song.mp3"),
        stems: z.number().optional().default(4).describe("Number of stems: 2 (vocals/accompaniment), 4, or 5"),
      }),
      execute: async ({ path, stems }) => {
        if (!ws?.root_path) return { error: WORKSPACE_ERROR };
        let audio: Buffer;
        try {
          audio = readFileSync(resolveWorkspacePath(ws, path));
        } catch {
          return { error: `Could not read audio file: ${path}` };
        }
        if (audio.length > MAX_UPLOAD_BYTES) return { error: `File too large to split (${Math.round(audio.length / 1e6)} MB, max 30 MB).` };
        const filename = path.split("/").pop() || "input.mp3";
        const result = await callApi("submit-stems", {
          audio_b64: audio.toString("base64"),
          filename,
          stems: stems || 4,
        });
        if (result.error) return { error: result.error };
        const base = filename.replace(/\.[^.]+$/, "");
        return {
          jobId: result.call_id,
          kind: "stems",
          outPath: `artifacts/${slugify(base)}-stems`,
          note: "Stems are processing. Call checkMusicJob with this jobId, kind, and outPath.",
        };
      },
    }),

    checkMusicJob: tool({
      description:
        "Check a music job started by generateSong or splitStems. Waits up to ~1 minute; if the job finishes, saves the audio into the workspace and returns the file paths.",
      inputSchema: z.object({
        jobId: z.string().describe("The jobId returned by generateSong or splitStems"),
        kind: z.enum(["song", "stems"]).describe("Job type"),
        outPath: z.string().describe("Output path from the submitting tool: mp3 path for songs, directory for stems"),
      }),
      execute: async ({ jobId, kind, outPath }) => {
        if (!ws?.root_path) return { error: WORKSPACE_ERROR };
        const pollName = kind === "song" ? "poll-song" : "poll-stems";
        const deadline = Date.now() + POLL_BUDGET_MS;
        for (;;) {
          const result = await callApi(pollName, { call_id: jobId });
          if (result.error) return { error: result.error };
          if (result.status === "error") return { error: `Job failed: ${result.error || result.status}` };
          if (result.status === "done") {
            if (kind === "song") {
              const saved = writeBinary(ws, outPath, Buffer.from(String(result.mp3_b64), "base64"));
              return { status: "done", savedFiles: [saved] };
            }
            const files = Array.isArray(result.files) ? (result.files as Array<{ name: string; b64: string }>) : [];
            const savedFiles = files.map((f) => writeBinary(ws, `${outPath.replace(/\/+$/, "")}/${f.name}`, Buffer.from(f.b64, "base64")));
            return { status: "done", savedFiles };
          }
          if (Date.now() + POLL_INTERVAL_MS > deadline) {
            return { status: "pending", note: "Still generating. Check again in a few minutes with the same jobId." };
          }
          await sleep(POLL_INTERVAL_MS);
        }
      },
    }),
  };
}

function allowsMusicTools(policy: WorkspacePolicyContext["workspacePolicy"]): boolean {
  return TOOL_NAMES.some((name) => workspacePluginAllows(policy, "music", "tools", name));
}

let writeLyricsSkill: string | null = null;
function getWriteLyricsSkill(): string {
  if (writeLyricsSkill !== null) return writeLyricsSkill;
  try {
    writeLyricsSkill = readFileSync(join(process.cwd(), "plugins", "music", "skills", "write-lyrics.md"), "utf-8");
  } catch {
    writeLyricsSkill = "";
  }
  return writeLyricsSkill;
}

const musicPlugin: StrangerAgentsPlugin = {
  name: "music",
  label: "Music",
  description: "Music generation (ACE-Step instrumental/general, MiniMax Music 3 vocal songs, HeartMuLa fallback) and stem separation on Modal GPU",

  register() {
    addFilter("tools:register", (tools: Record<string, unknown>, context?: WorkspacePolicyContext) => {
      if (!allowsMusicTools(context?.workspacePolicy)) return tools;
      return { ...tools, ...createMusicTools(context?.workspace) };
    });

    addFilter("tools:register", (tools: Record<string, unknown>, context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "music", "skills", "write-lyrics")) return tools;
      return gateLyricsWrites(tools, context?.workspace);
    });

    addFilter("system:promptSections", (sections: unknown[], context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "music", "context", "music-tools")) return sections;
      return [...sections, { id: "music-tools", plugin: "music", content: MUSIC_PROMPT }];
    });

    addFilter(
      "skills:list",
      (
        skills: Array<{
          id: string;
          name: string;
          description: string;
          content: string;
          category?: string;
          modelTier?: string;
          defaultMode?: string;
          suppressIdentity?: boolean;
          conversationFirst?: boolean;
          triggers?: string[];
        }>,
        context?: WorkspacePolicyContext,
      ) => {
        if (!workspacePluginAllows(context?.workspacePolicy, "music", "skills", "write-lyrics")) return skills;
        const content = getWriteLyricsSkill();
        if (!content) return skills;
        return [
          ...skills,
          {
            id: "write-lyrics",
            name: "Write Lyrics",
            description:
              "Phased lyric writing: stream-of-consciousness draft, seed selection, structure + rhyme locking, canon iteration, observed-cliché filter.",
            content,
            category: "Stranger Agents",
            modelTier: "top",
            defaultMode: "chat",
            suppressIdentity: true,
            conversationFirst: true,
            triggers: WRITE_LYRICS_TRIGGERS,
          },
        ];
      },
    );
  },
};

export default musicPlugin;
