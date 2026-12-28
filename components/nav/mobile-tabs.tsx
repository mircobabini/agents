"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Icons } from "./icons";
import type { RailItem } from "./rail";

export const MOBILE_TABS_HEIGHT = 68;

/** Phone navigation: four bottom tabs plus a More sheet for everything else. */
export function MobileTabs({ tabs, more, activeId, footer }: {
  tabs: RailItem[];
  more: RailItem[];
  activeId: string;
  footer: ReactNode;
}) {
  const [sheet, setSheet] = useState(false);
  useEffect(() => {
    if (!sheet) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setSheet(false); } };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [sheet]);
  const moreActive = more.some((i) => i.id === activeId);
  return (
    <>
      {sheet && (
        <div className="absolute inset-0 z-[45] bg-black/40" onClick={() => setSheet(false)}>
          <div
            aria-label="More"
            className="absolute inset-x-0 rounded-t-2xl border-t pb-2 pt-2"
            onClick={(e) => { if ((e.target as HTMLElement).closest("button,a")) setSheet(false); }}
            role="dialog"
            style={{ bottom: `calc(${MOBILE_TABS_HEIGHT}px + env(safe-area-inset-bottom))`, background: "var(--fg-panel)", borderColor: "var(--fg-elevated-border)" }}
          >
            {more.map((item) => (
              <button
                key={item.id}
                className="flex min-h-[52px] w-full items-center gap-3.5 px-5 text-left text-[15px]"
                onClick={item.onSelect}
                style={{ color: activeId === item.id ? "var(--fg-text)" : "var(--fg-text-muted)" }}
                type="button"
              >
                <span className="[&>svg]:h-5 [&>svg]:w-5">{item.icon}</span>{item.label}
              </button>
            ))}
            <div className="mt-1 border-t pt-1" style={{ borderColor: "var(--fg-elevated-border)" }}>{footer}</div>
          </div>
        </div>
      )}
      <nav
        aria-label="Main"
        className="absolute inset-x-0 bottom-0 z-50 flex border-t pb-[env(safe-area-inset-bottom)]"
        style={{ height: `calc(${MOBILE_TABS_HEIGHT}px + env(safe-area-inset-bottom))`, background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)" }}
      >
        {[...tabs, { id: "__more", label: "More", icon: Icons.more, group: "main", onSelect: () => setSheet(!sheet) } satisfies RailItem as RailItem].map((item) => {
          const active = item.id === "__more" ? sheet || moreActive : activeId === item.id;
          return (
            <button
              key={item.id}
              aria-current={active ? "page" : undefined}
              className="relative flex flex-1 flex-col items-center justify-center gap-1 text-xs"
              onClick={() => { if (item.id !== "__more") setSheet(false); item.onSelect(); }}
              style={{ color: active ? "var(--fg-text)" : "var(--fg-text-dim)", fontWeight: active ? 600 : 400 }}
              type="button"
            >
              <span className="relative [&>svg]:h-[26px] [&>svg]:w-[26px]">
                {item.icon}
                {!!item.badge && (
                  <span className="absolute -right-3 -top-1.5 h-[18px] min-w-[18px] rounded-full px-1 text-center text-[10px] font-semibold leading-[18px]" style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}>{item.badge > 9 ? "9+" : item.badge}</span>
                )}
              </span>
              {item.label}
            </button>
          );
        })}
      </nav>
    </>
  );
}
