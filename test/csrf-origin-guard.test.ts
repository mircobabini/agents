import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sameOriginMutation } from "../lib/csrf.ts";

function mkHeaders(
  { origin, referer, host, forwarded }: { origin?: string; referer?: string; host?: string; forwarded?: string } = {},
): Headers {
  return new Headers({
    ...(origin ? { origin } : {}),
    ...(referer ? { referer } : {}),
    ...(host ? { host } : {}),
    ...(forwarded ? { "x-forwarded-host": forwarded } : {}),
  });
}

describe("sameOriginMutation", () => {
  it("allows safe methods regardless of origin", () => {
    assert.equal(sameOriginMutation("GET", true, mkHeaders({ origin: "https://evil.example" })), true);
  });

  it("allows cookie-less mutations regardless of origin (nothing to fake)", () => {
    assert.equal(sameOriginMutation("POST", false, mkHeaders({ origin: "https://evil.example" })), true);
  });

  it("rejects cookie-authenticated mutations from another origin", () => {
    assert.equal(sameOriginMutation("POST", true, mkHeaders({ origin: "https://evil.example", host: "app.example" })), false);
    assert.equal(sameOriginMutation("DELETE", true, mkHeaders({ referer: "https://evil.example/x", host: "app.example" })), false);
  });

  it("accepts matching Origin and Referer-only same-origin requests", () => {
    assert.equal(sameOriginMutation("POST", true, mkHeaders({ origin: "https://app.example", host: "app.example" })), true);
    assert.equal(sameOriginMutation("POST", true, mkHeaders({ referer: "https://app.example/page", host: "app.example" })), true);
  });

  it("rejects when neither Origin nor Referer is present", () => {
    assert.equal(sameOriginMutation("POST", true, mkHeaders({ host: "app.example" })), false);
  });

  it("uses the first x-forwarded-host entry, not the whole comma list", () => {
    assert.equal(sameOriginMutation("POST", true, mkHeaders({ origin: "https://proxy-a.example", forwarded: "proxy-a.example, proxy-b.example" })), true);
    assert.equal(sameOriginMutation("POST", true, mkHeaders({ origin: "https://proxy-b.example", forwarded: "proxy-a.example, proxy-b.example" })), false);
  });
});
