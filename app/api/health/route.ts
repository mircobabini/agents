import { getApiSession } from "@/lib/api-auth";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  return Response.json({
    ok: true,
    app: "agents",
    build: {
      timestamp: process.env.NEXT_PUBLIC_BUILD_TIMESTAMP || null,
      sha: process.env.NEXT_PUBLIC_BUILD_SHA || null,
      shaFull: process.env.NEXT_PUBLIC_BUILD_SHA_FULL || null,
      branch: process.env.NEXT_PUBLIC_BUILD_BRANCH || null,
    },
    env: process.env.NODE_ENV || null,
    now: new Date().toISOString(),
  });
}
