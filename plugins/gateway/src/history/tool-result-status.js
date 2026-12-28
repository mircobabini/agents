/**
 * Did a tool result report its own failure?
 *
 * The AI SDK flags a result as an error only when the tool throws. Most tools
 * do not: built-ins hand the model an error string ("Error reading ...",
 * "Image analysis failed via ...") and plugin tools return `{ ok: false }`,
 * so the stored tool trace and the verifier evidence showed a failed call the
 * same way as a successful one.
 *
 * The check reads the shape of the result, never its topic: an SDK error, an
 * error-typed output, an explicit `ok: false` / `success: false`, or text that
 * opens as an error line. Only the opening of a string is read, so a long
 * successful result that mentions an error further down is not a failure.
 */

// The forms the built-in tools use: "Error: ...", "Error <verb>ing ...: ...",
// "Failed to ...: ..." and "<Thing> failed via|with|to ...". Anything looser
// ("Error handling in ...", "Build failed on main") is ordinary content a
// read or fetch tool may return, and must not count.
const FAILURE_OPENING = /^\s*(?:error(?::|\s+[a-z]+ing\b[^\n:]{0,40}:)|failed\s+to\b[^\n:]{0,80}:|[^\n:]{1,40}\sfailed\s+(?:via|with|to)\b)/i;
// Fallback for JSON too long or too broken to parse.
const FAILURE_JSON_OPENING = /^\s*\{\s*"(?:ok|success)"\s*:\s*false\b/;
const OPENING_CHARS = 200;
const MAX_JSON_PARSE_CHARS = 64 * 1024;

function objectReportsFailure(output) {
  if (output.type === "error-text" || output.type === "error-json") return true;
  return output.ok === false || output.success === false;
}

export function toolResultFailed(toolResult) {
  if (!toolResult || typeof toolResult !== "object") return false;
  // Defensive: on current AI SDK versions a thrown tool error arrives as a
  // separate tool-error part, not in toolResults. The usual path is below.
  if (toolResult.isError || toolResult.error) return true;
  const output = toolResult.output ?? toolResult.result;
  if (output && typeof output === "object") return objectReportsFailure(output);
  if (typeof output !== "string") return false;
  if (output.length <= MAX_JSON_PARSE_CHARS && output.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(output);
      if (parsed && typeof parsed === "object") return objectReportsFailure(parsed);
    } catch {
      // Not JSON after all: fall through to the text checks.
    }
  }
  const opening = output.slice(0, OPENING_CHARS);
  return FAILURE_OPENING.test(opening) || FAILURE_JSON_OPENING.test(opening);
}
