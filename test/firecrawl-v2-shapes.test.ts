import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import type * as ClientModule from "../plugins/firecrawl/lib/client";
import type * as SearchModule from "../plugins/firecrawl/lib/search";
import type * as MapModule from "../plugins/firecrawl/lib/map";

register("../scripts/test-ts-loader.mjs", import.meta.url);

process.env.FIRECRAWL_API_KEY = process.env.FIRECRAWL_API_KEY || "fc-test-key";

const { FirecrawlError }: typeof ClientModule = await import(
  "../plugins/firecrawl/lib/client" + ".ts"
);
const { search }: typeof SearchModule = await import(
  "../plugins/firecrawl/lib/search" + ".ts"
);
const { mapSite }: typeof MapModule = await import(
  "../plugins/firecrawl/lib/map" + ".ts"
);

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

test("search calls /v2/search and returns data.web results", async (t) => {
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> | null = null;

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedBody = JSON.parse(String(init?.body ?? "{}"));
    return jsonResponse({
      success: true,
      data: {
        web: [
          {
            url: "https://example.com/a",
            title: "Result A",
            description: "Snippet A",
            position: 1,
            markdown: "# Result A\nBody",
          },
          {
            url: "https://example.com/b",
            title: "Result B",
            description: "Snippet B",
            position: 2,
          },
        ],
      },
    });
  });

  const results = await search("firecrawl v2", {
    limit: 5,
    tbs: "qdr:w",
    location: "United States",
    scrapeFormats: ["markdown"],
  });

  assert.equal(capturedUrl, "https://api.firecrawl.dev/v2/search");
  assert.deepEqual(capturedBody, {
    query: "firecrawl v2",
    limit: 5,
    tbs: "qdr:w",
    location: "United States",
    scrapeOptions: {
      formats: ["markdown"],
      onlyMainContent: true,
    },
  });
  assert.equal(results.length, 2);
  assert.equal(results[0].url, "https://example.com/a");
  assert.equal(results[0].title, "Result A");
  assert.equal(results[0].position, 1);
  assert.equal(results[0].markdown, "# Result A\nBody");
});

test("search rejects v1-shaped array data instead of passing it through silently", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    jsonResponse({
      success: true,
      data: [
        { url: "https://example.com/v1", title: "Legacy v1" },
      ],
    }),
  );

  await assert.rejects(
    () => search("legacy query"),
    (err: unknown) => err instanceof FirecrawlError && err.code === "BAD_RESPONSE",
  );
});

test("search rejects missing data.web object", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    jsonResponse({
      success: true,
      data: {},
    }),
  );

  await assert.rejects(
    () => search("missing web key"),
    (err: unknown) => err instanceof FirecrawlError && err.code === "BAD_RESPONSE",
  );
});

test("mapSite calls /v2/map and normalizes v2 link objects to string[]", async (t) => {
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> | null = null;

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedBody = JSON.parse(String(init?.body ?? "{}"));
    return jsonResponse({
      success: true,
      links: [
        { url: "https://example.com/docs", title: "Docs", description: "Documentation" },
        { url: "https://example.com/pricing", title: "Pricing" },
        "https://example.com/legacy-string",
        { url: "" },
      ],
    });
  });

  const links = await mapSite("https://example.com", {
    search: "docs",
    limit: 20,
    includeSubdomains: false,
  });

  assert.equal(capturedUrl, "https://api.firecrawl.dev/v2/map");
  assert.deepEqual(capturedBody, {
    url: "https://example.com",
    search: "docs",
    limit: 20,
    includeSubdomains: false,
  });
  assert.deepEqual(links, [
    "https://example.com/docs",
    "https://example.com/pricing",
    "https://example.com/legacy-string",
  ]);
});

test("mapSite rejects non-array links", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    jsonResponse({
      success: true,
      links: { url: "https://example.com" },
    }),
  );

  await assert.rejects(
    () => mapSite("https://example.com"),
    (err: unknown) => err instanceof FirecrawlError && err.code === "BAD_RESPONSE",
  );
});
