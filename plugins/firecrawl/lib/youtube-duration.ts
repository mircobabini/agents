/** Video length from the scrape: metadata `duration` (ISO 8601), then the `**Length**:` header line. */
export function scrapedDurationSeconds(
  markdown: string | undefined,
  metadata: Record<string, unknown> | undefined,
): number | undefined {
  const iso = typeof metadata?.duration === "string"
    ? /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(metadata.duration.trim())
    : null;
  if (iso && (iso[1] || iso[2] || iso[3])) {
    const seconds = Number(iso[1] || 0) * 3600 + Number(iso[2] || 0) * 60 + Number(iso[3] || 0);
    if (seconds > 0) return seconds;
  }
  const line = markdown ? /^\*\*Length\*\*:\s*(\d{1,2}(?::\d{2}){1,2})\s*$/im.exec(markdown) : null;
  if (!line) return undefined;
  const seconds = line[1].split(":").reduce((total, part) => total * 60 + Number(part), 0);
  return seconds > 0 ? seconds : undefined;
}
