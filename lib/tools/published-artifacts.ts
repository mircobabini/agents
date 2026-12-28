/**
 * Agent tools for managing published artifact bundles.
 *
 * Mutations (publish, update, delete) are open to team members (admins and
 * non-invited members) on their own threads/bundles (admins can mutate any
 * bundle). Read tools (list/search/get) are usable by every profile that
 * includes this group.
 *
 * Read-then-write rule: agents should call searchPublishedArtifacts or
 * listPublishedArtifacts before guessing a /artifacts/<code> URL.
 */
import { tool } from "ai";
import { z } from "zod";
import { isInvitedUser } from "@/lib/context";
import {
  createPublishedArtifact,
  deletePublishedArtifact as dbDeletePublished,
  getPublishedArtifact,
  getPublishedArtifactBySource,
  getThread,
  listArtifactsForThread,
  listPublishedArtifacts,
  updatePublishedArtifact as dbUpdatePublished,
  type DbArtifact,
} from "@/lib/db";
import {
  atomicReplaceBundle,
  bundleSize,
  deleteBundle,
  isSafeRelativePath,
  listBundleFiles,
  MAX_BUNDLE_BYTES,
  readBundleFile,
  writeBundleFile,
} from "@/lib/published-artifacts-storage";
import { sanitizeArtifact } from "@/lib/artifact-sanitize";
import { linkToThread } from "@/lib/published-links";

type ToolUser = { userId?: number; email: string; role: string; capabilities?: string[] } | null | undefined;

type Ctx = {
  threadId?: string | null;
  user?: ToolUser;
};

function resolveToolUser(user: ToolUser): { userId: number; isAdmin: boolean } | { error: string } {
  if (!user || typeof user.userId !== "number") return { error: "Not authenticated." };
  const isAdmin = user.role === "admin";
  if (!isAdmin && isInvitedUser(user.userId)) {
    return { error: "Team membership required to publish artifacts." };
  }
  return { userId: user.userId, isAdmin };
}

function rootSnippet(shortCode: string, rootPath: string): string {
  try {
    if (!rootPath) return "";
    const buf = readBundleFile(shortCode, rootPath);
    const txt = buf.toString("utf-8").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return txt.length > 160 ? txt.slice(0, 160) + "…" : txt;
  } catch {
    return "";
  }
}

/** Link a successfully written bundle to the chat the tool runs in. */
function linked<T>(ctx: Ctx, result: T): T {
  const r = result as { ok?: boolean; shortCode?: string };
  if (ctx.threadId && r?.ok && r.shortCode) linkToThread(ctx.threadId, r.shortCode);
  return result;
}

export function createPublishedArtifactTools(ctx: Ctx = {}) {
  const tools = buildTools(ctx);
  for (const name of ["publishArtifact", "updatePublishedArtifact"] as const) {
    const t = tools[name] as { execute?: (...args: unknown[]) => Promise<unknown> };
    const run = t.execute;
    if (run) t.execute = async (...args: unknown[]) => linked(ctx, await run(...args));
  }
  return tools;
}

