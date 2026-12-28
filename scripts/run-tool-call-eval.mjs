#!/usr/bin/env node
import { readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const scenarios = JSON.parse(readFileSync(join(root, "scripts/tool-call-eval-scenarios.json"), "utf8"));

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function parseList(value, fallback) {
  return (value || fallback).split(",").map((s) => s.trim()).filter(Boolean);
}

const baseUrl = arg("url", process.env.STRANGER_AGENTS_URL || "http://localhost:3017");
const apiKey = arg("key", process.env.STRANGER_AGENTS_API_KEY);
const models = parseList(arg("models"), "claude-opus-4-7,openai/gpt-5.4,deepseek/deepseek-v4-pro,moonshotai/kimi-k2.6");
const outPath = arg("out", join(root, "data/tool-call-eval-results.jsonl"));

if (!apiKey) {
  console.error("Missing STRANGER_AGENTS_API_KEY.");
  process.exit(1);
}

mkdirSync(dirname(outPath), { recursive: true });

function headers() {
  return {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${apiKey}`,
  };
}

async function api(method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: headers(),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} failed ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function streamChat(threadId, model, prompt) {
  const started = Date.now();
  const res = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      threadId,
      model,
      messages: [
        {
          id: `eval-${Date.now()}`,
          role: "user",
          parts: [{ type: "text", text: prompt }],
          content: prompt,
        },
      ],
    }),
  });
  const raw = await res.text();
  if (!res.ok) {
    return { ok: false, status: res.status, raw, text: "", durationMs: Date.now() - started };
  }

  let text = "";
  const streamErrors = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    try {
      const chunk = JSON.parse(line.slice(6));
      if (chunk.type === "text-delta") text += chunk.delta;
      if (chunk.type === "error") streamErrors.push(chunk.errorText || "stream error");
    } catch {}
  }
  return { ok: streamErrors.length === 0, status: res.status, raw, text, streamErrors, durationMs: Date.now() - started };
}

for (const model of models) {
  for (const scenario of scenarios) {
    const thread = await api("POST", "/api/threads", {
      title: `Tool eval: ${scenario.id} (${model})`,
      model,
    });
    process.stderr.write(`running ${scenario.id} on ${model}...\n`);
    const result = await streamChat(thread.id, model, scenario.prompt);
    appendFileSync(outPath, JSON.stringify({
      timestamp: new Date().toISOString(),
      model,
      scenarioId: scenario.id,
      threadId: thread.id,
      prompt: scenario.prompt,
      ...result,
    }) + "\n");
  }
}

process.stderr.write(`wrote ${outPath}\n`);
