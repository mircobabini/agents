import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import { getScheduledJob, listJobRuns } from "@/lib/db";
import { errorResponse } from "@/lib/scheduler/api";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  try {
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("invalid job id");
    if (!getScheduledJob(id, true)) {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    const url = new URL(request.url);
    const requestedLimit = Number(url.searchParams.get("limit") || 50);
    const limit = Math.min(
      200,
      Math.max(1, Number.isInteger(requestedLimit) ? requestedLimit : 50),
    );
    const rawBefore = url.searchParams.get("before");
    const before = rawBefore ? Number(rawBefore) : undefined;
    if (before !== undefined && (!Number.isInteger(before) || before <= 0)) {
      throw new Error("before must be a positive run id");
    }
    return Response.json({ runs: listJobRuns(id, limit, before) });
  } catch (error) {
    return errorResponse(error);
  }
}
