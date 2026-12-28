/** VAPID keys for Web Push come from the environment; without all three, push is off. */
import { isFeatureEnabled } from "@/lib/features";

export const PUSH_FEATURE = "notifications.push";

export type VapidConfig = { publicKey: string; privateKey: string; subject: string };

export function vapidConfig(): VapidConfig | null {
  const publicKey = process.env.STRANGER_AGENTS_VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.STRANGER_AGENTS_VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.STRANGER_AGENTS_VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) return null;
  return { publicKey, privateKey, subject };
}

export function pushFeatureOn(): boolean {
  return isFeatureEnabled(PUSH_FEATURE);
}

/** The flag is on and the keys are set. */
export function pushReady(): boolean {
  return pushFeatureOn() && !!vapidConfig();
}
