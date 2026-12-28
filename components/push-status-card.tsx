"use client";

import { useEffect, useState } from "react";

type Status = { configured: boolean; supported: boolean; subscribed: boolean } | null;

/** Settings → General: whether push is set up on this server and whether this device gets it. */
export function PushStatusCard() {
  const [status, setStatus] = useState<Status>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const supported = "serviceWorker" in navigator && "PushManager" in window;
      const reg = supported ? await navigator.serviceWorker.getRegistration("/").catch(() => undefined) : undefined;
      const sub = reg ? await reg.pushManager.getSubscription().catch(() => null) : null;
      const q = sub ? `?endpoint=${encodeURIComponent(sub.endpoint)}` : "";
      const data = await fetch(`/api/push${q}`).then((r) => (r.ok ? r.json() : null)).catch(() => null) as { configured: boolean; subscribed?: boolean } | null;
      if (!cancelled) setStatus({ configured: !!data?.configured, supported, subscribed: !!data?.subscribed });
    })();
    return () => { cancelled = true; };
  }, []);

  let text = "Checking…";
  if (status && !status.configured) text = "Not set up on this server: an admin needs to add the VAPID keys (docs/notifications.md). Notifications still show while the app is open.";
  else if (status && !status.supported) text = "This browser can't get notifications with the app closed. On iPhone and iPad, add the app to your Home Screen first.";
  else if (status) text = status.subscribed
    ? "On for this device. A new decision card or a chat that needs you notifies here even with the app closed."
    : "Off for this device. Turn on Notifications in the account menu on each device that should get them.";

  return (
    <div className="rounded-xl border p-4" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
      <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>Notifications when the app is closed</div>
      <div className="mt-1 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>{text}</div>
    </div>
  );
}
