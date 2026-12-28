import { Jimp } from "jimp";

// Formats jimp can decode; anything else passes through untouched.
const DOWNSCALABLE = new Set([
  "image/jpeg", "image/png", "image/gif", "image/bmp", "image/tiff",
]);

/**
 * Downscale an image buffer by a linear factor to cut vision token cost.
 * Vision token count tracks pixel dimensions, so factor 4 (quarter dimensions,
 * ~1/16 the pixels) is a large saving. Re-encodes to JPEG q85 to match the
 * other bots. Returns { buffer, mediaType }; on any failure returns the input
 * untouched so a decode error never drops the image.
 */
export async function downscaleImage(buffer, mediaType, factor) {
  const f = Number(factor);
  if (!Number.isFinite(f) || f <= 1) return { buffer, mediaType };
  if (mediaType && !DOWNSCALABLE.has(mediaType.toLowerCase())) return { buffer, mediaType };
  try {
    const image = await Jimp.read(buffer);
    image.scale(1 / f);
    const out = await image.getBuffer("image/jpeg", { quality: 85 });
    return { buffer: out, mediaType: "image/jpeg" };
  } catch {
    return { buffer, mediaType };
  }
}
