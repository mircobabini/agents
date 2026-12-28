// generateStructuredWithModel against a local OpenAI-compatible mock: which model served, skim-model
// parking + the down log line, and the agent_reads.model column.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type * as ReadingModule from "../plugins/feeds/lib/reading";
import type * as ReadingModelsModule from "../plugins/feeds/lib/reading-models";
import type * as DbModule from "../lib/db";

const requests: string[] = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const model = JSON.parse(body || "{}").model as string;
    requests.push(model);
    if (model === "skim-x") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unauthorized" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "c1",
        object: "chat.completion",
        created: 1,
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: JSON.stringify({ interest: 6.5, surprise: 4.2, brief: "ok" }) },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

const dir = mkdtempSync(join(tmpdir(), "reading-structured-"));
mkdirSync(join(dir, "config"));
const entry = (id: string) => ({ id, name: id, provider: "openai-compatible", supportsTools: false, note: "", baseURL, authCommand: "printf token" });
writeFileSync(join(dir, "config", "models.json"), JSON.stringify([entry("std-x"), entry("skim-x")]));
process.env.DATA_DIR = join(dir, "data");
mkdirSync(process.env.DATA_DIR);
process.env.STRANGER_AGENTS_READING_MODEL = "std-x";
process.env.STRANGER_AGENTS_READING_MODEL_SKIM = "skim-x";
(globalThis as { require?: NodeJS.Require }).require = createRequire(import.meta.url);
register("../scripts/test-ts-loader.mjs", import.meta.url);
const originalCwd = process.cwd();
const reading: typeof ReadingModule = await import("../plugins/feeds/lib/reading" + ".ts");
const models: typeof ReadingModelsModule = await import("../plugins/feeds/lib/reading-models" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
process.chdir(dir);

after(() => {
  process.chdir(originalCwd);
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const { z } = await import("zod");
const Skim = z.object({ interest: z.number(), surprise: z.number(), brief: z.string() });

test("a skim model auth failure falls back, parks, logs down once, and reports the serving model", async () => {
  models.resetReadingModelExhaustion();
  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (m: string) => logged.push(m);
  try {
    const call = () => reading.generateStructuredWithModel({ modelId: "skim-x", schema: Skim, system: "s", prompt: "p" });
    const first = await call();
    assert.equal(first.modelId, "std-x");
    assert.equal(first.object.interest, 6.5);
    // One request to the skim model: no JSON-text retry on an auth failure.
    assert.deepEqual(requests, ["skim-x", "std-x"]);
    const second = await call();
    assert.equal(second.modelId, "std-x");
    assert.deepEqual(requests, ["skim-x", "std-x", "std-x"]);
    const downs = logged.filter((l) => l.startsWith("[reading] skim model skim-x down ("));
    assert.equal(downs.length, 1);
  } finally {
    console.warn = warn;
    models.resetReadingModelExhaustion();
  }
});

test("agent_reads has a nullable model column", () => {
  const cols = getDb().prepare("PRAGMA table_info(agent_reads)").all() as Array<{ name: string; notnull: number }>;
  const model = cols.find((c) => c.name === "model");
  assert.ok(model);
  assert.equal(model.notnull, 0);
});
