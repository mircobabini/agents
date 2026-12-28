/**
 * Public endpoint exposing auth mode so the login page can adapt its UI.
 * No secrets exposed — just the mode name.
 */
import { appConfig } from "@/config/app";

export async function GET() {
  return Response.json({
    mode: appConfig.auth.mode,
    appName: appConfig.name,
  });
}
