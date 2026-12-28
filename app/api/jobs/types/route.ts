/** GET /api/jobs/types — job types the caller may enqueue, with input JSON schemas. */
import { z } from "zod";
import { jobTypesForUser } from "@/lib/jobs/service";
import { requireJobsUser } from "@/lib/jobs/http";

export async function GET(request: Request) {
  const user = await requireJobsUser(request);
  if (user instanceof Response) return user;
  return Response.json({
    types: jobTypesForUser(user).map((t) => ({
      id: t.id,
      label: t.label,
      description: t.description ?? null,
      executor: t.executor,
      requires: t.requires,
      model: t.executor === "claude" ? t.model : null,
      effort: t.effort ?? null,
      timeoutMs: t.timeoutMs,
      jail: t.jail,
      workspace: t.workspace.mode,
      input: z.toJSONSchema(t.input),
    })),
  });
}
