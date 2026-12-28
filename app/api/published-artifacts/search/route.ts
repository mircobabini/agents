import { listPublishedArtifacts } from "@/lib/db";
import { getApiSession } from "@/lib/api-auth";
import { listBundleFiles, readBundleFile, mimeForPath } from "@/lib/published-artifacts-storage";

/**
 * GET /api/published-artifacts/search?q=...&limit=...
 *
 * Title-weighted full-text search. Scans bundle text files (HTML, JS, CSS,
 * MD, TXT, JSON, SVG) on disk for content matches. Skips binary files.
 *
 * Lightweight enough for the staging-scale bundle counts we have today; if
 * the index grows we'd add an FTS5 mirror.
 */
export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return Response.json([]);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 10), 1), 50);

  const candidates = listPublishedArtifacts({ limit: 200 });
  const needle = q.toLowerCase();

  const scored = candidates
    .map((row) => {
      const title = (row.title || "").toLowerCase();
      const titleHits = title.includes(needle) ? 1 : 0;
      let contentHits = 0;
      let snippet = "";

      if (titleHits) {
        snippet = row.title;
      } else {
        // Scan text files in the bundle for matches.
        try {
          for (const f of listBundleFiles(row.short_code)) {
            const mime = mimeForPath(f.path);
            if (!isSearchableText(mime, f.size)) continue;
            const text = readBundleFile(row.short_code, f.path).toString("utf-8").toLowerCase();
            const hits = text.split(needle).length - 1;
            if (hits === 0) continue;
            contentHits += hits;
            if (!snippet) {
              const idx = text.indexOf(needle);
              const start = Math.max(0, idx - 40);
              const end = Math.min(text.length, idx + 80);
              snippet =
                (start > 0 ? "…" : "") +
                text.slice(start, end) +
                (end < text.length ? "…" : "");
            }
            if (contentHits >= 10) break;
          }
        } catch {
          // Bundle directory missing or unreadable — skip.
        }
      }

      const score = titleHits * 5 + Math.min(contentHits, 10);
      return {
        shortCode: row.short_code,
        url: `/artifacts/${row.short_code}`,
        title: row.title,
        visibility: row.visibility,
        rootPath: row.root_path,
        fileCount: row.file_count,
        score,
        snippet,
      };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return Response.json(scored);
}

function isSearchableText(mime: string, size: number): boolean {
  if (size > 256 * 1024) return false; // skip files >256KB
  return (
    mime.startsWith("text/") ||
    mime === "application/javascript; charset=utf-8" ||
    mime === "application/json; charset=utf-8" ||
    mime === "image/svg+xml"
  );
}
