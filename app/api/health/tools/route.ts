import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import "@/lib/plugins/registry";
import { evaluateToolRequirements } from "@/lib/tools/requirements";

/** Admin-only: which tools are hidden for missing config. Names what's missing, never values. */
export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  const requirements = evaluateToolRequirements({ fresh: true });
  return Response.json({
    ok: requirements.every((req) => req.ok),
    checkedAt: new Date().toISOString(),
    hiddenTools: requirements.filter((req) => !req.ok).flatMap((req) => req.tools),
    requirements,
  });
}
