/** Prompt text for the jobs section (pure; see prompt.ts for the filter). */
import { z } from "zod";
import type { NormalizedJobType } from "./types";

type JsonSchema = { properties?: Record<string, { type?: string | string[]; description?: string; enum?: unknown[] }>; required?: string[] };

export function describeInput(type: NormalizedJobType): string {
  let schema: JsonSchema;
  try {
    schema = z.toJSONSchema(type.input) as JsonSchema;
  } catch {
    return "";
  }
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {})
    .map(([name, prop]) => {
      const kind = prop.enum ? prop.enum.map((v) => JSON.stringify(v)).join("|") : Array.isArray(prop.type) ? prop.type.join("|") : prop.type || "value";
      return `${name} (${kind}${required.has(name) ? ", required" : ""})${prop.description ? `: ${prop.description}` : ""}`;
    })
    .join("; ");
}

export function jobsPromptSection(types: NormalizedJobType[]): string {
  const lines = types.map((t) => {
    const fields = describeInput(t);
    return `- \`${t.id}\` — ${t.description || t.label}${fields ? `\n  Input: ${fields}` : ""}`;
  });
  return [
    "## Background jobs",
    "You can hand long-running work to a background worker with `queueJob`. It runs after this turn ends, in this chat's project workspace, and its result is posted back into this chat as a message (a live job card shows progress meanwhile).",
    "Job types you can queue for this user:",
    ...lines,
    "How to use them:",
    "1. Collect what the input needs from the conversation. Ask only for what's missing.",
    "2. Confirm the brief in ONE short message (what will be made, key choices) and wait for the user's go-ahead, unless they already clearly asked you to start.",
    "3. Call `queueJob` with the complete input and a short title. The worker can't ask follow-up questions, so the brief must stand on its own.",
    "4. Tell the user it's queued and that you'll post back here when it's done. Don't poll `getJob` in a loop; use it only when the user asks for status.",
  ].join("\n");
}

