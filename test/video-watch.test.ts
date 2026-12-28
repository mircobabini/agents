import assert from "node:assert/strict";
import test from "node:test";
import type * as VideoWatchModule from "../plugins/feeds/lib/video-watch";
const { WATCH_REPORT_MARKER, VideoWatchError, accumulateEvent, buildWatchRequest, chooseProcessing, classifyHttpError, createSseParser, emptyAccumulator, estimateDurationFromTranscript, extractWatchReport, parseSseEvents, stripThoughtLeak, videoWatchConfig, watchVideo }: typeof VideoWatchModule = await import("../plugins/feeds/lib/video-watch" + ".ts");
type VideoWatchConfig = VideoWatchModule.VideoWatchConfig;

const VIDEO = "https://www.youtube.com/watch?v=AAAAAAAAAAA";
const CONFIG: VideoWatchConfig = {
  model: "video-primary",
  fallbackModel: "video-fallback",
  agenticMinSeconds: 600,
  apiKey: "test-key",
};

function sse(events: unknown[], eol = "\r\n"): string {
  return events.map((e) => `data: ${JSON.stringify(e)}${eol}${eol}`).join("");
}

function textEvent(text: string, extra: Record<string, unknown> = {}) {
  return { candidates: [{ content: { role: "model", parts: [{ text, ...extra }] } }] };
}

test("config: defaults, fallback dedupe, key precedence", () => {
  const d = videoWatchConfig({});
  assert.equal(d.model, "gemini-3.8-flash");
  assert.equal(d.fallbackModel, "gemini-3.6-flash");
  assert.equal(d.agenticMinSeconds, 600);
  assert.equal(d.apiKey, "");
  const c = videoWatchConfig({
    STRANGER_AGENTS_VIDEO_MODEL: "m1",
    STRANGER_AGENTS_VIDEO_MODEL_FALLBACK: "m1",
    STRANGER_AGENTS_VIDEO_AGENTIC_MIN_SECONDS: "300",
    GOOGLE_AI_API_KEY: "g",
    GEMINI_API_KEY: "x",
  });
  assert.equal(c.fallbackModel, null, "fallback equal to primary is dropped");
  assert.equal(c.agenticMinSeconds, 300);
  assert.equal(c.apiKey, "g");
  assert.equal(videoWatchConfig({ GEMINI_API_KEY: "x" }).apiKey, "x");
  assert.equal(videoWatchConfig({ STRANGER_AGENTS_VIDEO_AGENTIC_MIN_SECONDS: "nope" }).agenticMinSeconds, 600);
});

test("processing mode: STATIC below the threshold or unknown, AGENTIC at/above", () => {
  assert.equal(chooseProcessing(273, 600), "STATIC");
  assert.equal(chooseProcessing(599.9, 600), "STATIC");
  assert.equal(chooseProcessing(600, 600), "AGENTIC");
  assert.equal(chooseProcessing(13_000, 600), "AGENTIC");
  assert.equal(chooseProcessing(null, 600), "STATIC");
  assert.equal(chooseProcessing(undefined, 600), "STATIC");
  assert.equal(chooseProcessing(Number.NaN, 600), "STATIC");
});

test("estimateDurationFromTranscript: word count at a speaking pace", () => {
  assert.equal(estimateDurationFromTranscript(null), null);
  assert.equal(estimateDurationFromTranscript("   "), null);
  assert.equal(estimateDurationFromTranscript(Array(150).fill("word").join(" ")), 60);
  assert.equal(chooseProcessing(estimateDurationFromTranscript(Array(1600).fill("w").join("\n")), 600), "AGENTIC");
  assert.equal(chooseProcessing(estimateDurationFromTranscript(Array(400).fill("w").join(" ")), 600), "STATIC");
});

test("request: mime_type + media_processing on the video part, prompt after it", () => {
  const body = buildWatchRequest({ videoUrl: VIDEO, processing: "AGENTIC", prompt: "describe" });
  const parts = body.contents[0].parts;
  assert.equal(parts.length, 2);
  assert.deepEqual(parts[0], {
    file_data: { file_uri: VIDEO, mime_type: "video/mp4" },
    media_processing: "AGENTIC",
  });
  assert.deepEqual(parts[1], { text: "describe" });
});

