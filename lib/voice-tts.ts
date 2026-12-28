/**
 * Inline Voice Mode TTS, server side: validate synthesis requests, resolve per-agent
 * voice overrides strictly server-side, and stream audio from an OpenAI-compatible
 * /v1/audio/speech endpoint or an xAI /v1/tts endpoint.
 * Route: app/api/voice/speak/route.ts.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_TTS_BASE_URL = "https://api.openai.com";
export const DEFAULT_TTS_MODEL = "gpt-4o-mini-tts";
export const DEFAULT_TTS_VOICE = "alloy";
export const DEFAULT_TTS_FORMAT = "mp3";
export const DEFAULT_TTS_LANGUAGE = "auto";
export const VOICE_TTS_MAX_CHARS = 4096;
/** Raw HTTP body byte cap enforced before JSON.parse. */
export const VOICE_TTS_MAX_BODY_BYTES = 32 * 1024;
const VOICE_NAME_MAX_CHARS = 128;
const VOICE_TTS_TIMEOUT_MS = 45_000;

const SAFE_AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const XAI_HOSTS = new Set(["api.x.ai", "api.grok.com"]);

const CONTENT_TYPE_BY_FORMAT: Record<string, string> = {
  mp3: "audio/mpeg",
  opus: "audio/opus",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  pcm: "audio/pcm",
};

export class VoiceTtsError extends Error {
  readonly status: number;
  /** Upstream detail for server logs only; never sent to clients. */
  readonly detail?: string;
  constructor(message: string, status: number, detail?: string) {
    super(message);
    this.name = "VoiceTtsError";
    this.status = status;
    this.detail = detail;
  }
}

export type SpeakRequestInput = {
  text: string;
  agentId?: string;
};

/**
 * Validate POST /api/voice/speak JSON payload strictly.
 * Client-supplied `voice` fields are intentionally ignored so voice selection
 * stays server-controlled (VOICE_TTS_AGENT_VOICES -> agent meta -> VOICE_TTS_VOICE).
 */
export function validateSpeakRequest(body: unknown): SpeakRequestInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new VoiceTtsError("Expected a JSON object with text.", 400);
  }
  const obj = body as Record<string, unknown>;
  if (typeof obj.text !== "string") {
    throw new VoiceTtsError("Missing or invalid text field.", 400);
  }
  const text = obj.text.trim();
  if (!text) {
    throw new VoiceTtsError("Text must not be empty.", 400);
  }
  if (text.length > VOICE_TTS_MAX_CHARS) {
    throw new VoiceTtsError(`Text exceeds maximum length of ${VOICE_TTS_MAX_CHARS} characters.`, 400);
  }

  let agentId: string | undefined;
  if (obj.agentId !== undefined && obj.agentId !== null) {
    if (typeof obj.agentId !== "string") throw new VoiceTtsError("Invalid agentId field.", 400);
    const clean = obj.agentId.trim();
    if (clean.length > VOICE_NAME_MAX_CHARS) throw new VoiceTtsError("agentId is too long.", 400);
    if (clean) agentId = clean;
  }

  return { text, agentId };
}

