/**
 * Meta tools — currentDate, etc.
 */
import { tool } from "ai";
import { z } from "zod";

export const metaTools = {
  currentDate: tool({
    description: "Get the current date and time.",
    inputSchema: z.object({}),
    execute: async () => {
      return { date: new Date().toISOString(), timezone: "America/New_York" };
    },
  }),
};