test("SSE: CRLF separators and events split across chunks", () => {
  const raw = sse([textEvent("Hello "), textEvent("world")]);
  assert.equal(parseSseEvents(raw).length, 2);

  const parser = createSseParser();
  const mid = Math.floor(raw.length / 2) + 3;
  const first = parser.push(raw.slice(0, mid));
  const second = parser.push(raw.slice(mid));
  const rest = parser.flush();
  assert.equal(first.length + second.length + rest.length, 2);

  // Trailing event without a blank line is recovered on flush.
  const p2 = createSseParser();
  assert.equal(p2.push(`data: ${JSON.stringify(textEvent("x"))}`).length, 0);
  assert.equal(p2.flush().length, 1);
});

test("SSE accumulate: skips tool and thought parts, keeps usage + finish reason", () => {
  const events = parseSseEvents(
    sse([
      { candidates: [{ content: { parts: [{ thoughtSignature: "sig", toolCall: { id: "t1" } }] } }] },
      { candidates: [{ content: { parts: [{ thoughtSignature: "sig", toolResponse: { id: "t1" } }] } }] },
      textEvent("internal musing", { thought: true }),
      textEvent("## Summary\nA clip.", { thoughtSignature: "sig" }),
      {
        candidates: [{ content: { parts: [{ text: " More." }] }, finishReason: "STOP" }],
        usageMetadata: {
          promptTokenCount: 735,
          toolUsePromptTokenCount: 17040,
          thoughtsTokenCount: 61674,
          candidatesTokenCount: 1526,
        },
      },
    ]),
  );
  const acc = emptyAccumulator();
  for (const e of events) accumulateEvent(acc, e);
  assert.equal(acc.text, "## Summary\nA clip. More.");
  assert.equal(acc.toolCalls, 1);
  assert.equal(acc.finishReason, "STOP");
  assert.deepEqual(acc.usage, {
    promptTokens: 735,
    toolUseTokens: 17040,
    thoughtTokens: 61674,
    outputTokens: 1526,
  });
});

test("SSE accumulate: an in-stream error event throws a classified error", () => {
  const acc = emptyAccumulator();
  assert.throws(
    () => accumulateEvent(acc, { error: { code: 503, message: "high demand", status: "UNAVAILABLE" } }),
    (e: unknown) => e instanceof VideoWatchError && e.code === "OVERLOADED",
  );
});

test("HTTP errors: token limit, overload, and other 4xx", () => {
  assert.equal(
    classifyHttpError(400, '{"error":{"message":"The input token count exceeds the maximum number of tokens allowed 1048576."}}').code,
    "TOKEN_LIMIT",
  );
  assert.equal(classifyHttpError(503, "busy").code, "OVERLOADED");
  assert.equal(classifyHttpError(429, "quota").code, "OVERLOADED");
  assert.equal(classifyHttpError(400, "mime_type must be set when media_processing is specified.").code, "HTTP");
  assert.equal(classifyHttpError(403, "private video").code, "HTTP");
});

test("report extraction: text after the last marker wins", () => {
  const text = `thought\nI will put the answer under ${WATCH_REPORT_MARKER} soon.\n${WATCH_REPORT_MARKER}\n## Summary\nA dancer on bleachers.`;
  assert.equal(extractWatchReport(text), "## Summary\nA dancer on bleachers.");
  assert.equal(extractWatchReport(`Sure!\n${WATCH_REPORT_MARKER}\n\n## Summary\nX`), "## Summary\nX");
});

