/**
 * PUT    — stream the raw request body into one bundle file (temp file, then
 *          atomic rename). For files too big for the multipart PATCH/POST.
 * DELETE — remove one file from the bundle.
 *
 * proxy.ts skips this path so Next never clones (and truncates) the body;
 * CSRF and auth are checked here instead.
 */
import { getPublishedArtifact, updatePublishedArtifact, type DbPublishedArtifact } from "@/lib/db";
import { getApiSession, type ApiSession } from "@/lib/api-auth";
import { sameOriginMutation } from "@/lib/csrf";
import { SESSION_COOKIE } from "@/lib/session-cookie";
import { handleBundleFileRequest, type BundleFileRouteDeps } from "@/lib/publish-dir";
import { bundleDir, maxMediaBundleBytes, maxMediaFileBytes } from "@/lib/published-artifacts-storage";
import { linkAfterWrite } from "@/lib/published-links";
import {
  PUBLISH_ARTIFACTS_SCOPE,
  requireArtifactPublishSession,
  requireArtifactWriteAccess,
} from "@/lib/published-artifacts-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ code: string; path: string[] }> };

function deps(): BundleFileRouteDeps {
  return {
    sameOrigin: (request) => sameOriginMutation(request.method, hasSessionCookie(request), request.headers),
    getSession: (request) => getApiSession(request, { scope: PUBLISH_ARTIFACTS_SCOPE }),
    getRow: (code) => getPublishedArtifact(code),
    requirePublish: (session) => requireArtifactPublishSession(session as ApiSession),
    requireRowWrite: (session, row) => requireArtifactWriteAccess(session as ApiSession, row as DbPublishedArtifact),
    bundleDir,
    saveTotals: (code, totals) => {
      const row = updatePublishedArtifact(code, { fileCount: totals.fileCount, totalBytes: totals.totalBytes });
      if (!row) return null;
      return {
        shortCode: row.short_code,
        url: `/artifacts/${row.short_code}`,
        title: row.title,
        rootPath: row.root_path,
        fileCount: row.file_count,
        totalBytes: row.total_bytes,
        visibility: row.visibility,
        updatedAt: row.updated_at,
      };
    },
    maxFileBytes: maxMediaFileBytes(),
    maxBundleBytes: maxMediaBundleBytes(),
  };
}

function hasSessionCookie(request: Request): boolean {
  return (request.headers.get("cookie") || "")
    .split(";")
    .some((c) => {
      const [name, ...value] = c.trim().split("=");
      return name === SESSION_COOKIE && value.join("=").length > 0;
    });
}

export async function PUT(request: Request, { params }: Params) {
  const { code, path } = await params;
  return linkAfterWrite(request, await handleBundleFileRequest(request, code, path, deps()), code);
}

export async function DELETE(request: Request, { params }: Params) {
  const { code, path } = await params;
  return handleBundleFileRequest(request, code, path, deps());
}
