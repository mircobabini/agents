import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { generateText } from "ai";

import { setJobAiDescription, type DbScheduledJob } from "@/lib/db";
import { AUTO_CLASSIFIER_MODEL_ID, getAutoTierModel, getChatModels } from "@/lib/models";
import { getLanguageModel } from "@/lib/providers";
import { getSchedulerJobType } from "@/lib/scheduler/registry";
import { humanSchedule } from "@/lib/scheduler/schedule";

type DescribeResult = {
  description: string | null;
  cached: boolean;
  generated_at: string | null;
  error?: string;
};

async function readSource(sourcePath?: string) {
  if (!sourcePath) {
    return { excerpt: null, mtime: 0 };
  }
  try {
    const path = resolve(process.cwd(), sourcePath);
    const [metadata, source] = await Promise.all([
      stat(path),
      readFile(path),
    ]);
    return {
      excerpt: source.subarray(0, 8192).toString("utf8"),
      mtime: metadata.mtimeMs,
    };
  } catch {
    return { excerpt: null, mtime: 0 };
  }
}

function cleanDescription(text: string) {
  const collapsed = text.replace(/\s+/g, " ").trim();
  const unquoted = collapsed.replace(/^["'“”]+|["'“”]+$/g, "").trim();
  return unquoted.length > 240 ? `${unquoted.slice(0, 239).trimEnd()}…` : unquoted;
}

export async function describeJob(
  job: DbScheduledJob,
  force = false,
): Promise<DescribeResult> {
  try {
    const type = getSchedulerJobType(job.job_type);
    if (!type) {
      throw new Error("job type unavailable");
    }
    const source = await readSource(type.sourcePath);
    const hash = createHash("sha256")
      .update(
        JSON.stringify({
          job_type: job.job_type,
          schedule_kind: job.schedule_kind,
          schedule_expr: job.schedule_expr,
          interval_seconds: job.interval_seconds,
          timezone: job.timezone,
          config: job.config,
          source_mtime: source.mtime,
        }),
      )
      .digest("hex");
    if (
      !force &&
      job.ai_description &&
      job.ai_description_hash === hash
    ) {
      return {
        description: job.ai_description,
        cached: true,
        generated_at: job.ai_described_at,
      };
    }

    let schedule = job.schedule_expr || "";
    try {
      schedule = humanSchedule(job);
    } catch {}
    let config: unknown = {};
    try {
      config = JSON.parse(job.config);
    } catch {}
    const sourceSection = source.excerpt
      ? `\n\nJob source (first 8KB of ${type.sourcePath}):\n---\n${source.excerpt}\n---`
      : "";
    const prompt = `Explain what this scheduled job does in ONE SHORT SENTENCE (under 120 characters). Focus on WHAT, not when/how.

Job name: ${job.name}
Job type: ${type.id} — ${type.label}.${type.description ? ` ${type.description}` : ""}
Schedule: ${schedule}
Config: ${JSON.stringify(config)}${sourceSection}

Respond with ONLY the one-line description. No quotes, no preamble.`;
    const modelId = getChatModels().some(
      (model) => model.id === AUTO_CLASSIFIER_MODEL_ID,
    )
      ? AUTO_CLASSIFIER_MODEL_ID
      : getAutoTierModel("base");
    const model = await getLanguageModel(modelId);
    const { text } = await generateText({
      model,
      prompt,
      temperature: 0,
      maxOutputTokens: 150,
    });
    const description = cleanDescription(text);
    if (!description) {
      throw new Error("LLM returned an empty description");
    }
    const generatedAt = new Date().toISOString();
    setJobAiDescription(job.id, {
      description,
      hash,
      model: modelId,
    });
    return {
      description,
      cached: false,
      generated_at: generatedAt,
    };
  } catch (error) {
    return {
      description: job.ai_description ?? null,
      cached: false,
      generated_at: job.ai_described_at,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
