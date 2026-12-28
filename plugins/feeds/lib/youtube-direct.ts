/**
 * Direct YouTube transcript fetching via python youtube-transcript-api,
 * tried before the feeds:read:youtube filter (Firecrawl) when available.
 *
 * On VPS deployments YouTube usually IP-blocks unauthenticated transcript
 * requests, so blindly trying direct-first would burn a failed request on
 * every video. Three-state availability avoids that:
 *
 *   FEEDS_YOUTUBE_DIRECT=on    always try direct first
 *   FEEDS_YOUTUBE_DIRECT=off   never try direct (firecrawl-only boxes)
 *   FEEDS_YOUTUBE_DIRECT=auto  (default) probe python availability once per
 *                              process; on an IP-block error, disable the
 *                              direct path for BLOCK_COOLDOWN_MS so
 *                              subsequent reads go straight to the fallback.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const TRANSCRIPT_TIMEOUT_MS = 60000;
const BLOCK_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export class YouTubeDirectError extends Error {
  code: "UNAVAILABLE" | "NO_TRANSCRIPT" | "BLOCKED" | "FETCH_FAILED";
  constructor(message: string, code: YouTubeDirectError["code"]) {
    super(message);
    this.code = code;
  }
}

// Handles both youtube-transcript-api v1.x (YouTubeTranscriptApi().fetch)
// and the pre-1.0 module-level get_transcript API.
const PY_FETCH_SCRIPT = `
import sys, json
video_id = sys.argv[1]
try:
    from youtube_transcript_api import YouTubeTranscriptApi
    duration = None
    try:
        segments = list(YouTubeTranscriptApi().fetch(video_id))
        text = " ".join(s.text for s in segments)
        if segments:
            last = segments[-1]
            duration = float(last.start) + float(getattr(last, "duration", 0) or 0)
    except AttributeError:
        segments = YouTubeTranscriptApi.get_transcript(video_id)
        text = " ".join(s["text"] for s in segments)
        if segments:
            duration = float(segments[-1]["start"]) + float(segments[-1].get("duration", 0) or 0)
    print(json.dumps({"ok": True, "text": text, "duration": duration}))
except Exception as e:
    print(json.dumps({"ok": False, "error": type(e).__name__ + ": " + str(e)}))
`;

const PY_PROBE_SCRIPT = "import youtube_transcript_api";

const PYTHON_BIN = process.env.FEEDS_YOUTUBE_PYTHON || "python3";

let probeResult: boolean | null = null;
let blockedUntil = 0;

function directMode(): "on" | "off" | "auto" {
  const v = (process.env.FEEDS_YOUTUBE_DIRECT || "auto").toLowerCase();
  if (v === "on" || v === "off") return v;
  return "auto";
}

async function pythonAvailable(): Promise<boolean> {
  if (probeResult !== null) return probeResult;
  try {
    await execFileAsync(PYTHON_BIN, ["-c", PY_PROBE_SCRIPT], { timeout: 10000 });
    probeResult = true;
  } catch {
    console.warn(
      `[feeds:youtube] direct transcript path unavailable (${PYTHON_BIN} or youtube-transcript-api missing) — using fallback provider only`,
    );
    probeResult = false;
  }
  return probeResult;
}

/** Whether the direct path should be attempted right now. */
export async function directPathEnabled(): Promise<boolean> {
  const mode = directMode();
  if (mode === "off") return false;
  if (Date.now() < blockedUntil) return false;
  if (!(await pythonAvailable())) return false;
  return true;
}

/** Error class names from youtube-transcript-api that mean "this box's IP is blocked". */
const BLOCK_ERROR_MARKERS = [
  "IpBlocked",
  "RequestBlocked",
  "TooManyRequests",
  "YouTubeRequestFailed",
];

/** Error class names that mean "this specific video has no transcript" — not a box problem. */
const NO_TRANSCRIPT_MARKERS = [
  "NoTranscriptFound",
  "TranscriptsDisabled",
  "VideoUnavailable",
  "NoTranscriptAvailable",
  "AgeRestricted",
];

/**
 * Fetch a transcript directly. Throws YouTubeDirectError; a BLOCKED error
 * also starts the cooldown so later calls skip straight to the fallback.
 * durationSeconds is the end of the last caption segment (a close lower bound
 * on the video length), or null when unknown.
 */
export async function fetchTranscriptDirect(
  videoId: string,
): Promise<{ text: string; durationSeconds: number | null }> {
  if (!(await directPathEnabled())) {
    throw new YouTubeDirectError("Direct transcript path disabled or unavailable", "UNAVAILABLE");
  }
  let stdout: string;
  try {
    const result = await execFileAsync(PYTHON_BIN, ["-c", PY_FETCH_SCRIPT, videoId], {
      timeout: TRANSCRIPT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (e) {
    throw new YouTubeDirectError(
      `Transcript subprocess failed: ${e instanceof Error ? e.message : String(e)}`,
      "FETCH_FAILED",
    );
  }
  let payload: { ok: boolean; text?: string; duration?: number | null; error?: string };
  try {
    payload = JSON.parse(stdout.trim().split("\n").pop() || "{}");
  } catch {
    throw new YouTubeDirectError(`Unparseable transcript output: ${stdout.slice(0, 200)}`, "FETCH_FAILED");
  }
  if (payload.ok && payload.text?.trim()) {
    const duration = Number(payload.duration);
    return {
      text: payload.text.trim(),
      durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
    };
  }
  const error = payload.error || "unknown error";
  if (BLOCK_ERROR_MARKERS.some((m) => error.includes(m))) {
    blockedUntil = Date.now() + BLOCK_COOLDOWN_MS;
    console.warn(
      `[feeds:youtube] direct path looks IP-blocked (${error}) — disabling for 24h, falling back to provider`,
    );
    throw new YouTubeDirectError(error, "BLOCKED");
  }
  if (NO_TRANSCRIPT_MARKERS.some((m) => error.includes(m))) {
    throw new YouTubeDirectError(error, "NO_TRANSCRIPT");
  }
  throw new YouTubeDirectError(error, "FETCH_FAILED");
}

export function extractYouTubeId(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname === "youtu.be") {
      const id = u.pathname.replace(/^\//, "").split("/")[0];
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (u.pathname.startsWith("/embed/") || u.pathname.startsWith("/shorts/")) {
      const id = u.pathname.split("/")[2] || "";
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    const v = u.searchParams.get("v");
    return v && /^[A-Za-z0-9_-]{11}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** Lightweight title/channel lookup via YouTube oEmbed (no auth, no quota). */
export async function fetchOEmbedMeta(
  videoId: string,
): Promise<{ title: string; author: string }> {
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
      { signal: AbortSignal.timeout(10000) },
    );
    if (res.ok) {
      const data = (await res.json()) as { title?: string; author_name?: string };
      return {
        title: data.title || `YouTube Video ${videoId}`,
        author: data.author_name || "YouTube",
      };
    }
  } catch {
    /* fall through */
  }
  return { title: `YouTube Video ${videoId}`, author: "YouTube" };
}
