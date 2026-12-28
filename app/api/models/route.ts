import { appConfig } from "@/config/app";
import { fetchAutohubModels, getAvailableModels } from "@/lib/models";

export async function GET() {
  const baseUrl = appConfig.llm.autohubBaseUrl;

  if (baseUrl) {
    const models = await fetchAutohubModels(baseUrl, appConfig.llm.autohubApiKey || undefined);
    return Response.json({ models, source: "autohub" });
  }

  // Return only models with configured API keys
  return Response.json({ models: getAvailableModels(), source: "static" });
}
