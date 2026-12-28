import { decodeNavHash, decodeNewChatHash } from "./nav-hash";

/**
 * On phones, loading the app with no deep link defaults to the full-screen Inbox
 * instead of jumping straight into the most recent chat. Deep links (`#chat/<id>`,
 * `#projects`, `#feeds`, etc.) still open their target directly.
 */
export function shouldDefaultInboxOnMobile(hash: string): boolean {
  if (decodeNewChatHash(hash)) return false;
  const nav = decodeNavHash(hash);
  if (nav.view !== "chat") return false;
  if (nav.threadId) return false;
  return true;
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/** True when the focused element opens a soft keyboard on mobile. */
export function isTextInputElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = ((el as HTMLInputElement).getAttribute?.("type") || (el as HTMLInputElement).type || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  const ce = (el as HTMLElement).isContentEditable;
  if (ce === true) return true;
  const attr = el.getAttribute?.("contenteditable");
  return attr !== null && attr !== undefined && attr.toLowerCase() !== "false";
}

/**
 * Keep the mobile bottom bar visible on every tab and overlay unless a text
 * input is currently focused (keyboard up) or the user is inside an editable
 * chat whose bottom composer occupies the bottom edge.
 */
export function shouldShowMobileTabs(opts: {
  isMobile: boolean;
  centerView: string;
  inboxShown: boolean;
  hasBottomComposer: boolean;
  textInputFocused: boolean;
}): boolean {
  if (!opts.isMobile || opts.textInputFocused) return false;
  if (opts.centerView === "chat" && !opts.inboxShown && opts.hasBottomComposer) return false;
  return true;
}
