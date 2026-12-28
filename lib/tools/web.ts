/**
 * Web fetch tools.
 *
 * Two tools:
 *  - readUrl   — preferred path. Wraps the `read-url` CLI (the read skill at
 *                ~/skills/read/). Cached, handles YouTube transcripts with a
 *                Firecrawl fallback for the VPS's IP-blocked surfaces.
 *  - webFetch  — raw HTTP fallback for API endpoints and source-level
 *                inspection. Avoid for ordinary "read this URL" tasks.
 */
import { tool } from "ai";
import { z } from "zod";
import { spawn } from "node:child_process";
import { appConfig } from "@/config/app";

const READ_URL_TIMEOUT_MS = 90_000;

function runReadUrl(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const proc = spawn("read-url", args, {
      env: { ...process.env },
      timeout: READ_URL_TIMEOUT_MS,
    });

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
    });

    proc.on("close", (code) => {
      resolve({ ok: code === 0, stdout, stderr, code });
    });
    proc.on("error", (err) => {
      resolve({ ok: false, stdout, stderr: `spawn error: ${err.message}`, code: null });
    });
  });
}

export const webTools = {
  readUrl: tool({
    description:
      "Read a web URL or YouTube video and return its content (cached at ~/data/read-cache/). " +
      "Handles HTML articles via Readability, YouTube transcripts via youtube-transcript-api with a Firecrawl fallback when this VPS's IP is bot-blocked. " +
      "USE THIS for any read / watch / summarize / quote / fact-check task on a URL the user shares — including YouTube watch URLs (the YouTube transcript path is handled automatically). " +
      "Output is a markdown document with a YAML frontmatter block containing title, source, byline, kind (article|youtube), cache state, and (when the fallback fired) `via: firecrawl`. " +
      "The body follows the frontmatter. Prefer this over `webFetch` for any human-readable URL. " +
      "For YouTube this returns the transcript only — it never watches the video, so don't claim you watched or listened to it.",
    inputSchema: z.object({
      url: z.string().describe("The URL to read (web article or YouTube watch URL)"),
      depth: z
        .enum(["skim", "read", "deep"])
        .optional()
        .describe(
          "'deep' = full article or transcript (DEFAULT — use it for any summary/review). 'read' on a long body is promoted to deep by the read-url CLI. 'skim' = a glance.",
        ),
    }),
    execute: async ({ url, depth }) => {
      const args = [url];
      if (depth) args.push(`--depth=${depth}`);
      args.push("--no-store"); // tool calls don't need a read-history memory entry
      const { ok, stdout, stderr, code } = await runReadUrl(args);
      if (!ok) {
        const tail = stderr.trim().slice(-600) || "unknown error";
        return { error: `read-url exited ${code}: ${tail}` };
      }
      return { content: stdout };
    },
  }),

  webFetch: tool({
    description:
      "Raw HTTP fetch (HTML→text, 30s timeout). " +
      "Use ONLY for API endpoints, page-source inspection, redirect sniffing, or when `readUrl` has already failed on the target. " +
      "For reading articles or watching YouTube videos the user shares, prefer `readUrl` instead — it is cached, handles YouTube transcripts, and falls through to Firecrawl when this VPS's IP is bot-blocked.",
    inputSchema: z.object({
      url: z.string().describe("The URL to fetch"),
    }),
    execute: async ({ url }) => {
      try {
        const response = await fetch(url, {
          headers: {
            "User-Agent": `${appConfig.name}/1.0`,
            Accept:
              "text/html,application/xhtml+xml,text/plain,*/*",
          },
          signal: AbortSignal.timeout(30000),
        });

        if (!response.ok) {
          return { error: `HTTP ${response.status} ${response.statusText}` };
        }

        const contentType = response.headers.get("content-type") || "";
        let text = await response.text();

        // Basic HTML → text conversion
        if (contentType.includes("html")) {
          text = text
            .replace(/<script[\s\S]*?<\/script>/gi, "")
            .replace(/<style[\s\S]*?<\/style>/gi, "")
            .replace(/<nav[\s\S]*?<\/nav>/gi, "")
            .replace(/<header[\s\S]*?<\/header>/gi, "")
            .replace(/<footer[\s\S]*?<\/footer>/gi, "")
            .replace(/<[^>]+>/g, " ")
            .replace(/&nbsp;/g, " ")
            .replace(/&amp;/g, "&")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/\s+/g, " ")
            .trim();
        }

        if (text.length > 10000) {
          text =
            text.substring(0, 10000) +
            `\n\n... (truncated, content is ${text.length} chars)`;
        }

        return { content: text || "(no content)" };
      } catch (err) {
        return {
          error: `Error fetching URL: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  }),
};
