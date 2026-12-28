/** Download the "My Chrome" extension (feature `browser.extension`) as a zip to load unpacked. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import { zipStore } from "@/lib/browser/zip";

export async function GET(request: Request) {
  if (!isFeatureEnabled("browser.extension")) return new Response("Not enabled", { status: 404 });
  if (!(await getApiSession(request))) return new Response("Not authenticated", { status: 401 });
  const dir = join(process.cwd(), "extensions", "my-chrome");
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .map((e) => ({ name: `my-chrome/${e.name}`, data: readFileSync(join(dir, e.name)) }));
  return new Response(new Uint8Array(zipStore(files)), {
    headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="stranger-agents-my-chrome.zip"', "Cache-Control": "no-store" },
  });
}
