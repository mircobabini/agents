import { generateText } from "ai";
import { getLanguageModel } from "@/lib/providers";
import {
  checkpointPrompt,
  estimateTokens,
  fallbackCheckpoint,
  renderCheckpointTranscript,
  type ContextMessage,
} from "@/lib/context-compaction";

export async function createConversationCheckpoint(
  compacted: ContextMessage[],
  priorSummary: string | null,
  modelId: string,
  abortSignal: AbortSignal,
): Promise<string> {
  const model = await getLanguageModel(modelId);
  let summary = priorSummary || "";
  let batch: ContextMessage[] = [];
  let batchTokens = 0;
  const batches: ContextMessage[][] = [];

  for (const message of compacted) {
    const tokens = estimateTokens(message);
    if (batch.length && batchTokens + tokens > 30_000) {
      batches.push(batch);
      batch = [];
      batchTokens = 0;
    }
    batch.push(message);
    batchTokens += tokens;
  }
  if (batch.length) batches.push(batch);

  for (const slice of batches) {
    const transcript = renderCheckpointTranscript(slice);
    try {
      const result = await generateText({
        model,
        abortSignal,
        prompt: checkpointPrompt(summary, transcript),
        temperature: 0,
        maxOutputTokens: 1_600,
        maxRetries: 2,
      });
      if (result.text.trim()) summary = result.text.trim();
    } catch (error) {
      console.warn("[context_compacted] checkpoint model failed; using bounded extract", {
        modelId,
        error: error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240),
      });
      summary = fallbackCheckpoint(summary, transcript);
    }
  }
  return summary;
}
