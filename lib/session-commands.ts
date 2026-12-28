/**
 * Session slash-command machinery: /clear, /checkpoint, /end.
 *
 * /clear inserts a fence message; the chat route drops history before the
 * last fence when building the model context (DB transcript is untouched).
 *
 * /checkpoint and /end summarize the session with a cheap model and store
 * the summary to AutoMem, scoped to the active agent (`agent:<slug>` tag,
 * matching lib/tools/memory.ts). /end additionally tags `completed`.
 */
import { generateText } from "ai";
import { getLanguageModel } from "@/lib/providers";
import { getAutoTierModel } from "@/lib/models";
import { getMessagesForThread } from "@/lib/db";
import { storedMessageText } from "@/lib/message-text";
import { autoMemFetch } from "@/lib/tools/helpers";

export { CLEAR_MARKER } from "@/lib/clear-marker";
import { CLEAR_MARKER } from "@/lib/clear-marker";

const MAX_TRANSCRIPT_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 600;

function renderTranscript(threadId: string): string {
  const rows = getMessagesForThread(threadId).slice(-MAX_TRANSCRIPT_MESSAGES);
  const lines: string[] = [];
  for (const row of rows) {
    let text = storedMessageText(row.parts);
    if (!text || text === CLEAR_MARKER) continue;
    if (text.length > MAX_MESSAGE_CHARS) text = text.slice(0, MAX_MESSAGE_CHARS) + " …";
    lines.push(`${row.role.toUpperCase()}: ${text}`);
  }
  return lines.join("\n\n");
}

export type CheckpointKind = "checkpoint" | "end";

export async function runSessionCheckpoint(opts: {
  threadId: string;
  kind: CheckpointKind;
  note?: string | null;
  agentSlug?: string | null;
  workspaceName?: string | null;
}): Promise<{ summary: string; memoryId: string | null }> {
  const transcript = renderTranscript(opts.threadId);
  if (!transcript) throw new Error("Nothing to checkpoint — the conversation is empty.");

  const isEnd = opts.kind === "end";
  const prefix = isEnd ? "SESSION:" : "CHECKPOINT:";
  const model = await getLanguageModel(getAutoTierModel("base"));

  const { text } = await generateText({
    model,
    system:
      `You summarize a chat session into one memory for a persistent memory store. ` +
      `Write 2-4 sentences, starting with "${prefix}". Name the concrete topics, decisions, ` +
      `and outputs (file names, projects, people) so keyword search finds this later. ` +
      `No fluff, no markdown headers.` +
      (isEnd ? ` This is an end-of-session summary — state what was completed and what (if anything) is left.` : ``),
    prompt:
      (opts.workspaceName ? `Workspace: ${opts.workspaceName}\n` : "") +
      (opts.note ? `User note (include its substance): ${opts.note}\n\n` : "") +
      `Transcript:\n\n${transcript}`,
  });

  const summary = text.trim();
  const slug = opts.agentSlug?.toLowerCase() || null;
  const tags = [
    slug ? `agent:${slug}` : "agents",
    "session",
    ...(isEnd ? ["completed"] : []),
  ];

  const data = (await autoMemFetch("/memory", {
    method: "POST",
    body: JSON.stringify({
      content: summary.slice(0, 1900),
      type: isEnd ? "Pattern" : "Insight",
      tags,
      importance: isEnd ? 0.8 : 0.7,
      confidence: 0.9,
    }),
  })) as { memory_id?: string } | null;

  return { summary, memoryId: data?.memory_id || null };
}
