// Reply-language policy: deployment-level `language:` block, overridable per
// workspace (acl.workspaces.<ws>.language) and per profile (acl.language).
//   language:
//     default: en      # ISO code or plain language name — required to enable
//     mirror: true     # reply in the user's language when clearly non-default
// Unset everywhere → null → no rule injected (legacy behavior).

const LANGUAGE_NAMES = {
  en: "English",
  es: "Spanish",
  it: "Italian",
  fr: "French",
  de: "German",
  pt: "Portuguese",
  nl: "Dutch",
  ja: "Japanese",
  zh: "Chinese",
  ko: "Korean",
  ru: "Russian",
  pl: "Polish",
  tr: "Turkish",
  ar: "Arabic",
  hi: "Hindi",
  sv: "Swedish",
  da: "Danish",
  no: "Norwegian",
  fi: "Finnish",
};

function languageName(value) {
  const key = String(value || "").trim().toLowerCase();
  return LANGUAGE_NAMES[key] || String(value || "").trim();
}

export function resolveLanguageConfig(deployment, acl) {
  const merged = {
    ...(deployment?.language || {}),
    ...(acl?.language || {}),
  };
  if (!merged.default) return null;
  return {
    name: languageName(merged.default),
    mirror: merged.mirror !== false,
  };
}

export function languagePromptSection(config) {
  if (!config) return "";
  const { name, mirror } = config;
  if (!mirror) {
    return `## Reply Language
- Always reply in ${name}. Understand input in any language, but write your reply in ${name}.
- Never switch languages because of a foreign word, name, or quote in the input.`;
  }
  return `## Reply Language
- Default to ${name}. Only when the user's message is clearly written in another language, reply in that language instead.
- Brand names, product or plugin names, code, error messages, quoted text, and technical terms in another language do NOT indicate the user's language — judge only by the sentences the user actually wrote.
- When in doubt, reply in ${name}. Never switch languages mid-reply.`;
}
