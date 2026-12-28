/**
 * Pairing code for the "My Chrome" extension (feature `browser.extension`):
 * a new API key that only carries the browser:extension scope, plus this
 * app's URL, packed into one string the user pastes into the extension.
 */
import { appConfig } from "@/config/app";
import { generateApiKey, getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";

export async function POST(request: Request) {
  if (!isFeatureEnabled("browser.extension")) return Response.json({ error: "Not enabled" }, { status: 404 });
  const session = await getApiSession(request);
  // Only a signed-in person pairs a browser; a key can't mint more keys.
  if (!session || session.authMethod !== "cookie") return Response.json({ error: "Not authenticated" }, { status: 401 });
  const { rawKey } = generateApiKey(session.userId, "My Chrome extension", ["browser:extension"]);
  const origin = process.env.STRANGER_AGENTS_URL ? appConfig.url : new URL(request.url).origin;
  const code = Buffer.from(JSON.stringify({ u: origin.replace(/\/$/, ""), k: rawKey })).toString("base64url");
  return Response.json({ code, url: origin });
}
