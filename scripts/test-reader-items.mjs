#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "stranger-reader-items-"));
process.env.DATA_DIR = dataDir;
register("./test-ts-loader.mjs", import.meta.url);

try {
  const { getDb } = await import("../lib/db.ts");
  const {
    addToReadingList,
    listAgentItems,
    recordRead,
    setFeedItemContent,
    subscribeAgent,
    upsertFeed,
    upsertFeedItem,
    upsertFeedItemFeatures,
    normalizeItemUrl,
    findFeedItemByUrl,
  } = await import("../lib/feeds.ts");
  const db = getDb();
  assert.equal(
    normalizeItemUrl("HTTPS://WWW.YouTube.com/watch/?v=AbC&list=123"),
    "https://youtube.com/watch?v=AbC&list=123",
  );
  db.prepare(
    `INSERT INTO agents (slug, name, feeds_enabled) VALUES ('botley', 'Botley', 1)`,
  ).run();

  function addFeed(url, siteUrl, title, options = {}) {
    const feed = upsertFeed({ url, siteUrl, title, feedType: "rss" });
    subscribeAgent({ agentSlug: "botley", feedId: feed.id, ...options });
    return feed;
  }

  function addItem(feedId, url, title, publishedAt) {
    return upsertFeedItem({
      feedId,
      guid: url,
      url,
      title,
      author: null,
      publishedAt,
      summary: null,
    }).id;
  }

  const normalFeed = addFeed(
    "https://example.com/feed.xml",
    "https://example.com",
    "Example",
  );
  const displayFeed = addFeed(
    "https://agents.example.net/feed.xml",
    "https://agents.example.net",
    "Agents",
    { mode: "display" },
  );
  const favoriteFeed = addFeed(
    "https://favorite.example.org/feed.xml",
    "https://favorite.example.org",
    "Favorite",
    { favorite: true },
  );
  const normalId = addItem(
    normalFeed.id,
    "https://www.example.com/article/?utm_source=test",
    "Normal",
    "2026-09-13 12:00:00",
  );
  const displayId = addItem(
    displayFeed.id,
    "https://agents.example.net/post",
    "Display",
    "2026-09-13 11:00:00",
  );
  const favoriteId = addItem(
    favoriteFeed.id,
    "https://favorite.example.org/post",
    "Favorite",
    "2026-09-13 10:00:00",
  );
  recordRead({ agentSlug: "botley", feedItemId: normalId, readMode: "skim" });
  recordRead({ agentSlug: "botley", feedItemId: favoriteId, readMode: "skim" });
  db.prepare(
    "UPDATE agent_reads SET interest_score = ? WHERE agent_slug = ? AND feed_item_id = ?",
  ).run(9, "botley", normalId);
  db.prepare(
    "UPDATE agent_reads SET interest_score = ? WHERE agent_slug = ? AND feed_item_id = ?",
  ).run(2, "botley", favoriteId);

  const queued = addToReadingList({
    agentSlug: "botley",
    url: "https://example.com/queued",
    title: "Queued",
    why: "Follow up",
    source: "chat",
  });
  assert.equal(queued.ok, true);
  if (!queued.ok) throw new Error(queued.error);
  recordRead({ agentSlug: "botley", feedItemId: queued.feedItemId, readMode: "skim" });
  setFeedItemContent(queued.feedItemId, { siteName: "MDPI" });
  db.prepare(
    "UPDATE agent_reads SET interest_score = ? WHERE agent_slug = ? AND feed_item_id = ?",
  ).run(7, "botley", queued.feedItemId);

  const hostOnly = addToReadingList({
    agentSlug: "botley",
    url: "https://WWW.Source.Example/path",
    title: "Host Only",
  });
  assert.equal(hostOnly.ok, true);
  if (!hostOnly.ok) throw new Error(hostOnly.error);
  recordRead({ agentSlug: "botley", feedItemId: hostOnly.feedItemId, readMode: "skim" });

  upsertFeedItemFeatures({
    agentSlug: "botley",
    features: [
      {
        url: "https://example.com/article",
        title: "Normal",
        post_url: "https://blog.example.test/weekly",
        post_title: "Weekly links",
        featured_at: "2026-09-13 13:00:00",
      },
    ],
  });

  const all = listAgentItems({ agentSlug: "botley", view: "all" });
  assert.equal(all.length, 5);
  assert.equal(all.find((item) => item.id === normalId)?.featured_post_title, "Weekly links");
  assert.equal(all.find((item) => item.id === normalId)?.source_name, "Example");
  const readingList = all.find((item) => item.id === queued.feedItemId);
  assert.equal(readingList?.origin, "reading-list");
  assert.equal(readingList?.reading_list_why, "Follow up");
  assert.equal(readingList?.source_state, "subscribed");
  assert.equal(readingList?.source_feed_id, normalFeed.id);
  assert.equal(readingList?.source_name, "MDPI");
  assert.equal(all.find((item) => item.id === hostOnly.feedItemId)?.source_name, "source.example");
  assert.deepEqual(
    listAgentItems({ agentSlug: "botley", view: "agents" }).map((item) => item.title),
    ["Display"],
  );
  assert.deepEqual(
    listAgentItems({ agentSlug: "botley", view: "favorites" }).map((item) => item.title),
    ["Favorite"],
  );
  assert.deepEqual(
    listAgentItems({ agentSlug: "botley", view: "reading-list" }).map((item) => item.title),
    ["Host Only", "Queued"],
  );
  assert.deepEqual(
    listAgentItems({ agentSlug: "botley", minInterest: 8 }).map((item) => item.title),
    ["Normal", "Display"],
  );
  assert.deepEqual(
    listAgentItems({ agentSlug: "botley", minInterest: 8, query: "Normal" }).map(
      (item) => item.title,
    ),
    ["Normal"],
  );

  const firstPage = listAgentItems({ agentSlug: "botley", limit: 1, minInterest: 8 });
  const last = firstPage.at(-1);
  assert.ok(last);
  const secondPage = listAgentItems({
    agentSlug: "botley",
    limit: 1,
    minInterest: 8,
    cursor: { beforePublishedAt: last.published_at, beforeId: last.id },
  });
  assert.equal(secondPage.length, 1);
  assert.equal(firstPage.some((item) => secondPage.some((next) => next.id === item.id)), false);

  // by-url lookup: normalized url or final_url, scoped to the agent.
  const lookup = (url, agentSlugs = ["botley"]) => findFeedItemByUrl({ url, agentSlugs });
  assert.equal(lookup("http://example.com/article?utm_source=x#top")?.id, normalId);
  assert.equal(lookup("https://WWW.example.com/article/")?.id, normalId);
  assert.equal(lookup("https://example.com/article")?.agent_slug, "botley");
  assert.equal(lookup("https://example.com/article")?.origin, "feed");
  assert.equal(lookup("https://example.com/missing"), null);
  assert.equal(lookup("not a url"), null);
  assert.equal(lookup("javascript:alert(1)"), null);
  setFeedItemContent(displayId, {
    finalUrl: "https://agents.example.net/posts/2026/renamed_(draft)/",
    markdown: "Body",
  });
  assert.equal(lookup("https://agents.example.net/posts/2026/renamed_(draft)")?.id, displayId);
  assert.equal(lookup("https://agents.example.net/posts/2026/renamed_%28draft%29")?.id, displayId);
  assert.equal(lookup("https://agents.example.net/posts/2026/renamedX(draft)"), null);
  assert.equal(lookup("https://example.com/queued")?.origin, "reading-list");
  db.prepare(
    `INSERT INTO agents (slug, name, feeds_enabled) VALUES ('acme', 'Acme', 1)`,
  ).run();
  assert.equal(lookup("https://example.com/article", ["acme"]), null);
  assert.equal(lookup("https://example.com/article", ["acme", "botley"])?.agent_slug, "botley");
  // A duplicate copy in an unsubscribed feed loses to the subscribed one.
  const stray = upsertFeed({ url: "https://stray.example.com/feed.xml", siteUrl: null, title: "Stray", feedType: "rss" });
  const strayId = addItem(stray.id, "https://example.com/article", "Stray copy", "2026-09-14 12:00:00");
  setFeedItemContent(normalId, { markdown: "Normal body" });
  assert.equal(lookup("https://example.com/article")?.id, normalId);
  assert.notEqual(strayId, normalId);

  console.log("reader item tests passed");
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
