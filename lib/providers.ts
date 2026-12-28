import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { execFile } from "node:child_process";
import { defaultSettingsMiddleware, wrapLanguageModel, type LanguageModel } from "ai";
import { getModel } from "./models";
import { appConfig } from "@/config/app";

export type AutohubContext = {
  userName?: string;
};

const AUTH_TOKEN_TTL_MS = 5 * 60 * 1000;
const authTokenCache = new Map<string, { token: string; expiresAt: number }>();

async function resolveAuthCommand(command: string): Promise<string> {
  const cached = authTokenCache.get(command);
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const token = await new Promise<string>((resolve, reject) => {
    execFile("/bin/sh", ["-c", command], (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`Auth command failed: ${stderr.trim() || error.message}`));
        return;
      }
      const value = stdout.trim();
      if (!value) {
        reject(new Error("Auth command returned an empty token"));
        return;
      }
      resolve(value);
    });
  });

  authTokenCache.set(command, { token, expiresAt: Date.now() + AUTH_TOKEN_TTL_MS });
  return token;
}

function normalizeOpenRouterUrl(url: string): string {
  if (!url.includes("openrouter.ai/api/v/chat/completions")) {
    return url;
  }

  return url.replace("/api/v/chat/completions", "/api/v1/chat/completions");
}

async function openAICompatibleFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const normalizedUrl = normalizeOpenRouterUrl(rawUrl);

  if (normalizedUrl === rawUrl) {
    return fetch(input, init);
  }

  if (typeof input === "string" || input instanceof URL) {
    return fetch(normalizedUrl, init);
  }

  return fetch(new Request(normalizedUrl, input), init);
}

export async function getLanguageModel(
  modelId: string,
  ctx?: AutohubContext
): Promise<LanguageModel> {
  if (modelId === "auto") {
    throw new Error("Auto model must be resolved before calling getLanguageModel");
  }
  const model = getModel(modelId);

  if (model.provider === "anthropic") {
    const apiKey = appConfig.llm.anthropicApiKey;
    if (!apiKey) throw new Error("Missing ANTHROPIC_API_KEY");
    const anthropic = createAnthropic({ apiKey });
    return anthropic(model.id);
  }

  if (model.provider === "anthropic-compatible") {
    if (!model.baseURL) throw new Error(`Missing baseURL for model ${model.id}`);
    const apiKey = model.authCommand
      ? await resolveAuthCommand(model.authCommand)
      : appConfig.llm.anthropicApiKey;
    if (!apiKey) throw new Error(`Missing authentication for model ${model.id}`);
    const anthropic = createAnthropic({
      apiKey,
      baseURL: model.baseURL,
      headers: model.headers,
    });
    const languageModel = anthropic(model.id);
    if (!model.defaultProviderOptions) return languageModel;
    return wrapLanguageModel({
      model: languageModel,
      middleware: defaultSettingsMiddleware({
        settings: { providerOptions: model.defaultProviderOptions },
      }),
    });
  }

  if (model.provider === "openai") {
    const apiKey = appConfig.llm.openaiApiKey;
    if (!apiKey) throw new Error("Missing OPENAI_API_KEY");
    const openai = createOpenAI({ apiKey });
    return openai(model.id);
  }

  if (model.provider === "google") {
    const apiKey = appConfig.llm.googleAiApiKey;
    if (!apiKey) throw new Error("Missing GOOGLE_AI_API_KEY");
    const google = createGoogleGenerativeAI({ apiKey });
    return google(model.id);
  }

  if (model.provider === "autohub") {
    const baseURL = appConfig.llm.autohubBaseUrl;
    if (!baseURL) throw new Error("AUTOHUB_BASE_URL required for autohub models");
    const userName = ctx?.userName;
    const provider = createOpenAICompatible({
      name: "autohub",
      baseURL,
      apiKey: appConfig.llm.autohubApiKey || undefined,
      transformRequestBody: (body: Record<string, unknown>) => ({
        ...body,
        ...(userName && { user: userName }),
        messages: Array.isArray(body.messages)
          ? (body.messages as Array<Record<string, unknown>>).filter(
              (m) => m.role !== "system"
            )
          : body.messages,
      }),
    });
    const realModelId = model.id.replace(/^autohub:/, "");
    return provider(realModelId);
  }

  // openai-compatible fallback. Per-model baseURL/authCommand (Grok Build, etc.)
  // bypass the global OpenRouter endpoint.
  const baseURL = model.baseURL || appConfig.llm.openaiCompatibleBaseUrl;
  if (!baseURL) throw new Error("OPENAI_COMPATIBLE_BASE_URL required for openai-compatible models");
  const apiKey = model.authCommand
    ? await resolveAuthCommand(model.authCommand)
    : appConfig.llm.openaiCompatibleApiKey;
  if (!apiKey) throw new Error(`Missing authentication for model ${model.id}`);
  const useOpenRouterRouting = !model.baseURL && !!model.openRouterRouting;
  const provider = createOpenAICompatible({
    name: model.baseURL ? "openai-compatible" : appConfig.llm.openaiCompatibleProviderName,
    baseURL,
    apiKey,
    headers: model.headers,
    supportsStructuredOutputs: model.supportsStructuredOutputs,
    fetch: model.baseURL ? undefined : openAICompatibleFetch,
    ...(useOpenRouterRouting && {
      transformRequestBody: (body: Record<string, unknown>) => ({
        ...body,
        provider: model.openRouterRouting,
      }),
    }),
  });
  const languageModel = provider(model.apiModelId || model.id);
  if (!model.defaultProviderOptions) return languageModel;
  return wrapLanguageModel({
    model: languageModel,
    middleware: defaultSettingsMiddleware({
      settings: { providerOptions: model.defaultProviderOptions },
    }),
  });
}
