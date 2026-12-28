// Provider credentials the gateway uses in-process to call models. Skill
// subprocesses act on untrusted input and never need them.
export const PROVIDER_SECRET_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_COMPATIBLE_API_KEY",
  "GOOGLE_AI_API_KEY",
  "GEMINI_API_KEY",
  "GEMINI_PRO_API_KEY",
];
