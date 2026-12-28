/**
 * Crier blog and tap feed reader tools.
 */
import { tool } from "ai";
import { z } from "zod";
import { runShellCommand, CRIER_DIR } from "./helpers";

function runCrier(command: string, timeout = 30000) {
  return runShellCommand(command, { cwd: CRIER_DIR, timeout });
}

export const crierTools = {
  crierStats: tool({
    description:
      "Get quick stats about the crier blog and tap feed reader. Returns unread count, consumption rate, feed count, and post count.",
    inputSchema: z.object({}),
    execute: async () => {
      const output = await runCrier("bash scripts/stats.sh");
      return { stats: output };
    },
  }),

  crierListUnread: tool({
    description:
      "List unread entries from the tap feed reader. Returns entry index numbers, feed names, and titles. Use the index number with crierReadEntry to read content.",
    inputSchema: z.object({
      limit: z
        .number()
        .optional()
        .default(20)
        .describe("Max entries to show"),
    }),
    execute: async ({ limit }) => {
      const result = await runCrier("npx crier tap list");
      const lines = result.split("\n");
      const header = lines[0];
      const entries = lines.slice(1, (limit || 20) + 1);
      return { content: [header, ...entries].join("\n") };
    },
  }),

  crierReadEntry: tool({
    description:
      "Read a specific tap entry by its index number (from crierListUnread). Returns the entry content.",
    inputSchema: z.object({
      index: z.number().describe("Entry index number from the unread list"),
    }),
    execute: async ({ index }) => {
      const output = await runCrier(
        `npx crier tap read ${parseInt(String(index), 10)}`
      );
      return { content: output };
    },
  }),
};
