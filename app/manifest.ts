import type { MetadataRoute } from "next";
import { resolveDefaultTheme, resolveThemeColors } from "@/config/branding";
import { getBranding } from "@/config/branding.server";

export default function manifest(): MetadataRoute.Manifest {
  const branding = getBranding();
  const dir = (branding.iconDir || "/icons").replace(/\/+$/, "");
  const colors = resolveThemeColors(branding);
  const bgColor = resolveDefaultTheme(branding) === "light" ? colors.light : colors.dark;
  return {
    name: branding.appName,
    short_name: branding.shortName || branding.appName,
    description: branding.description || "AI chat workspace.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: bgColor,
    theme_color: bgColor,
    icons: [
      { src: `${dir}/icon-192.png`, sizes: "192x192", type: "image/png", purpose: "any" },
      { src: `${dir}/icon-512.png`, sizes: "512x512", type: "image/png", purpose: "any" },
      { src: `${dir}/icon-192-maskable.png`, sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: `${dir}/icon-512-maskable.png`, sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
