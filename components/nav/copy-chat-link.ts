/** Copy a chat's deep link and confirm with a status pill. */

import { chatLinkUrl } from "@/lib/nav-hash";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for contexts without the async clipboard (non-secure origins, older WebViews).
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    const prevFocus = document.activeElement as HTMLElement | null;
    document.body.appendChild(ta);
    ta.select();
    // iOS WebViews ignore select() on a readonly textarea.
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
    prevFocus?.focus();
    return ok;
  }
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;

// Same pill as the end-session status, mounted imperatively so any caller (header, inbox menu) can show it.
function showToast(message: string) {
  let el = document.getElementById("copy-chat-link-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "copy-chat-link-toast";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.className = "fixed bottom-4 left-1/2 z-[60] -translate-x-1/2 rounded-lg px-3 py-2 text-xs shadow-lg";
    el.style.background = "var(--fg-text)";
    el.style.color = "var(--fg-page-bg)";
    document.body.appendChild(el);
  }
  el.textContent = message;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { document.getElementById("copy-chat-link-toast")?.remove(); toastTimer = null; }, 1800);
}

export async function copyChatLink(threadId: string): Promise<void> {
  const ok = await copyText(chatLinkUrl(threadId, window.location.origin));
  showToast(ok ? "Link copied" : "Couldn't copy the link");
}
