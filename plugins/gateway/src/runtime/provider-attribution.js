// Client attribution footer Slack appends to messages sent through Claude
// (context block mcp_attribution_footer): "*Sent using* Claude", plain,
// italic, or <url|Claude> linked, sometimes glued to the last word.
const PROVIDER_ATTRIBUTION_RE = /[\s*_~]{0,32}Sent[*_~]{0,4}\s{1,8}using[*_~]{0,4}\s{1,8}[*_~]{0,4}(?:<[^\s<>|]{1,200}\|Claude>|Claude)[\s*_~]{0,32}$/;
const PROVIDER_ATTRIBUTION_TAIL = 320;

export function stripProviderAttribution(text = "") {
  const str = String(text ?? "").trimEnd();
  const offset = Math.max(0, str.length - PROVIDER_ATTRIBUTION_TAIL);
  const match = str.slice(offset).match(PROVIDER_ATTRIBUTION_RE);
  return (match ? str.slice(0, offset + match.index) : str).trimEnd();
}
