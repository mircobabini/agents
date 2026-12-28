/**
 * The push-device cookie: names this browser's subscription row, so sign-out
 * can drop it server-side. SameSite=Strict, so a link to the logout route from
 * another site doesn't carry it and can't drop the subscription.
 */
import { appConfig } from "@/config/app";

export const PUSH_DEVICE_COOKIE = "agents_push_device";

function secure(): string {
  return appConfig.url.startsWith("https") ? "; Secure" : "";
}

export function buildPushDeviceCookie(deviceId: string): string {
  return `${PUSH_DEVICE_COOKIE}=${deviceId}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${400 * 86_400}${secure()}`;
}

export function clearPushDeviceCookie(): string {
  return `${PUSH_DEVICE_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure()}`;
}

/** The cookie's value from a request, when it looks like one we set. */
export function pushDeviceFrom(request: Request): string | null {
  const raw = request.headers.get("cookie") ?? "";
  const m = raw.match(new RegExp(`(?:^|;\\s*)${PUSH_DEVICE_COOKIE}=([0-9a-f-]{36})(?:;|$)`));
  return m ? m[1] : null;
}
