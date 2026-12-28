import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import { getScheduledJob } from "@/lib/db";
import { errorResponse } from "@/lib/scheduler/api";
import { describeJob } from "@/lib/scheduler/describe";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  try {
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error("invalid job id");
    }
    const job = getScheduledJob(id);
    if (!job) {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    let body: { force?: boolean } = {};
    try {
      body = (await request.json()) as { force?: boolean };
    } catch {}
    return Response.json(await describeJob(job, body.force === true));
  } catch (error) {
    return errorResponse(error);
  }
}
