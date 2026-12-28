import { compressedJson } from "@/lib/json-response";
import { requireReadableSessionThread, sessionErrorResponse } from "@/lib/sessions/guard";
import { sessionTranscript } from "@/lib/sessions/service";

/** Transcript items read from the harness's own session log (?limit, ?before, ?after cursors). */
export async function GET(request: Request, ctx: { params: Promise<{ threadId: string }> }) {
  const access = await requireReadableSessionThread(request, ctx.params);
  if (access instanceof Response) return access;
  const { threadId } = access;
  const url = new URL(request.url);
  const limit = Number(url.searchParams.get("limit")) || undefined;
  try {
    return compressedJson(request, await sessionTranscript(threadId, {
      limit,
      before: url.searchParams.get("before") ?? undefined,
      after: url.searchParams.get("after") ?? undefined,
    }));
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
