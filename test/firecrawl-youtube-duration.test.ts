import assert from "node:assert/strict";
import test from "node:test";
import type * as YouTubeDurationModule from "../plugins/firecrawl/lib/youtube-duration";
const { scrapedDurationSeconds }: typeof YouTubeDurationModule = await import("../plugins/firecrawl/lib/youtube-duration" + ".ts");

const PAGE = "# Title\n\n**Visibility**: Public\n**Length**: 1:28:01\n**Views**: 10\n\n## Transcript\nhello";

test("scrapedDurationSeconds: prefers ISO 8601 metadata duration", () => {
  assert.equal(scrapedDurationSeconds(PAGE, { duration: "PT3M34S" }), 214);
  assert.equal(scrapedDurationSeconds("", { duration: "PT2H5M" }), 7500);
  assert.equal(scrapedDurationSeconds("", { duration: "PT45S" }), 45);
});

test("scrapedDurationSeconds: falls back to the Length header line", () => {
  assert.equal(scrapedDurationSeconds(PAGE, {}), 5281);
  assert.equal(scrapedDurationSeconds("**Length**: 03:33", { duration: "PT" }), 213);
  assert.equal(scrapedDurationSeconds("**Length**: 03:33", { duration: 12 }), 213);
});

test("scrapedDurationSeconds: undefined when neither source has it", () => {
  assert.equal(scrapedDurationSeconds("## Transcript\n[00:05] hi", undefined), undefined);
  assert.equal(scrapedDurationSeconds(undefined, { duration: "P1D" }), undefined);
});
