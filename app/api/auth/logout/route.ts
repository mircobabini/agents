import { buildLogoutCookie, getAppUrl } from "@/lib/auth";
import { clearPushDeviceCookie, pushDeviceFrom } from "@/lib/push/cookie";
import { deleteDeviceSubscription } from "@/lib/push/store";
import { ensurePushWatcher } from "@/lib/push/watcher";

export async function GET(request: Request) {
  return logout(request);
}

export async function POST(request: Request) {
  return logout(request);
}

function logout(request: Request) {
  const headers = new Headers({ Location: `${getAppUrl()}/login` });
  headers.append("Set-Cookie", buildLogoutCookie());
  // This browser stops getting the signed-out person's pushes, even if its page never ran the client-side unsubscribe.
  const device = pushDeviceFrom(request);
  if (device) {
    try {
      if (deleteDeviceSubscription(device)) ensurePushWatcher();
    } catch (err) {
      console.warn("[push] sign-out cleanup failed:", err instanceof Error ? err.message : err);
    }
    headers.append("Set-Cookie", clearPushDeviceCookie());
  }
  return new Response(null, { status: 302, headers });
}