/** Read a request body as UTF-8 while rejecting payloads larger than maxBytes before JSON.parse. */
export async function readBoundedBodyText(request: Request, maxBytes = VOICE_TTS_MAX_BODY_BYTES): Promise<string> {
  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new VoiceTtsError("Request body is too large.", 413);
  }
  if (!request.body) {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new VoiceTtsError("Request body is too large.", 413);
    }
    return text;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new VoiceTtsError("Request body is too large.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

/** True when the resolved TTS URL targets an xAI /v1/tts endpoint. */
export function isXaiTtsEndpoint(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    const path = parsed.pathname.replace(/\/+$/, "");
    if (path.endsWith("/v1/tts")) return true;
    return XAI_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Build the upstream TTS speech URL, routing xAI hosts to /v1/tts and OpenAI-compatible hosts to /v1/audio/speech. */
export function buildTtsSpeechUrl(rawBaseUrl?: string): string {
  const trimmed = (rawBaseUrl || DEFAULT_TTS_BASE_URL).trim().replace(/\/+$/, "");
  if (!trimmed) return `${DEFAULT_TTS_BASE_URL}/v1/audio/speech`;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VoiceTtsError("Voice synthesis endpoint URL is invalid.", 503);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new VoiceTtsError("Voice synthesis endpoint URL must use http or https.", 503);
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path.endsWith("/v1/audio/speech") || path.endsWith("/v1/tts")) {
    return `${parsed.origin}${path}${parsed.search}`;
  }
  const isXaiHost = XAI_HOSTS.has(parsed.hostname.toLowerCase());
  if (path.endsWith("/v1")) {
    return `${parsed.origin}${path}/${isXaiHost ? "tts" : "audio/speech"}${parsed.search}`;
  }
  return `${parsed.origin}${path}/${isXaiHost ? "v1/tts" : "v1/audio/speech"}${parsed.search}`;
}

/** True when the configured base URL targets api.openai.com. */
export function isOpenAiTtsBaseUrl(rawBaseUrl?: string): boolean {
  const trimmed = (rawBaseUrl || DEFAULT_TTS_BASE_URL).trim();
  if (!trimmed) return true;
  try {
    return new URL(trimmed).hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

/** Resolve the bearer key without forwarding OPENAI_API_KEY to unrelated custom TTS hosts. */
export function resolveTtsApiKey(opts: { baseUrl?: string; voiceTtsApiKey?: string; openaiApiKey?: string }): string {
  const explicit = (opts.voiceTtsApiKey || "").trim();
  if (explicit) return explicit;
  if (isOpenAiTtsBaseUrl(opts.baseUrl)) return (opts.openaiApiKey || "").trim();
  return "";
}

/** Parse VOICE_TTS_AGENT_VOICES JSON map into lowercase-keyed voice overrides. */
export function parseAgentVoiceMap(raw?: string): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      const k = key.trim().toLowerCase();
      if (!k || typeof val !== "string") continue;
      const v = val.trim();
      if (v && v.length <= VOICE_NAME_MAX_CHARS) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function parseIdentityVoice(raw: string): string | null {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    if (key !== "voice") continue;
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "").trim();
    if (val && val.length <= VOICE_NAME_MAX_CHARS) return val;
  }
  return null;
}

/** Read optional per-agent `voice` from DATA_DIR/context/agents/<agentId>/{meta.json,identity.md}. */
export function readAgentMetaVoice(agentId: string, dataDir: string): string | null {
  const clean = agentId.trim();
  if (!clean || !SAFE_AGENT_ID.test(clean) || clean.includes("..")) return null;
  const folder = join(dataDir, "context", "agents", clean);

  const metaPath = join(folder, "meta.json");
  if (existsSync(metaPath)) {
    try {
      const raw = JSON.parse(readFileSync(metaPath, "utf-8")) as { voice?: unknown };
      if (typeof raw.voice === "string") {
        const v = raw.voice.trim();
        if (v && v.length <= VOICE_NAME_MAX_CHARS) return v;
      }
    } catch {
      /* ignore malformed meta.json */
    }
  }

  const identityPath = join(folder, "identity.md");
  if (existsSync(identityPath)) {
    try {
      const v = parseIdentityVoice(readFileSync(identityPath, "utf-8"));
      if (v) return v;
    } catch {
      /* ignore unreadable identity.md */
    }
  }

  return null;
}

/** Resolve final voice name strictly server-side: env agent map > agent meta > defaultVoice > fallbackDefault. */
export function resolveVoiceName(opts: {
  agentId?: string;
  defaultVoice?: string;
  fallbackDefault?: string;
  agentVoicesMap?: Record<string, string>;
  readAgentVoice?: (agentId: string) => string | null;
}): string {
  if (opts.agentId?.trim()) {
    const key = opts.agentId.trim().toLowerCase();
    const mapped = opts.agentVoicesMap?.[key];
    if (mapped) return mapped;
    const fromMeta = opts.readAgentVoice?.(opts.agentId.trim());
    if (fromMeta) return fromMeta;
  }
  const configured = opts.defaultVoice?.trim();
  if (configured) return configured;
  return opts.fallbackDefault !== undefined ? opts.fallbackDefault : DEFAULT_TTS_VOICE;
}

/** Build the JSON body for either xAI `/v1/tts` or OpenAI-compatible `/v1/audio/speech`. */
export function buildTtsRequestBody(opts: {
  url: string;
  text: string;
  model?: string;
  voice?: string;
  responseFormat?: string;
  language?: string;
}): Record<string, unknown> {
  const responseFormat = (opts.responseFormat || "").trim().toLowerCase() || DEFAULT_TTS_FORMAT;
  if (isXaiTtsEndpoint(opts.url)) {
    const body: Record<string, unknown> = {
      text: opts.text,
      language: (opts.language || "").trim() || DEFAULT_TTS_LANGUAGE,
      output_format: { codec: responseFormat },
    };
    const voiceId = (opts.voice || "").trim();
    if (voiceId) body.voice_id = voiceId;
    return body;
  }

  return {
    model: (opts.model || "").trim() || DEFAULT_TTS_MODEL,
    input: opts.text,
    voice: (opts.voice || "").trim() || DEFAULT_TTS_VOICE,
    response_format: responseFormat,
  };
}

export type SynthesizeSpeechOptions = {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  voice?: string;
  responseFormat?: string;
  language?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
};

export type SynthesizedAudio = {
  stream: ReadableStream<Uint8Array>;
  contentType: string;
};

/** Call the OpenAI-compatible or xAI TTS endpoint and return the streaming audio body. */
export async function synthesizeSpeech(text: string, opts: SynthesizeSpeechOptions): Promise<SynthesizedAudio> {
  const url = buildTtsSpeechUrl(opts.baseUrl);
  const apiKey = (opts.apiKey || "").trim();
  if (isOpenAiTtsBaseUrl(opts.baseUrl) && !apiKey) {
    throw new VoiceTtsError(
      "Voice synthesis is not configured on this server (VOICE_TTS_API_KEY or OPENAI_API_KEY is missing).",
      503,
    );
  }

  const responseFormat = (opts.responseFormat || "").trim().toLowerCase() || DEFAULT_TTS_FORMAT;
  const payload = buildTtsRequestBody({
    url,
    text,
    model: opts.model,
    voice: opts.voice,
    responseFormat,
    language: opts.language,
  });

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const timeout = AbortSignal.timeout(VOICE_TTS_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const doFetch = opts.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await doFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    if (timeout.aborted) throw new VoiceTtsError("Voice synthesis timed out.", 504);
    throw new VoiceTtsError(
      "Could not reach the voice synthesis service.",
      502,
      err instanceof Error ? err.message : String(err),
    );
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new VoiceTtsError(`Voice synthesis failed (HTTP ${res.status}).`, 502, body.slice(0, 500));
  }
  if (!res.body) {
    throw new VoiceTtsError("Voice synthesis service returned an empty audio response.", 502);
  }

  const rawType = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() || "";
  const contentType = rawType.startsWith("audio/") || rawType === "application/octet-stream"
    ? rawType
    : (CONTENT_TYPE_BY_FORMAT[responseFormat] ?? "audio/mpeg");

  return { stream: res.body, contentType };
}

export type VoiceSpeakRouteDeps = {
  isVoiceEnabled: () => boolean;
  getSession: (request: Request) => Promise<unknown | null>;
  config: {
    baseUrl?: string;
    voiceTtsApiKey?: string;
    openaiApiKey?: string;
    model?: string;
    defaultVoice?: string;
    responseFormat?: string;
    language?: string;
    agentVoicesRaw?: string;
  };
  readAgentVoice?: (agentId: string) => string | null;
  fetchImpl?: typeof fetch;
  logError?: (...args: unknown[]) => void;
};

/** Full POST /api/voice/speak handler with injectable deps for route-level testing. */
export async function handleVoiceSpeakPost(request: Request, deps: VoiceSpeakRouteDeps): Promise<Response> {
  if (!deps.isVoiceEnabled()) return Response.json({ error: "Not found" }, { status: 404 });
  const session = await deps.getSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  let rawText: string;
  try {
    rawText = await readBoundedBodyText(request, VOICE_TTS_MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof VoiceTtsError) return Response.json({ error: err.message }, { status: err.status });
    return Response.json({ error: "Could not read request body." }, { status: 400 });
  }

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(rawText);
  } catch {
    return Response.json({ error: "Expected a JSON request body." }, { status: 400 });
  }

  let input: SpeakRequestInput;
  try {
    input = validateSpeakRequest(rawBody);
  } catch (err) {
    if (err instanceof VoiceTtsError) return Response.json({ error: err.message }, { status: err.status });
    return Response.json({ error: "Invalid request." }, { status: 400 });
  }

  let targetUrl: string;
  try {
    targetUrl = buildTtsSpeechUrl(deps.config.baseUrl);
  } catch (err) {
    if (err instanceof VoiceTtsError) return Response.json({ error: err.message }, { status: err.status });
    return Response.json({ error: "Voice synthesis endpoint URL is invalid." }, { status: 503 });
  }

  const voice = resolveVoiceName({
    agentId: input.agentId,
    defaultVoice: deps.config.defaultVoice,
    // Omit voice_id on xAI /v1/tts when unset rather than sending OpenAI's "alloy".
    fallbackDefault: isXaiTtsEndpoint(targetUrl) ? "" : DEFAULT_TTS_VOICE,
    agentVoicesMap: parseAgentVoiceMap(deps.config.agentVoicesRaw),
    readAgentVoice: deps.readAgentVoice,
  });

  const apiKey = resolveTtsApiKey({
    baseUrl: deps.config.baseUrl,
    voiceTtsApiKey: deps.config.voiceTtsApiKey,
    openaiApiKey: deps.config.openaiApiKey,
  });

  try {
    const audio = await synthesizeSpeech(input.text, {
      baseUrl: deps.config.baseUrl,
      apiKey,
      model: deps.config.model,
      voice,
      responseFormat: deps.config.responseFormat,
      language: deps.config.language,
      signal: request.signal,
      fetchImpl: deps.fetchImpl,
    });
    return new Response(audio.stream, {
      status: 200,
      headers: {
        "Content-Type": audio.contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    if (request.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    const log = deps.logError ?? console.error;
    if (err instanceof VoiceTtsError) {
      if (err.status >= 500) log("[voice/speak]", err.message, err.detail ?? "");
      return Response.json({ error: err.message }, { status: err.status });
    }
    log("[voice/speak]", err);
    return Response.json({ error: "Voice synthesis failed." }, { status: 500 });
  }
}