function buildTools(ctx: Ctx) {
  return {
    listPublishedArtifacts: tool({
      description:
        "List published artifact bundles. Each bundle lives at /artifacts/<short-code> " +
        "with a root file (usually index.html) and any number of related files. " +
        "Returns shortCode, url, title, rootPath, fileCount, totalBytes, visibility, updatedAt, and a snippet of the root file.",
      inputSchema: z.object({
        visibility: z.enum(["public", "private", "all"]).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      execute: async ({ visibility, limit }) => {
        const rows = listPublishedArtifacts({
          visibility: visibility ?? "all",
          limit: limit ?? 20,
        });
        return {
          action: "published_artifacts_list",
          count: rows.length,
          items: rows.map((r) => ({
            shortCode: r.short_code,
            url: `/artifacts/${r.short_code}`,
            title: r.title,
            rootPath: r.root_path,
            fileCount: r.file_count,
            totalBytes: r.total_bytes,
            visibility: r.visibility,
            updatedAt: r.updated_at,
            snippet: rootSnippet(r.short_code, r.root_path),
          })),
        };
      },
    }),

    searchPublishedArtifacts: tool({
      description:
        "Search published artifact bundles by title and text-file content. " +
        "Returns the top matches with shortCode, url, score, and a snippet. " +
        "Always call this before guessing a /artifacts/<code> URL.",
      inputSchema: z.object({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      execute: async ({ query, limit }) => {
        const candidates = listPublishedArtifacts({ limit: 200 });
        const needle = query.toLowerCase();
        const cap = limit ?? 10;

        const scored = candidates
          .map((r) => {
            const title = (r.title || "").toLowerCase();
            const titleHits = title.includes(needle) ? 1 : 0;
            let contentHits = 0;
            let snippet = "";

            if (titleHits) {
              snippet = r.title;
            } else {
              try {
                for (const f of listBundleFiles(r.short_code)) {
                  if (f.size > 256 * 1024) continue;
                  if (!/\.(html?|md|txt|js|mjs|css|json|svg|csv|xml)$/i.test(f.path)) continue;
                  const text = readBundleFile(r.short_code, f.path).toString("utf-8").toLowerCase();
                  const hits = text.split(needle).length - 1;
                  if (hits === 0) continue;
                  contentHits += hits;
                  if (!snippet) {
                    const idx = text.indexOf(needle);
                    const start = Math.max(0, idx - 40);
                    const end = Math.min(text.length, idx + 80);
                    snippet = text.slice(start, end);
                  }
                  if (contentHits >= 10) break;
                }
              } catch { /* skip */ }
            }

            const score = titleHits * 5 + Math.min(contentHits, 10);
            return { r, score, snippet };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, cap);

        return {
          action: "published_artifacts_search",
          count: scored.length,
          items: scored.map(({ r, score, snippet }) => ({
            shortCode: r.short_code,
            url: `/artifacts/${r.short_code}`,
            title: r.title,
            rootPath: r.root_path,
            visibility: r.visibility,
            updatedAt: r.updated_at,
            score,
            snippet,
          })),
        };
      },
    }),

    getPublishedArtifact: tool({
      description:
        "Fetch metadata + file inventory for a published bundle. " +
        "Optionally include the root file's text content.",
      inputSchema: z.object({
        shortCode: z.string().min(1),
        includeRootContent: z
          .boolean()
          .optional()
          .describe("Read and return the root file's content as a string."),
      }),
      execute: async ({ shortCode, includeRootContent }) => {
        const row = getPublishedArtifact(shortCode);
        if (!row) {
          return { action: "published_artifacts_get", ok: false, error: `No bundle "${shortCode}".` };
        }
        const files = listBundleFiles(shortCode);
        let rootContent: string | undefined;
        if (includeRootContent && row.root_path) {
          try {
            rootContent = readBundleFile(shortCode, row.root_path).toString("utf-8");
          } catch {
            rootContent = undefined;
          }
        }
        return {
          action: "published_artifacts_get",
          ok: true,
          shortCode: row.short_code,
          url: `/artifacts/${row.short_code}`,
          title: row.title,
          rootPath: row.root_path,
          fileCount: row.file_count,
          totalBytes: row.total_bytes,
          visibility: row.visibility,
          sourceArtifactId: row.source_artifact_id,
          sourceThreadId: row.source_thread_id,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          files,
          rootContent,
        };
      },
    }),

    publishArtifact: tool({
      description:
        "Publish the current chat's artifacts as a shareable bundle. " +
        "Defaults to publishing every artifact in the thread, with the primary one as the root. " +
        "Pass `paths` to publish a subset, or `rootPath` to override which file is the root. " +
        "Defaults to `private` visibility — set `visibility: \"public\"` only when the user explicitly says so.",
      inputSchema: z.object({
        paths: z
          .array(z.string())
          .optional()
          .describe("Specific artifact paths within the current thread to include. Omit to bundle all of them."),
        rootPath: z
          .string()
          .optional()
          .describe("Which file in the bundle is the root (defaults to the primary artifact or 'index.html')."),
        title: z.string().optional(),
        visibility: z.enum(["public", "private"]).optional(),
      }),
      execute: async ({ paths, rootPath, title, visibility }) => {
        const actor = resolveToolUser(ctx.user);
        if ("error" in actor) {
          return { action: "published_artifacts_publish", ok: false, error: actor.error };
        }
        if (!ctx.threadId) {
          return {
            action: "published_artifacts_publish",
            ok: false,
            error: "No thread context — call this tool from a chat thread.",
          };
        }
        if (!actor.isAdmin && getThread(ctx.threadId)?.user_id !== actor.userId) {
          return {
            action: "published_artifacts_publish",
            ok: false,
            error: "You can only publish from your own threads.",
          };
        }

        const allArtifacts = listArtifactsForThread(ctx.threadId);
        if (allArtifacts.length === 0) {
          return {
            action: "published_artifacts_publish",
            ok: false,
            error: "This thread has no artifacts to publish.",
          };
        }

        let selected: DbArtifact[] = allArtifacts;
        if (paths && paths.length > 0) {
          selected = allArtifacts.filter((a) => paths.includes(a.path));
          if (selected.length === 0) {
            return {
              action: "published_artifacts_publish",
              ok: false,
              error: "None of the requested paths exist in this thread.",
            };
          }
        }

        let totalBytes = 0;
        const files: { path: string; content: Buffer }[] = [];
        for (const a of selected) {
          if (!isSafeRelativePath(a.path)) continue;
          const content = sanitizeArtifact(a.content ?? "", a.path, a.content_type);
          const buf = Buffer.from(content, "utf-8");
          totalBytes += buf.length;
          files.push({ path: a.path, content: buf });
        }
        if (files.length === 0) {
          return { action: "published_artifacts_publish", ok: false, error: "All artifact paths were unsafe." };
        }
        if (totalBytes > MAX_BUNDLE_BYTES) {
          return {
            action: "published_artifacts_publish",
            ok: false,
            error: `Bundle exceeds ${MAX_BUNDLE_BYTES} bytes.`,
          };
        }

        // Single-file dedupe — if the (single) source artifact is already
        // published, return the existing record.
        if (selected.length === 1) {
          const existing = getPublishedArtifactBySource(selected[0].id);
          if (existing) {
            if (!actor.isAdmin && existing.created_by !== actor.userId) {
              return {
                action: "published_artifacts_publish",
                ok: false,
                error: "This artifact was already published by another user.",
              };
            }
            return {
              action: "published_artifacts_publish",
              ok: true,
              alreadyPublished: true,
              shortCode: existing.short_code,
              url: `/artifacts/${existing.short_code}`,
              visibility: existing.visibility,
            };
          }
        }

        const primary = selected.find((a) => a.is_primary === 1);
        const resolvedRoot =
          rootPath && files.some((f) => f.path === rootPath)
            ? rootPath
            : primary && files.some((f) => f.path === primary.path)
              ? primary.path
              : files[0].path;

        const row = createPublishedArtifact({
          title: title ?? primary?.title ?? selected[0].title ?? resolvedRoot,
          rootPath: resolvedRoot,
          visibility: visibility ?? "private",
          sourceArtifactId: selected.length === 1 ? selected[0].id : null,
          sourceThreadId: ctx.threadId,
          createdBy: actor.userId,
        });
        try {
          const result = atomicReplaceBundle(row.short_code, files);
          const updated = dbUpdatePublished(row.short_code, {
            fileCount: result.fileCount,
            totalBytes: result.totalBytes,
          });
          return {
            action: "published_artifacts_publish",
            ok: true,
            shortCode: updated!.short_code,
            url: `/artifacts/${updated!.short_code}`,
            visibility: updated!.visibility,
            fileCount: updated!.file_count,
            totalBytes: updated!.total_bytes,
          };
        } catch (err) {
          dbDeletePublished(row.short_code);
          deleteBundle(row.short_code);
          return {
            action: "published_artifacts_publish",
            ok: false,
            error: `Failed to write bundle: ${(err as Error).message}`,
          };
        }
      },
    }),

    updatePublishedArtifact: tool({
      description:
        "Update a published bundle you published (admins can update any bundle). Possible operations: " +
        "(a) change title / rootPath / visibility (metadata-only), " +
        "(b) swap one or more files via `paths: { 'path.html': 'new content' }`, " +
        "(c) `republish: true` to re-snapshot every file from the source thread. " +
        "Set `visibility: \"public\"` only when the user explicitly says so. " +
        "Search for the short code first with searchPublishedArtifacts if you don't have it.",
      inputSchema: z.object({
        shortCode: z.string().min(1),
        title: z.string().optional(),
        rootPath: z.string().optional(),
        visibility: z.enum(["public", "private"]).optional(),
        paths: z
          .record(z.string(), z.string())
          .optional()
          .describe("Map of bundle paths to new text content for per-file swaps."),
        republish: z.boolean().optional(),
      }),
      execute: async ({ shortCode, title, rootPath, visibility, paths, republish }) => {
        const actor = resolveToolUser(ctx.user);
        if ("error" in actor) {
          return { action: "published_artifacts_update", ok: false, error: actor.error };
        }
        const existing = getPublishedArtifact(shortCode);
        if (!existing) {
          return {
            action: "published_artifacts_update",
            ok: false,
            error: `No bundle "${shortCode}".`,
          };
        }
        if (!actor.isAdmin && existing.created_by !== actor.userId) {
          return {
            action: "published_artifacts_update",
            ok: false,
            error: "You can only update artifacts you published.",
          };
        }

        if (republish) {
          if (!existing.source_thread_id) {
            return {
              action: "published_artifacts_update",
              ok: false,
              error: "No source thread for this bundle — pass file content directly via `paths` instead.",
            };
          }
          if (!actor.isAdmin && getThread(existing.source_thread_id)?.user_id !== actor.userId) {
            return {
              action: "published_artifacts_update",
              ok: false,
              error: "You can only republish from your own threads.",
            };
          }
          const all = listArtifactsForThread(existing.source_thread_id);
          if (all.length === 0) {
            return {
              action: "published_artifacts_update",
              ok: false,
              error: "Source thread has no artifacts.",
            };
          }
          const files = all
            .filter((a) => isSafeRelativePath(a.path))
            .map((a) => ({
              path: a.path,
              content: Buffer.from(
                sanitizeArtifact(a.content ?? "", a.path, a.content_type),
                "utf-8",
              ),
            }));
          const result = atomicReplaceBundle(shortCode, files);
          const resolvedRoot =
            rootPath && files.some((f) => f.path === rootPath)
              ? rootPath
              : files.some((f) => f.path === existing.root_path)
                ? existing.root_path
                : (all.find((a) => a.is_primary === 1)?.path ?? files[0].path);
          const updated = dbUpdatePublished(shortCode, {
            rootPath: resolvedRoot,
            fileCount: result.fileCount,
            totalBytes: result.totalBytes,
            title,
            visibility,
          });
          return {
            action: "published_artifacts_update",
            ok: true,
            shortCode: updated!.short_code,
            url: `/artifacts/${updated!.short_code}`,
            visibility: updated!.visibility,
            fileCount: updated!.file_count,
            totalBytes: updated!.total_bytes,
            updatedAt: updated!.updated_at,
          };
        }

        // Per-file swap
        if (paths && Object.keys(paths).length > 0) {
          for (const p of Object.keys(paths)) {
            if (!isSafeRelativePath(p)) {
              return {
                action: "published_artifacts_update",
                ok: false,
                error: `Invalid path: ${p}`,
              };
            }
          }
          for (const [p, c] of Object.entries(paths)) {
            writeBundleFile(shortCode, p, c);
          }
          const totalBytes = bundleSize(shortCode);
          const files = listBundleFiles(shortCode);
          const updated = dbUpdatePublished(shortCode, {
            title,
            rootPath: rootPath && files.some((f) => f.path === rootPath) ? rootPath : undefined,
            fileCount: files.length,
            totalBytes,
            visibility,
          });
          return {
            action: "published_artifacts_update",
            ok: true,
            shortCode: updated!.short_code,
            url: `/artifacts/${updated!.short_code}`,
            visibility: updated!.visibility,
            fileCount: updated!.file_count,
            totalBytes: updated!.total_bytes,
            updatedAt: updated!.updated_at,
          };
        }

        // Metadata-only
        const patch: { title?: string; rootPath?: string; visibility?: typeof existing.visibility } = {};
        if (title !== undefined) patch.title = title;
        if (visibility !== undefined) patch.visibility = visibility;
        if (rootPath !== undefined) {
          if (!listBundleFiles(shortCode).some((f) => f.path === rootPath)) {
            return {
              action: "published_artifacts_update",
              ok: false,
              error: `Root file "${rootPath}" not in bundle.`,
            };
          }
          patch.rootPath = rootPath;
        }
        if (Object.keys(patch).length === 0) {
          return {
            action: "published_artifacts_update",
            ok: false,
            error: "Nothing to update — pass title, rootPath, visibility, paths, or republish.",
          };
        }
        const updated = dbUpdatePublished(shortCode, patch);
        return {
          action: "published_artifacts_update",
          ok: true,
          shortCode: updated!.short_code,
          url: `/artifacts/${updated!.short_code}`,
          visibility: updated!.visibility,
          updatedAt: updated!.updated_at,
        };
      },
    }),

    deletePublishedArtifact: tool({
      description:
        "Delete a published bundle you published (admins can delete any bundle). Drops the DB row and removes " +
        "the bundle directory. The original source artifacts in their thread are untouched.",
      inputSchema: z.object({
        shortCode: z.string().min(1),
      }),
      execute: async ({ shortCode }) => {
        const actor = resolveToolUser(ctx.user);
        if ("error" in actor) {
          return { action: "published_artifacts_delete", ok: false, error: actor.error };
        }
        const existing = getPublishedArtifact(shortCode);
        if (!existing) {
          return {
            action: "published_artifacts_delete",
            ok: false,
            error: `No bundle "${shortCode}".`,
          };
        }
        if (!actor.isAdmin && existing.created_by !== actor.userId) {
          return {
            action: "published_artifacts_delete",
            ok: false,
            error: "You can only delete artifacts you published.",
          };
        }
        dbDeletePublished(shortCode);
        const removed = deleteBundle(shortCode);
        return {
          action: "published_artifacts_delete",
          ok: true,
          shortCode,
          bundleRemoved: removed,
        };
      },
    }),
  };
}
