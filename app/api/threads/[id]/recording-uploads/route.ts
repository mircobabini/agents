import { NextRequest } from "next/server";
import { createId } from "@/lib/db";
import { requireThreadAccess } from "@/lib/thread-auth";
import { threadDirIn } from "@/lib/thread-id";
import { UPLOADS_DIR } from "@/lib/attachments";
import { mkdir } from "fs/promises";
import { sameOriginMutation } from "@/lib/csrf";
import { SESSION_COOKIE } from "@/lib/session-cookie";
import { isFeatureEnabled } from "@/lib/features";
import { RecordingUploadError, parseStartRequest, startRecordingUpload } from "@/lib/recording-uploads";

/** Start a chunked screen-recording upload: { name, type, size, quality } → { uploadId }. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // proxy.ts skips these routes (so chunk bodies aren't buffered there): CSRF is checked here.
  if (!sameOriginMutation(request.method, Boolean(request.cookies.get(SESSION_COOKIE)?.value), request.headers)) {
    return Response.json({ error: "Cross-site request refused" }, { status: 403 });
  }
  if (!isFeatureEnabled("chat.screen_record")) return Response.json({ error: "Not found" }, { status: 404 });
  const { id: threadId } = await params;
  const auth = await requireThreadAccess(threadId, true, request);
  if (!auth.ok) return auth.response;
  const threadDir = threadDirIn(UPLOADS_DIR, threadId);
  if (!threadDir) return Response.json({ error: "Invalid thread id" }, { status: 400 });

  // A small JSON body only (the proxy's own body limit doesn't apply here).
  const declared = Number(request.headers.get("content-length") || 0);
  if (!declared || declared > 4096) return Response.json({ error: "Expected a small JSON body" }, { status: 413 });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Expected JSON" }, { status: 400 });
  }
  try {
    const meta = parseStartRequest(body, { userId: auth.userId, threadId });
    await mkdir(threadDir, { recursive: true });
    const uploadId = createId();
    await startRecordingUpload(threadDir, uploadId, meta);
    return Response.json({ uploadId }, { status: 201 });
  } catch (err) {
    if (err instanceof RecordingUploadError) return Response.json({ error: err.message, ...err.extra }, { status: err.status });
    throw err;
  }
}
