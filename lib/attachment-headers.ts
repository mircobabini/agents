// Types safe to render inline on the app origin. The stored MIME type comes from
// the uploader, so anything else (HTML, SVG, XML, unknown) downloads as bytes.
const INLINE_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif",
  "application/pdf", "text/plain",
  "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/aac", "audio/wav", "audio/x-wav", "audio/wave",
  "audio/flac", "audio/x-flac", "audio/webm", "audio/ogg",
  "video/mp4", "video/webm", "video/quicktime",
]);

export function attachmentHeaders(mimeType: string, filename: string): Record<string, string> {
  const type = (mimeType || "").split(";")[0].trim().toLowerCase();
  const inline = INLINE_TYPES.has(type);
  return {
    "Content-Type": inline ? (type === "text/plain" ? "text/plain; charset=utf-8" : type) : "application/octet-stream",
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
    "X-Content-Type-Options": "nosniff",
    // Chrome's PDF viewer won't render under a CSP sandbox; PDFs can't script the origin there anyway.
    ...(type === "application/pdf" ? {} : { "Content-Security-Policy": "sandbox" }),
  };
}
