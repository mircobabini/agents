/** Plain text of a markdown heading: unwraps `[text](url)` and paired emphasis/code marks. */
export function plainHeadingText(heading: string): string {
  return heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|\*|_|`)(.+?)\1/g, "$2")
    .trim();
}

/** Single-line, length-capped value safe to write into frontmatter. */
export function sanitizeFrontmatterValue(value: string, max = 120): string {
  return value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
