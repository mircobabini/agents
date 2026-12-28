/**
 * Gemini video understanding for YouTube URLs — the "eyes and ears" step of a
 * watch. Produces a neutral audiovisual description; the agent's own take is
 * written afterwards by the reading model (see watching.ts).
 *
 * Streams streamGenerateContent (SSE) because long agentic jobs can fail on
 * synchronous requests. Processing mode is picked by duration: STATIC frame
 * sampling for short clips, AGENTIC (model-driven seeking) for long videos,
 * where STATIC would blow the 1M-token input limit.
 *
 * Env:
 *   STRANGER_AGENTS_VIDEO_MODEL                (default gemini-3.8-flash)
 *   STRANGER_AGENTS_VIDEO_MODEL_FALLBACK       (default gemini-3.6-flash)
 *   STRANGER_AGENTS_VIDEO_AGENTIC_MIN_SECONDS  (default 600)
 *   GOOGLE_AI_API_KEY, falling back to GEMINI_API_KEY
 */

export type VideoProcessing = "AGENTIC" | "STATIC";

export type VideoWatchConfig = {
  model: string;
  fallbackModel: string | null;
  agenticMinSeconds: number;
  apiKey: string;
};

export type WatchUsage = {
  promptTokens: number | null;
  toolUseTokens: number | null;
  thoughtTokens: number | null;
  outputTokens: number | null;
};

export type WatchVideoResult = {
  description: string;
  model: string;
  processing: VideoProcessing;
  usage: WatchUsage;
  durationMs: number;
};

const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const WATCH_TIMEOUT_MS = 10 * 60 * 1000;
const OVERLOAD_RETRIES = 2;
const RETRY_BACKOFF_MS = [3_000, 10_000];

export const WATCH_REPORT_MARKER = "===WATCH REPORT===";

export function videoWatchConfig(
  env: Record<string, string | undefined> = process.env,
): VideoWatchConfig {
  const model = env.STRANGER_AGENTS_VIDEO_MODEL?.trim() || "gemini-3.8-flash";
  const fallbackRaw = env.STRANGER_AGENTS_VIDEO_MODEL_FALLBACK?.trim() ?? "gemini-3.6-flash";
  const minSeconds = Number(env.STRANGER_AGENTS_VIDEO_AGENTIC_MIN_SECONDS);
  return {
    model,
    fallbackModel: fallbackRaw && fallbackRaw !== model ? fallbackRaw : null,
    agenticMinSeconds: Number.isFinite(minSeconds) && minSeconds > 0 ? minSeconds : 600,
    apiKey: env.GOOGLE_AI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim() || "",
  };
}

export function videoWatchConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(videoWatchConfig(env).apiKey);
}

const SPOKEN_WORDS_PER_MINUTE = 150;

/**
 * Rough video length from transcript word count at a typical speaking pace; null without a transcript.
 * Undercounts music, silence, and unspaced scripts, so it is only a fallback for items with no stored duration.
 */
export function estimateDurationFromTranscript(transcript: string | null | undefined): number | null {
  const words = transcript?.trim() ? transcript.trim().split(/\s+/).length : 0;
  return words > 0 ? Math.round((words / SPOKEN_WORDS_PER_MINUTE) * 60) : null;
}

/** Unknown duration → STATIC; the caller retries AGENTIC if that overflows the token limit. */
export function chooseProcessing(
  durationSeconds: number | null | undefined,
  agenticMinSeconds: number,
): VideoProcessing {
  if (durationSeconds == null || !Number.isFinite(durationSeconds)) return "STATIC";
  return durationSeconds >= agenticMinSeconds ? "AGENTIC" : "STATIC";
}

