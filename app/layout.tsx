import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { BrandingProvider } from "@/components/branding-provider";
import {
  buildCustomSchemesCss,
  resolveDefaultScheme,
  resolveDefaultTheme,
  resolveThemeColors,
  toClientBranding,
} from "@/config/branding";
import { getBranding } from "@/config/branding.server";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

/**
 * Resolve a branding.favicon value to a real href.
 * Accepts an `emoji:X` shorthand (rendered as an inline SVG data URI) or a path.
 */
function faviconHref(value: string | undefined): string {
  if (!value) return "/favicon.ico";
  if (value.startsWith("emoji:")) {
    const emoji = value.slice("emoji:".length);
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>${emoji}</text></svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }
  return value;
}

export function generateViewport(): Viewport {
  const colors = resolveThemeColors(getBranding());
  return {
    width: "device-width",
    initialScale: 1,
    maximumScale: 5,
    // Match the default scheme's page bg so mobile address bar matches when standalone.
    themeColor: [
      { media: "(prefers-color-scheme: dark)", color: colors.dark },
      { media: "(prefers-color-scheme: light)", color: colors.light },
    ],
    viewportFit: "cover",
  };
}

export async function generateMetadata(): Promise<Metadata> {
  const branding = getBranding();

  return {
    title: branding.appName,
    description: branding.description || "AI chat workspace.",
    applicationName: branding.appName,
    appleWebApp: {
      capable: true,
      title: branding.appName,
      statusBarStyle: "black-translucent",
    },
    icons: {
      icon: faviconHref(branding.favicon),
      apple: `${(branding.iconDir || "/icons").replace(/\/+$/, "")}/apple-touch-icon.png`,
    },
  };
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const branding = getBranding();
  const defaultTheme = resolveDefaultTheme(branding);
  const defaultScheme = resolveDefaultScheme(branding);
  const customSchemesCss = buildCustomSchemesCss(branding.customSchemes);
  const clientBranding = toClientBranding(branding);

  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full overflow-hidden antialiased`}
      suppressHydrationWarning
    >
      <head>
        {customSchemesCss && (
          <style
            id="branding-schemes"
            dangerouslySetInnerHTML={{ __html: customSchemesCss }}
          />
        )}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{for(var i=localStorage.length-1;i>=0;i--){var k=localStorage.key(i);if(!k)continue;var m=k.match(/^(.*?::)?(fg|ab|autobrew)-(.*)$/);if(!m||(m[2]==='fg'&&m[3]==='session'))continue;var nk=(m[1]||'')+'agents-'+m[3];if(localStorage.getItem(nk)===null)localStorage.setItem(nk,localStorage.getItem(k));localStorage.removeItem(k);}}catch(e){}})();(function(){var dt=${JSON.stringify(defaultTheme)},ds=${JSON.stringify(defaultScheme)};try{var t=localStorage.getItem('agents-theme');if(t==='dark'||t==='light'){document.documentElement.setAttribute('data-theme',t)}else{document.documentElement.setAttribute('data-theme',dt)}var s=localStorage.getItem('agents-scheme');if(s){document.documentElement.setAttribute('data-scheme',s)}else{document.documentElement.setAttribute('data-scheme',ds)}}catch(e){document.documentElement.setAttribute('data-theme',dt);document.documentElement.setAttribute('data-scheme',ds)}})()`,
          }}
        />
        {/* PWA service worker registration. Skips localhost-without-HTTPS so dev isn't poisoned by a stale SW. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `if('serviceWorker' in navigator){window.addEventListener('load',function(){var ok=location.protocol==='https:'||location.hostname==='localhost'||location.hostname==='127.0.0.1';if(!ok)return;var controlled=!!navigator.serviceWorker.controller,reloading=false;if(controlled){navigator.serviceWorker.addEventListener('controllerchange',function(){if(reloading)return;reloading=true;window.location.reload();});}navigator.serviceWorker.register('/sw.js',{scope:'/',updateViaCache:'none'}).catch(function(){});});}`,
          }}
        />
      </head>
      <body className="flex h-[100dvh] flex-col overflow-hidden">
        <BrandingProvider branding={clientBranding}>{children}</BrandingProvider>
      </body>
    </html>
  );
}
