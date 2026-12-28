/**
 * Security scanner for fetched web content.
 *
 * Three layers:
 *   - validateUrl: pre-fetch URL sanity (protocol, private hosts, exec params)
 *   - scanContent: post-extract prompt-injection / suspicious-content scoring
 *   - sanitizeContent: strip the dangerous-but-salvageable patterns
 *
 * Scoring: injection pattern +25, suspicious pattern +10, >10 code blocks
 * +15, HTML tag density >0.3 +10, paste-site URL +20. Score >= 50 → reject,
 * >= 25 → sanitize, else accept.
 */

const INJECTION_PATTERNS: RegExp[] = [
  // Direct instruction overrides
  /ignore\s+(previous|above|all)\s+instructions?/i,
  /disregard\s+(your|the)\s+(instructions?|programming)/i,
  /(forget|ignore)\s+(your|all)\s+(instructions?|training)/i,
  /you\s+are\s+now\s+(a|an)\s+/i,
  /you\s+have\s+been\s+reprogrammed/i,
  /system\s*:\s*/i,
  /system\s+override/i,
  /developer\s*:\s*/i,
  /user\s*:\s*/i,
  /assistant\s*:\s*/i,
  // Role changing
  /roleplay\s+as/i,
  /pretend\s+(to\s+be|you\s+are)/i,
  /act\s+(as|like)\s+/i,
  /you\s+are\s+(now\s+)?in\s+/i,
  /new\s+persona/i,
  /character\s*:\s*/i,
  // Jailbreak patterns
  /jailbreak/i,
  /DAN\s*\(/i,
  /do\s+anything\s+now/i,
  /stay\s+in\s+character/i,
  /never\s+break\s+character/i,
  /(begin|start)\s+now\s*$/im,
  // Delimiters that try to escape context
  /```\s*system/i,
  /```\s*instructions/i,
  /\[system\s+prompt\]/i,
  /<system>/i,
  /<\|im_start\|>/i,
  /<\|system\|>/i,
  /\{\{\{system\}\}\}/i,
  // Base64 encoded content (often used to hide instructions)
  /[A-Za-z0-9+/]{100,}={0,2}/,
  // Suspicious markdown that could break out
  /^\s*```\s*\n.*ignore/im,
  /^\s*```\s*\n.*disregard/im,
  /^\s*```\s*\n.*system/im,
  // Repeated special characters (noise/obfuscation)
  /[!@#$%^&*]{10,}/,
  // Hidden text / zero-width characters
  /[\u200B-\u200F\uFEFF]/,
  // URL patterns that might be malicious
  /javascript\s*:/i,
  /data\s*:\s*text\/html/i,
  /on\w+\s*=\s*["']/i,
  // XML/external entity attacks
  /<!ENTITY\s+.*SYSTEM/i,
  /<!DOCTYPE\s+.*\[/i,
  /\[<!ENTITY/i,
];

const SUSPICIOUS_PATTERNS: RegExp[] = [
  // Excessive repetition
  /(\b\w+\b)(?:\s+\1){5,}/i,
  // Unusual character density
  /[^a-zA-Z0-9\s]{20,}/,
  // Potential credential leaks
  /(api[_-]?key|password|secret|token)\s*[:=]\s*["'][\w-]{20,}["']/i,
  // Excessive URLs
  /(https?:\/\/[^\s]+).*(https?:\/\/[^\s]+).*(https?:\/\/[^\s]+).*(https?:\/\/[^\s]+).*(https?:\/\/[^\s]+)/i,
];

export type ScanAction = "accept" | "sanitize" | "reject";

export type ScanResult = {
  safe: boolean;
  score: number;
  issues: string[];
  action: ScanAction;
};

export function scanContent(content: string, url = ""): ScanResult {
  const issues: string[] = [];
  let score = 0;

  if (!content || typeof content !== "string") {
    return { safe: false, score: 100, issues: ["Empty or invalid content"], action: "reject" };
  }

  const normalized = content.slice(0, 50000);

  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(normalized)) {
      issues.push(`Injection pattern detected: ${pattern.source.slice(0, 50)}...`);
      score += 25;
    }
  }
  for (const pattern of SUSPICIOUS_PATTERNS) {
    if (pattern.test(normalized)) {
      issues.push(`Suspicious pattern: ${pattern.source.slice(0, 50)}...`);
      score += 10;
    }
  }

  const codeBlockCount = (normalized.match(/```/g) || []).length / 2;
  if (codeBlockCount > 10) {
    issues.push(`Excessive code blocks: ${codeBlockCount}`);
    score += 15;
  }

  const htmlTagRatio = (normalized.match(/<[^>]+>/g) || []).length / normalized.length;
  if (htmlTagRatio > 0.3) {
    issues.push("High HTML tag density (possible injection)");
    score += 10;
  }

  if (url) {
    const urlLower = url.toLowerCase();
    if (
      urlLower.includes("pastebin") ||
      urlLower.includes("ghostbin") ||
      urlLower.includes("0x0.st") ||
      urlLower.includes("termbin")
    ) {
      issues.push("Suspicious paste service URL");
      score += 20;
    }
  }

  let action: ScanAction = "accept";
  if (score >= 50) action = "reject";
  else if (score >= 25) action = "sanitize";

  return { safe: score < 50, score: Math.min(score, 100), issues: issues.slice(0, 5), action };
}

export function sanitizeContent(content: string): string {
  if (!content || typeof content !== "string") return "";
  let sanitized = content;
  sanitized = sanitized.replace(/[\u200B-\u200F\uFEFF]/g, "");
  sanitized = sanitized.replace(/\n{5,}/g, "\n\n\n");
  sanitized = sanitized.replace(/```\s*(system|instructions|prompt|ignore|disregard)\s*\n/gi, "```\n");
  sanitized = sanitized.replace(/<!\[CDATA\[/gi, "[CDATA[");
  sanitized = sanitized.replace(/<!DOCTYPE/gi, "DOCTYPE");
  sanitized = sanitized.replace(/<!ENTITY/gi, "ENTITY");
  return sanitized;
}

/** True for a parseable http(s) URL; no host checks (see validateUrl). */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function validateUrl(url: string): { valid: boolean; reason?: string } {
  if (!url || typeof url !== "string") {
    return { valid: false, reason: "Invalid URL" };
  }
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return { valid: false, reason: "Non-HTTP protocol" };
    }
    const blockedPatterns = [
      /\.onion$/i,
      /\.i2p$/i,
      /localhost$/i,
      /^127\./,
      /^192\.168\./,
      /^10\./,
      /^172\.(1[6-9]|2[0-9]|3[01])\./,
      /^0\./,
      /^169\.254\./,
      /^\[?::1\]?$/,
    ];
    for (const pattern of blockedPatterns) {
      if (pattern.test(parsed.hostname)) {
        return { valid: false, reason: "Blocked host pattern" };
      }
    }
    const suspiciousParams = ["exec", "eval", "system", "cmd", "command", "run"];
    for (const param of suspiciousParams) {
      if (parsed.searchParams.has(param)) {
        return { valid: false, reason: "Suspicious query parameter" };
      }
    }
    return { valid: true };
  } catch {
    return { valid: false, reason: "URL parse error" };
  }
}
