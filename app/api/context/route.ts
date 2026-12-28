import { getContextSummary } from "@/lib/context";
import { getApiSession } from "@/lib/api-auth";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const summary = getContextSummary(session.userId);
  return Response.json(summary);
}
