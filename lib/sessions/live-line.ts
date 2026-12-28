/** The working line to show: whichever source changed last, falling back to the other when it has none. */
export function pickLiveLine(source: "preview" | "pane", preview: string | null | undefined, pane: string | null | undefined): string | null {
  return (source === "pane" ? pane || preview : preview || pane) || null;
}