export function buildWatchPrompt(args: { title?: string | null; channel?: string | null }): string {
  const meta = [
    args.title ? `Title: ${args.title}` : "",
    args.channel ? `Channel: ${args.channel}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return `Watch and listen to this entire video. Write a neutral, factual audiovisual description for someone who cannot see or hear it. Describe only what is actually in the video — no opinions, no praise, no guesses presented as fact. If something is unclear, say so.
${meta ? `\n${meta}\n` : ""}
Write the final answer in Markdown. Start it with this exact line on its own:
${WATCH_REPORT_MARKER}
Then use these sections:

## Summary
2-4 sentences: what the video is and what happens in it.

## Timeline
Timestamped (MM:SS, or H:MM:SS for long videos) ranges describing what is on screen as it changes: setting, people, actions, shots. For long talking-head videos, group into broader segments and note only visual changes.

## Editing and pacing
Cut frequency, camera work, transitions, effects, overall rhythm.

## On-screen text and graphics
Titles, captions, lower thirds, overlays, slides, code, charts — quote short text verbatim.

## Sound and music
For music: tempo (approximate BPM), key instruments, production texture, vocal delivery, structure. For speech: who speaks, delivery, audio quality, background sound. Do not transcribe speech at length.

## Verification details
Three specific visual details only someone who actually watched would know.`;
}

export function buildWatchRequest(args: {
  videoUrl: string;
  processing: VideoProcessing;
  prompt: string;
  mimeType?: string;
}) {
  return {
    contents: [
      {
        parts: [
          {
            file_data: { file_uri: args.videoUrl, mime_type: args.mimeType || "video/mp4" },
            media_processing: args.processing,
          },
          { text: args.prompt },
        ],
      },
    ],
  };
}

export type VideoWatchErrorCode =
  | "NO_KEY"
  | "TOKEN_LIMIT"
  | "OVERLOADED"
  | "HTTP"
  | "STREAM"
  | "EMPTY"
  | "TIMEOUT";

export class VideoWatchError extends Error {
  code: VideoWatchErrorCode;
  status?: number;
  constructor(message: string, code: VideoWatchErrorCode, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Map an HTTP status + error body to a VideoWatchError. */
export function classifyHttpError(status: number, body: string): VideoWatchError {
  const snippet = body.replace(/\s+/g, " ").slice(0, 400);
  if (status === 400 && /input token count exceeds/i.test(body)) {
    return new VideoWatchError(`HTTP 400: ${snippet}`, "TOKEN_LIMIT", status);
  }
  if (status === 429 || status === 500 || status === 503 || status === 504) {
    return new VideoWatchError(`HTTP ${status}: ${snippet}`, "OVERLOADED", status);
  }
  return new VideoWatchError(`HTTP ${status}: ${snippet}`, "HTTP", status);
}

/**
 * Incremental SSE parser. Gemini separates events with CRLF, so carriage
 * returns are dropped before splitting on blank lines.
 */
export function createSseParser() {
  let buf = "";
  const drain = (final: boolean): unknown[] => {
    const out: unknown[] = [];
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0 || (final && buf.trim())) {
      let event: string;
      if (i >= 0) {
        event = buf.slice(0, i);
        buf = buf.slice(i + 2);
      } else {
        event = buf;
        buf = "";
      }
      const data = event
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data || data === "[DONE]") continue;
      try {
        out.push(JSON.parse(data));
      } catch {
        throw new VideoWatchError(`Unparseable SSE event: ${data.slice(0, 200)}`, "STREAM");
      }
    }
    return out;
  };
  return {
    push(chunk: string): unknown[] {
      buf += chunk.replace(/\r/g, "");
      return drain(false);
    },
    flush(): unknown[] {
      return drain(true);
    },
  };
}

export function parseSseEvents(raw: string): unknown[] {
  const parser = createSseParser();
  return [...parser.push(raw), ...parser.flush()];
}

type GeminiPart = {
  text?: string;
  thought?: boolean;
  toolCall?: unknown;
  toolResponse?: unknown;
  functionCall?: unknown;
  thoughtSignature?: string;
};

type GeminiEvent = {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  usageMetadata?: {
    promptTokenCount?: number;
    toolUsePromptTokenCount?: number;
    thoughtsTokenCount?: number;
    candidatesTokenCount?: number;
  };
  error?: { code?: number; message?: string; status?: string };
};

export type StreamAccumulator = {
  text: string;
  toolCalls: number;
  finishReason: string | null;
  usage: WatchUsage;
};

export function emptyAccumulator(): StreamAccumulator {
  return {
    text: "",
    toolCalls: 0,
    finishReason: null,
    usage: { promptTokens: null, toolUseTokens: null, thoughtTokens: null, outputTokens: null },
  };
}

/** Fold one SSE event into the accumulator. Thought and tool parts are skipped. */
export function accumulateEvent(acc: StreamAccumulator, raw: unknown): StreamAccumulator {
  const event = raw as GeminiEvent;
  if (event.error) {
    const status = typeof event.error.code === "number" ? event.error.code : 0;
    throw classifyHttpError(status, event.error.message || JSON.stringify(event.error));
  }
  const candidate = event.candidates?.[0];
  for (const part of candidate?.content?.parts ?? []) {
    if (part.toolCall || part.functionCall) acc.toolCalls++;
    if (part.thought) continue;
    if (typeof part.text === "string") acc.text += part.text;
  }
  if (candidate?.finishReason) acc.finishReason = candidate.finishReason;
  const u = event.usageMetadata;
  if (u) {
    acc.usage = {
      promptTokens: u.promptTokenCount ?? acc.usage.promptTokens,
      toolUseTokens: u.toolUsePromptTokenCount ?? acc.usage.toolUseTokens,
      thoughtTokens: u.thoughtsTokenCount ?? acc.usage.thoughtTokens,
      outputTokens: u.candidatesTokenCount ?? acc.usage.outputTokens,
    };
  }
  return acc;
}

// "thought" glued to a line start or right after sentence punctuation marks a leaked reasoning block.
const THOUGHT_LEAK_RE = /(^|[.!?:)"'\]])thought[ \t]*\n/gm;

/** Drop agentic reasoning that leaked into the visible text. */
export function stripThoughtLeak(text: string): string {
  if (!/^\s*thought[ \t]*\n/.test(text)) return text;
  let lastEnd = -1;
  for (const m of text.matchAll(THOUGHT_LEAK_RE)) lastEnd = (m.index ?? 0) + m[0].length;
  const after = lastEnd >= 0 ? text.slice(lastEnd) : text;
  // The final answer's first heading, at a line start or glued onto the reasoning's last sentence.
  const heading = /(^|[.!?)"'\]*])#{1,6}\s/m.exec(after);
  return heading ? after.slice(heading.index + heading[1].length) : after;
}

/** The final report: text after the last marker, or leak-stripped text when the marker is missing. */
export function extractWatchReport(text: string): string {
  const idx = text.lastIndexOf(WATCH_REPORT_MARKER);
  if (idx >= 0) return text.slice(idx + WATCH_REPORT_MARKER.length).trim();
  return stripThoughtLeak(text).trim();
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

async function streamOnce(args: {
  model: string;
  processing: VideoProcessing;
  videoUrl: string;
  prompt: string;
  mimeType?: string;
  apiKey: string;
  signal?: AbortSignal;
  fetchImpl: FetchLike;
}): Promise<StreamAccumulator> {
  const url = `${API_BASE}/${encodeURIComponent(args.model)}:streamGenerateContent?alt=sse`;
  const timeout = AbortSignal.timeout(WATCH_TIMEOUT_MS);
  const signal = args.signal ? AbortSignal.any([args.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await args.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": args.apiKey },
      body: JSON.stringify(
        buildWatchRequest({ videoUrl: args.videoUrl, processing: args.processing, prompt: args.prompt, mimeType: args.mimeType }),
      ),
      signal,
    });
  } catch (e) {
    if (timeout.aborted) throw new VideoWatchError("Video watch timed out", "TIMEOUT");
    throw e;
  }
  if (!res.ok) throw classifyHttpError(res.status, await res.text().catch(() => ""));
  if (!res.body) throw new VideoWatchError("Empty response body", "STREAM");

  const acc = emptyAccumulator();
  const parser = createSseParser();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const event of parser.push(decoder.decode(value, { stream: true }))) {
        accumulateEvent(acc, event);
      }
    }
    for (const event of parser.push(decoder.decode())) accumulateEvent(acc, event);
    for (const event of parser.flush()) accumulateEvent(acc, event);
  } catch (e) {
    if (timeout.aborted) throw new VideoWatchError("Video watch timed out", "TIMEOUT");
    throw e;
  } finally {
    reader.releaseLock();
  }
  return acc;
}

/**
 * Watch a public YouTube video, or a Gemini Files API upload (pass its uri,
 * mimeType, and your own prompt). Retries overloaded (429/5xx) responses with
 * backoff, then falls back to the fallback model; a STATIC request that
 * overflows the token limit is retried once as AGENTIC.
 */
export async function watchVideo(args: {
  videoUrl: string;
  durationSeconds?: number | null;
  title?: string | null;
  channel?: string | null;
  /** Replaces the default neutral-description prompt. */
  prompt?: string;
  mimeType?: string;
  signal?: AbortSignal;
  config?: VideoWatchConfig;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}): Promise<WatchVideoResult> {
  const config = args.config ?? videoWatchConfig();
  if (!config.apiKey) {
    throw new VideoWatchError("No GOOGLE_AI_API_KEY or GEMINI_API_KEY configured", "NO_KEY");
  }
  const fetchImpl = args.fetchImpl ?? ((input, init) => fetch(input, init));
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = args.log ?? ((line: string) => console.warn(line));
  const prompt = args.prompt ?? buildWatchPrompt({ title: args.title, channel: args.channel });
  const models = [config.model, ...(config.fallbackModel ? [config.fallbackModel] : [])];
  const started = Date.now();
  let processing = chooseProcessing(args.durationSeconds, config.agenticMinSeconds);
  let escalated = false;
  let lastError: unknown = null;

  for (const model of models) {
    for (let attempt = 0; attempt <= OVERLOAD_RETRIES; attempt++) {
      if (args.signal?.aborted) throw new VideoWatchError("Video watch aborted", "TIMEOUT");
      try {
        const acc = await streamOnce({
          model,
          processing,
          videoUrl: args.videoUrl,
          prompt,
          mimeType: args.mimeType,
          apiKey: config.apiKey,
          signal: args.signal,
          fetchImpl,
        });
        const description = extractWatchReport(acc.text);
        if (!description) {
          throw new VideoWatchError(
            `Model returned no description (finishReason ${acc.finishReason ?? "unknown"})`,
            "EMPTY",
          );
        }
        return {
          description,
          model,
          processing,
          usage: acc.usage,
          durationMs: Date.now() - started,
        };
      } catch (e) {
        lastError = e;
        const err = e instanceof VideoWatchError ? e : null;
        if (err?.code === "TOKEN_LIMIT" && processing === "STATIC" && !escalated) {
          log(`[feeds:watch] ${model} STATIC overflowed the token limit — retrying AGENTIC`);
          processing = "AGENTIC";
          escalated = true;
          attempt--;
          continue;
        }
        if (err?.code === "OVERLOADED" && attempt < OVERLOAD_RETRIES) {
          const wait = RETRY_BACKOFF_MS[attempt] ?? RETRY_BACKOFF_MS.at(-1)!;
          log(`[feeds:watch] ${model} overloaded (${err.message.slice(0, 80)}) — retry in ${wait}ms`);
          await sleep(wait);
          continue;
        }
        if (err?.code === "OVERLOADED" || err?.code === "EMPTY") break;
        throw e;
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new VideoWatchError("Video watch failed on every model", "OVERLOADED");
}