test("thought leak: leading reasoning blocks are stripped when the marker is missing", () => {
  const leaked = [
    "thought",
    "The intro has a muted pulse; check the ending around 04:20.thought",
    "The video ends at 04:33.",
    "Let's organize the sections:",
    "- 00:00 - 00:07: title card",
    "## Timeline",
    "- 00:00 - 01:09: Opening shot.",
    "## Sound and music",
    "Mid-tempo, about 92 BPM.",
  ].join("\n");
  const cleaned = extractWatchReport(leaked);
  assert.ok(cleaned.startsWith("## Timeline"), cleaned);
  assert.ok(!cleaned.includes("Let's organize"));
  assert.ok(cleaned.includes("92 BPM"));
});

test("thought leak: final heading glued onto the last reasoning sentence", () => {
  const leaked =
    "thought\nChecking the outro.thought\nDraft:\n- 00:00 title\nEverything is covered.### 1. Timeline\n* 00:00 - 00:07: Title card.";
  assert.equal(extractWatchReport(leaked), "### 1. Timeline\n* 00:00 - 00:07: Title card.");
});

test("thought leak: ordinary text is untouched", () => {
  const normal = "## Summary\nA talk that is food for thought\nabout gardens.";
  assert.equal(stripThoughtLeak(normal), normal);
  assert.equal(extractWatchReport(normal), normal);
});

function streamResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

const OK_BODY = sse([
  textEvent(`${WATCH_REPORT_MARKER}\n## Summary\nA short clip.`),
  {
    candidates: [{ content: { parts: [] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 25000, thoughtsTokenCount: 1000, candidatesTokenCount: 900 },
  },
]);

test("watchVideo: retries overload, then falls back to the fallback model", async () => {
  const calls: Array<{
    url: string;
    headers: Record<string, string>;
    body: { contents: Array<{ parts: Array<Record<string, unknown>> }> };
  }> = [];
  const sleeps: number[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    if (url.includes("/video-primary:")) return streamResponse('{"error":{"code":503}}', 503);
    return streamResponse(OK_BODY);
  };
  const result = await watchVideo({
    videoUrl: VIDEO,
    durationSeconds: 273,
    config: CONFIG,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: () => {},
  });
  assert.equal(result.model, "video-fallback");
  assert.equal(result.processing, "STATIC");
  assert.equal(result.description, "## Summary\nA short clip.");
  assert.equal(result.usage.promptTokens, 25000);
  assert.equal(calls.filter((c) => c.url.includes("/video-primary:")).length, 3);
  assert.equal(sleeps.length, 2);
  assert.ok(calls[0].url.endsWith(":streamGenerateContent?alt=sse"));
  assert.ok(!calls[0].url.includes("test-key"));
  assert.equal(calls[0].headers["x-goog-api-key"], "test-key");
  assert.equal(calls[0].body.contents[0].parts[0].media_processing, "STATIC");
});

test("watchVideo: STATIC token overflow retries once as AGENTIC", async () => {
  const modes: string[] = [];
  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const mode = JSON.parse(String(init?.body)).contents[0].parts[0].media_processing;
    modes.push(mode);
    if (mode === "STATIC") {
      return streamResponse(
        '{"error":{"code":400,"message":"The input token count exceeds the maximum number of tokens allowed 1048576."}}',
        400,
      );
    }
    return streamResponse(OK_BODY);
  };
  const result = await watchVideo({ videoUrl: VIDEO, config: CONFIG, fetchImpl, log: () => {} });
  assert.deepEqual(modes, ["STATIC", "AGENTIC"]);
  assert.equal(result.processing, "AGENTIC");
  assert.equal(result.model, "video-primary");
});

test("watchVideo: non-retryable errors and a missing key fail fast", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return streamResponse('{"error":{"code":403,"message":"Video is private"}}', 403);
  };
  await assert.rejects(
    watchVideo({ videoUrl: VIDEO, config: CONFIG, fetchImpl, log: () => {} }),
    (e: unknown) => e instanceof VideoWatchError && e.code === "HTTP" && e.status === 403,
  );
  assert.equal(calls, 1);
  await assert.rejects(
    watchVideo({ videoUrl: VIDEO, config: { ...CONFIG, apiKey: "" }, fetchImpl }),
    (e: unknown) => e instanceof VideoWatchError && e.code === "NO_KEY",
  );
});
