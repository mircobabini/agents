#!/usr/bin/env node

const baseUrl = process.env.STRANGER_AGENTS_URL || "http://localhost:3017";
const apiKey = process.env.STRANGER_AGENTS_API_KEY || "";
const [agentSlug, ...feedUrls] = process.argv.slice(2);

if (!agentSlug || feedUrls.length === 0) {
  console.error("Usage: seed-reader-display-feeds.mjs <agent-slug> <feed-url> [feed-url...]");
  process.exit(1);
}

const headers = { "Content-Type": "application/json" };
if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

async function api(method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

const current = await api("GET", `/api/feeds?agent=${encodeURIComponent(agentSlug)}`);
for (const feedUrl of feedUrls) {
  const existing = current.feeds.find((feed) => feed.feed_url === feedUrl);
  if (existing) {
    await api("PATCH", "/api/feeds", {
      agentSlug,
      feedId: existing.feed_id,
      mode: "display",
    });
    console.log(`updated ${feedUrl}`);
  } else {
    await api("POST", "/api/feeds", { agentSlug, url: feedUrl, mode: "display" });
    console.log(`subscribed ${feedUrl}`);
  }
}
