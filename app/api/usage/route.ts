import { getApiSession } from "@/lib/api-auth";
import { sameOriginMutation } from "@/lib/csrf";
import { isFeatureEnabled } from "@/lib/features";
import { getMemberUsageSnapshot } from "@/lib/member-usage";

function parseDays(raw: unknown): 7 | 14 | 30 | undefined {
  const n = Number(raw || 0);
  return n === 7 || n === 14 || n === 30 ? n : undefined;
}

function parsePeriod(raw: unknown): 1 | 7 | 30 {
  const n = Number(raw || 0);
  return n === 1 || n === 30 ? n : 7;
}

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (!isFeatureEnabled("dashboard.usage_spend")) {
    return Response.json({ error: "Usage view is disabled" }, { status: 404 });
  }

  const url = new URL(request.url);
  const days = parseDays(url.searchParams.get("days"));
  const periodDays = parsePeriod(url.searchParams.get("period"));

  const snapshot = await getMemberUsageSnapshot({
    userId: session.userId,
    role: session.role,
    days,
    periodDays,
    forceUserClaude: false,
  });

  return Response.json({ snapshot });
}

export async function POST(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (!isFeatureEnabled("dashboard.usage_spend")) {
    return Response.json({ error: "Usage view is disabled" }, { status: 404 });
  }
  if (!sameOriginMutation(request.method, session.authMethod === "cookie", request.headers)) {
    return Response.json({ error: "Forbidden cross-origin mutation" }, { status: 403 });
  }

  const body = (await request.json().catch(() => ({}))) as { days?: unknown; period?: unknown };
  const days = parseDays(body?.days);
  const periodDays = parsePeriod(body?.period);

  const snapshot = await getMemberUsageSnapshot({
    userId: session.userId,
    role: session.role,
    days,
    periodDays,
    forceUserClaude: true,
  });

  return Response.json({ snapshot });
}
