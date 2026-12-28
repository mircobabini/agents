export function normalizeItemUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const protocol = parsed.protocol.toLowerCase();
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const port = parsed.port ? `:${parsed.port}` : "";
    const pathname = parsed.pathname.replace(/\/+$/, "");
    const keepQuery = hostname === "youtube.com" || hostname === "youtu.be";
    return `${protocol}//${hostname}${port}${pathname}${keepQuery ? parsed.search : ""}`;
  } catch {
    return url.trim();
  }
}
