"use client";

/**
 * The composer's paperclip. With screen recording available it opens a small
 * menu (Attach files… / Quick screen recording / HQ screen recording);
 * otherwise it opens the file picker directly. RecordingBar shows above the message box while recording.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Icons } from "./nav/icons";
import type { ScreenRecorder } from "@/lib/use-screen-recorder";

const monitorIcon = (
  <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden>
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M8 20h8M12 16v4" strokeLinecap="round" />
    <circle cx="12" cy="10" r="2" fill="currentColor" stroke="none" />
  </svg>
);

export function AttachButton({
  onAttachFiles,
  recorder,
  className,
  style,
  disabled,
  title = "Attach file",
}: {
  onAttachFiles: () => void;
  /** Null when screen recording is off or unsupported: the button opens the file picker. */
  recorder: ScreenRecorder | null;
  className?: string;
  style?: CSSProperties;
  disabled?: boolean;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  if (!recorder) {
    return <button aria-label={title} className={className} disabled={disabled} onClick={onAttachFiles} style={style} title={title} type="button">{Icons.paperclip}</button>;
  }

  const item = (label: string, icon: ReactNode, onClick: () => void, itemDisabled = false, hint?: string) => (
    <button
      className="flex w-full items-center gap-2.5 whitespace-nowrap rounded-md px-2.5 py-2 text-left text-sm transition hover:opacity-80 disabled:opacity-50"
      disabled={itemDisabled}
      onClick={() => { setOpen(false); onClick(); }}
      role="menuitem"
      style={{ color: "var(--fg-text)" }}
      type="button"
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center" style={{ color: "var(--fg-text-muted)" }}>{icon}</span>
      <span className="flex flex-col">
        {label}
        {hint && <span className="text-[11px] leading-tight" style={{ color: "var(--fg-text-dim)" }}>{hint}</span>}
      </span>
    </button>
  );

  return (
    <span className="relative inline-flex" ref={wrapRef}>
      <button aria-expanded={open} aria-haspopup="menu" aria-label={title} className={className} disabled={disabled} onClick={() => setOpen((o) => !o)} style={style} title={title} type="button">{Icons.paperclip}</button>
      {open && (
        <div className="absolute bottom-full left-0 z-30 mb-1 min-w-[13rem] rounded-lg border p-1 shadow-lg" role="menu" style={{ background: "var(--fg-elevated)", borderColor: "var(--fg-elevated-border, var(--fg-panel-border))" }}>
          {item("Attach files…", Icons.paperclip, onAttachFiles)}
          {item("Quick screen recording", monitorIcon, () => void recorder.start("quick"), recorder.state !== "idle", "Small, for the assistant to watch")}
          {item("HQ screen recording", monitorIcon, () => void recorder.start("hq"), recorder.state !== "idle", "Full quality, saved to your computer too")}
        </div>
      )}
    </span>
  );
}

const METER_BARS = 5;

/** Five bars that follow the mic's loudness; drawn straight to the DOM each frame, not through React state. */
function MicMeter({ level }: { level: () => number }) {
  const bars = useRef<Array<HTMLSpanElement | null>>([]);
  useEffect(() => {
    let raf = 0;
    let shown = 0;
    const tick = () => {
      // Rise fast, fall slowly, so speech reads as steady movement.
      const now = level();
      shown = now > shown ? now : shown * 0.85 + now * 0.15;
      bars.current.forEach((el, i) => {
        if (!el) return;
        const lit = shown * METER_BARS > i;
        el.style.opacity = lit ? "1" : "0.25";
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [level]);
  return (
    <span aria-label="Mic level" className="flex h-3.5 items-end gap-[2px]" role="img" title="Mic level">
      <svg aria-hidden className="mr-0.5" fill="none" height="13" stroke="currentColor" strokeLinecap="round" strokeWidth="2" viewBox="0 0 24 24" width="13">
        <rect height="12" rx="3" width="6" x="9" y="3" />
        <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
      </svg>
      {Array.from({ length: METER_BARS }, (_, i) => (
        <span
          className="w-[3px] rounded-[1px]"
          key={i}
          ref={(el) => { bars.current[i] = el; }}
          style={{ height: `${40 + i * 15}%`, background: "#22c55e", opacity: 0.25 }}
        />
      ))}
    </span>
  );
}

function sizeLabel(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${Math.round(mb / 1024)} GB` : `${Math.round(mb)} MB`;
}

function clock(ms: number): string {
  const t = Math.floor(ms / 1000);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

export function RecordingBar({ recorder }: { recorder: ScreenRecorder | null }) {
  if (!recorder || recorder.state === "idle") return null;
  if (recorder.state === "starting") {
    return (
      <div className="mb-2 flex items-center gap-2 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: "var(--fg-panel-border)", background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}>
        {monitorIcon}
        Choose a screen, window, or tab to record…
      </div>
    );
  }
  const mb = recorder.bytes / (1024 * 1024);
  return (
    <div className="mb-2 rounded-lg border px-3 py-1.5 text-xs" style={{ borderColor: "#ef444466", background: "var(--fg-elevated)", color: "var(--fg-text)" }}>
      <div className="flex items-center gap-3">
        <span aria-hidden className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full" style={{ background: "#ef4444" }} />
        <span className="whitespace-nowrap font-medium tabular-nums">Recording {clock(recorder.elapsedMs)}</span>
        <span className="min-w-0 truncate whitespace-nowrap tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
          {mb.toFixed(1)} / {sizeLabel(recorder.maxBytes)}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <button className="rounded-md px-2 py-1 transition hover:opacity-70" onClick={recorder.cancel} style={{ color: "var(--fg-text-muted)" }} title="Stop and throw the recording away" type="button">Discard</button>
          <button className="flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium text-white transition hover:opacity-90" onClick={recorder.stop} style={{ background: "#ef4444" }} title="Stop and attach the recording" type="button">
            <span aria-hidden className="h-2 w-2 rounded-[2px] bg-white" />
            Stop
          </button>
        </span>
      </div>
      <div className="mt-1 flex min-w-0 items-center gap-2 pb-0.5" style={{ color: "var(--fg-text-muted)" }}>
        {recorder.micOn ? (
          <>
            <MicMeter level={recorder.micLevel} />
            {recorder.micDevices.length > 1 ? (
              <select
                aria-label="Microphone"
                className="min-w-0 max-w-[16rem] truncate rounded-md border bg-transparent px-1 py-0.5 text-xs"
                onChange={(e) => void recorder.setMicDevice(e.target.value)}
                style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text-muted)" }}
                title="Microphone"
                value={recorder.micDeviceId}
              >
                {recorder.micDevices.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label}</option>)}
              </select>
            ) : (
              <span className="truncate">{recorder.micDevices[0]?.label ?? "Mic on"}</span>
            )}
            <span className="shrink-0 whitespace-nowrap" role="status" style={{ color: "#d97706" }}>
              {recorder.micSilent ? `Can't hear your mic${recorder.micDevices.length > 1 ? ": try another" : ""}` : ""}
            </span>
          </>
        ) : (
          <span>No mic: recording without your voice</span>
        )}
        {recorder.quality === "hq" && (
          <span className="ml-auto shrink-0 rounded px-1 text-[10px] font-semibold tracking-wide" style={{ border: "1px solid var(--fg-panel-border)", color: "var(--fg-text-muted)" }} title="HQ: kept at full quality and saved to your computer when you stop">HQ</span>
        )}
      </div>
    </div>
  );
}
