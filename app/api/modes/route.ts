import { getModes } from "@/lib/modes";
import { getApiSession } from "@/lib/api-auth";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  return Response.json({ modes: getModes() });
}
