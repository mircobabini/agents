"use client";

/** Placeholder while a chat with history loads, so the new-chat chooser never flashes. */
export function ThreadSkeleton() {
  const bar = (w: string, h = "h-3") => <div className={`${h} rounded`} style={{ width: w, background: "var(--fg-elevated)" }} />;
  return (
    <div aria-busy="true" aria-label="Loading chat" className="mx-auto flex w-full max-w-3xl animate-pulse flex-col gap-6 px-1 py-4" role="status">
      <div className="ml-auto w-2/5 space-y-2 rounded-xl border p-4" style={{ borderColor: "var(--fg-elevated-border)" }}>
        {bar("90%")}
        {bar("60%")}
      </div>
      <div className="w-4/5 space-y-2.5 rounded-xl border p-4" style={{ borderColor: "var(--fg-elevated-border)" }}>
        {bar("22%", "h-2.5")}
        {bar("95%")}
        {bar("88%")}
        {bar("70%")}
      </div>
      <div className="ml-auto w-1/3 space-y-2 rounded-xl border p-4" style={{ borderColor: "var(--fg-elevated-border)" }}>
        {bar("80%")}
      </div>
      <span className="sr-only">Loading chat…</span>
    </div>
  );
}
