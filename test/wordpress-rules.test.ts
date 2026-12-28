// The WordPress plugin's session rules (plugins/wordpress checkWordPressRequest): drafts, media
// details on the person's own uploads, taxonomy and term reads, and opt-in updates to published
// posts that can never change status or slug, with past-only dates and authors who already
// have published posts. Called directly with a fake site.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("../scripts/test-ts-loader.mjs", import.meta.url);
const wp = await import("../plugins/wordpress/index" + ".ts");

const VALUES = { username: "acme", applicationPassword: "abcd efgh" };
type Hit = { method: string; path: string; search: string };
let hits: Hit[] = [];
/**
 * Posts: 5 published, 7 draft, 8 scheduled, 9 private, 11 trashed. Media: 20 is ours (user 12), 21 someone else's.
 * Users 30 and 31 have published posts; 12 (us) and 99 don't. The site is at UTC-5.
 */
const fakeSite = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input));
  const path = u.pathname.replace(/^\/wp-json\//, "");
  hits.push({ method: init?.method ?? "GET", path, search: u.search });
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const statuses: Record<string, string> = { 5: "publish", 7: "draft", 8: "future", 9: "private", 11: "trash" };
  let m = /^wp\/v2\/(posts|pages|add-ons)\/(\d+)$/.exec(path);
  if (m) return statuses[m[2]] ? json({ status: statuses[m[2]] }) : json({ code: "rest_post_invalid_id" }, 404);
  m = /^wp\/v2\/media\/(\d+)$/.exec(path);
  if (m) return m[1] === "20" ? json({ author: 12 }) : m[1] === "21" ? json({ author: 99 }) : m[1] === "22" ? json({ code: "rest_forbidden_context" }, 403) : json({ code: "rest_post_invalid_id" }, 404);
  if (path === "wp/v2/users/me") return json({ id: 12 });
  if (path === "wp/v2/users") {
    const id = Number(u.searchParams.get("include"));
    return json(u.searchParams.get("has_published_posts") === "true" && [30, 31].includes(id) ? [{ id }] : []);
  }
  if (path === "") return json({ name: "Acme", gmt_offset: "-5" });
  return json({ code: "unexpected" }, 500);
}) as typeof fetch;

const [live, drafts, noMeta] = wp.loadWordPressSites({ sites: [
  // "status" is listed on purpose: the core-field guard must still refuse it.
  { id: "acme", label: "Acme", url: "https://www.example.com", postTypes: ["posts", "pages", "add-ons"], taxonomies: ["add-on-category"], updatePublished: true, metaAllowlist: ["acme_compare", "status"] },
  { id: "blog", label: "Blog", url: "https://blog.example.com" },
  { id: "nometa", label: "No meta", url: "https://nometa.example.com", updatePublished: true },
] });

const JSON_TYPE = "application/json";
const check = (site: typeof live, method: string, path: string, body?: unknown, opts: { search?: string; contentType?: string | null; raw?: string } = {}) =>
  wp.checkWordPressRequest(site, {
    method, path, search: opts.search ?? "", values: VALUES,
    contentType: opts.contentType === undefined ? (body === undefined && opts.raw === undefined ? null : JSON_TYPE) : opts.contentType,
    body: opts.raw !== undefined ? Buffer.from(opts.raw) : body === undefined ? null : Buffer.from(JSON.stringify(body)),
  }, fakeSite);

test("config: updatePublished is opt-in; categories and tags plus listed taxonomies; reserved or overlapping bases refused", (t) => {
  t.mock.method(console, "warn", () => {});
  assert.equal(live.updatePublished, true);
  assert.equal(drafts.updatePublished, false, "off unless a site admin turns it on");
  assert.deepEqual(live.taxonomies, ["categories", "tags", "add-on-category"]);
  assert.deepEqual(drafts.taxonomies, ["categories", "tags"]);
  assert.deepEqual(noMeta.metaAllowlist, [], "no meta on published posts unless listed");
  const bad = wp.loadWordPressSites({ sites: [
    { id: "a", label: "A", url: "https://a.example.com", taxonomies: ["users"] },
    { id: "b", label: "B", url: "https://b.example.com", postTypes: ["settings"] },
    { id: "c", label: "C", url: "https://c.example.com", postTypes: ["posts"], taxonomies: ["posts"] },
    { id: "d", label: "D", url: "https://d.example.com", updatePublished: "yes" },
    { id: "e", label: "E", url: "https://e.example.com", taxonomies: ["comments"] },
    { id: "f", label: "F", url: "https://f.example.com", metaAllowlist: "acme_compare" },
    { id: "g", label: "G", url: "https://g.example.com", metaAllowlist: ["bad key"] },
  ] });
  assert.deepEqual(bad, []);
  assert.match(wp.wordPressForm(live).description!, /update published posts/);
  assert.doesNotMatch(wp.wordPressForm(drafts).description!, /published/);
});

test("reads: taxonomies and their terms, including configured ones; GET only", async () => {
  for (const path of ["wp/v2/taxonomies", "wp/v2/taxonomies/add-on-category", "wp/v2/add-on-category", "wp/v2/add-on-category/31",
    "wp/v2/categories", "wp/v2/tags/4", "wp/v2/add-ons", "wp/v2/add-ons/5", "wp/v2/media/21"]) {
    assert.equal(await check(live, "GET", path, undefined, { search: "?per_page=100" }), null, path);
  }
  const refused: Array<[typeof live, string, string, unknown?]> = [
    [drafts, "GET", "wp/v2/add-on-category"],
    [live, "GET", "wp/v2/product_cat"],
    [live, "GET", "wp/v2/add-on-category/abc"],
    [live, "GET", "wp/v2/users"],
    [live, "GET", "wp/v2/users/1"],
    [live, "GET", "wp/v2/settings"],
    [live, "GET", "wp/v2/comments"],
    [live, "GET", "wp/v2/plugins"],
    [live, "GET", "wp/v2/themes"],
    [live, "POST", "wp/v2/add-on-category", { name: "New" }],
    [live, "POST", "wp/v2/categories/3", { name: "Renamed" }],
    [live, "DELETE", "wp/v2/add-on-category/31"],
  ];
  for (const [site, method, path, body] of refused) assert.ok(await check(site, method, path, body), `${method} ${path} on ${site.id}`);
});

test("media details: alt text, title, caption, description on this account's own upload; nothing else", async () => {
  hits = [];
  assert.equal(await check(live, "POST", "wp/v2/media/20", { alt_text: "A chart", title: "Chart", caption: { raw: "Caption" }, description: "Long" }), null);
  assert.deepEqual(hits.map((h) => `${h.method} ${h.path}${h.search}`).sort(), ["GET wp/v2/media/20?context=edit&_fields=author", "GET wp/v2/users/me?_fields=id"]);
  assert.equal(await check(drafts, "PATCH", "wp/v2/media/20", { alt_text: "x" }), null, "any site: not a published-post change");

  const refused: Array<[string, string, unknown, Record<string, unknown>, RegExp]> = [
    ["POST", "wp/v2/media/21", { alt_text: "x" }, {}, /media this account uploaded/],
    ["POST", "wp/v2/media/404", { alt_text: "x" }, {}, /no media item 404/],
    ["POST", "wp/v2/media/22", { alt_text: "x" }, {}, /This account can't edit media item 22/],
    ["POST", "wp/v2/media/20", { post: 5 }, {}, /`post` isn't one of them/],
    ["POST", "wp/v2/media/20", { author: 12 }, {}, /`author` isn't one of them/],
    ["POST", "wp/v2/media/20", { id: 21, alt_text: "x" }, {}, /`id` isn't one of them/],
    ["POST", "wp/v2/media/20", { status: "trash" }, {}, /`status` isn't one of them/],
    ["POST", "wp/v2/media/20", { source_url: "https://x" }, {}, /isn't one of them/],
    ["POST", "wp/v2/media/20", { alt_text: { raw: "x" } }, {}, /`alt_text` must be a string/],
    ["POST", "wp/v2/media/20", { title: { raw: "x", status: "publish" } }, {}, /`title` must be a string/],
    ["POST", "wp/v2/media/20", undefined, { raw: "png-bytes", contentType: "image/png" }, /replacing the file isn't allowed/],
    ["POST", "wp/v2/media/20", { alt_text: "x" }, { search: "?force=true" }, /query string/],
    ["DELETE", "wp/v2/media/20", undefined, { search: "?force=true" }, /can't delete/],
    ["POST", "wp/v2/media/20/edit", { rotation: 90 }, {}, /isn't open/],
    ["POST", "wp/v2/media/20/post-process", { action: "create-image-subsizes" }, {}, /isn't open/],
  ];
  for (const [method, path, body, opts, why] of refused) {
    const res = await check(live, method, path, body, opts as { search?: string; contentType?: string; raw?: string });
    assert.match(res ?? "(allowed)", why, `${method} ${path} ${JSON.stringify(body)}`);
  }
});

test("published posts: content, excerpt, featured image, terms and listed meta, only where the site opts in; logged after the result", async (t) => {
  const info = t.mock.method(console, "info", () => {});
  const session = wp.wordPressForm(live, fakeSite).session!;
  const run = async (site: typeof live, method: string, path: string, body: unknown, status = 200) => {
    const req = { method, path, search: "", values: VALUES, contentType: JSON_TYPE, body: Buffer.from(JSON.stringify(body)) };
    const refusal = await wp.checkWordPressRequest(site, req, fakeSite);
    if (!refusal) session.onResult!(req, status);
    return refusal;
  };
  hits = [];
  const change = { title: "New title", content: { raw: "<p>Body</p>" }, excerpt: "Short", featured_media: 20, categories: [1, 2], tags: [], "add-on-category": [31], meta: { acme_compare: "yes" } };
  assert.equal(await run(live, "POST", "wp/v2/posts/5", change), null);
  assert.equal(await run(live, "PATCH", "wp/v2/add-ons/5", { content: "Refreshed" }, 502), null);
  assert.equal(await run(live, "PUT", "wp/v2/pages/5", { excerpt: "x" }), null);
  assert.deepEqual(hits.map((h) => `${h.path}${h.search}`), ["wp/v2/posts/5?context=edit&_fields=status", "wp/v2/add-ons/5?context=edit&_fields=status", "wp/v2/pages/5?context=edit&_fields=status"]);
  assert.deepEqual(info.mock.calls.map((c) => c.arguments[0]), [
    "[wordpress] live update acme POST wp/v2/posts/5 -> 200", "[wordpress] live update acme PATCH wp/v2/add-ons/5 -> 502", "[wordpress] live update acme PUT wp/v2/pages/5 -> 200",
  ], "after the site answered: method, path, post id and status; no body or credentials");
  assert.ok(!JSON.stringify(info.mock.calls).includes("New title") && !JSON.stringify(info.mock.calls).includes("abcd"));

  assert.match((await run(drafts, "POST", "wp/v2/posts/5", { title: "x" }))!, /is published; sessions can only change drafts/, "off by default");
  assert.equal(await run(live, "POST", "wp/v2/posts/7", { title: "Draft edit" }), null);
  assert.equal(info.mock.calls.length, 3, "refusals and draft edits aren't logged as live updates");

  // metaAllowlist: listed keys only on published posts; none when empty; the core-field guard wins; drafts unchanged.
  assert.match((await run(live, "POST", "wp/v2/posts/5", { meta: { _yoast_wpseo_redirect: "https://x" } }))!, /"_yoast_wpseo_redirect" isn't in Acme's metaAllowlist/);
  assert.match((await run(live, "POST", "wp/v2/posts/5", { meta: { acme_compare: "yes", other: 1 } }))!, /"other" isn't in Acme's metaAllowlist/);
  assert.match((await run(live, "POST", "wp/v2/posts/5", { meta: { status: "draft" } }))!, /meta key "status" isn't allowed through the session proxy/, "listed, but reserved");
  assert.match((await run(noMeta, "POST", "wp/v2/posts/5", { meta: { acme_compare: "yes" } }))!, /`meta` isn't one of them/);
  assert.match((await run(noMeta, "POST", "wp/v2/posts/5", { meta: {} }))!, /`meta` isn't one of them/);
  assert.equal(await run(noMeta, "POST", "wp/v2/posts/5", { title: "Fine" }), null);
  assert.equal(await run(noMeta, "POST", "wp/v2/posts/7", { meta: { anything: "x" } }), null, "drafts aren't limited by the allowlist");
});

test("no status change in either direction, no slug, password or visibility, also through nested params", async () => {
  const refused: Array<[string, string, unknown, RegExp]> = [
    // status, on published and draft posts alike
    ["POST", "wp/v2/posts/5", { status: "draft" }, /can't change a post's status/],
    ["POST", "wp/v2/posts/5", { status: "publish", title: "x" }, /can't change a post's status/],
    ["PATCH", "wp/v2/posts/5", { status: "trash" }, /can't change a post's status/],
    ["PUT", "wp/v2/posts/5", { status: "private" }, /can't change a post's status/],
    ["POST", "wp/v2/posts/7", { status: "publish" }, /can't change a post's status/],
    ["POST", "wp/v2/posts/7", { status: "future", date: "2030-01-01T00:00:00" }, /can't change a post's status/],
    ["POST", "wp/v2/posts/7", { status: "pending" }, /can't change a post's status/],
    ["POST", "wp/v2/posts", { title: "x", status: "publish" }, /only save drafts/],
    ["POST", "wp/v2/posts", { title: "x", status: { raw: "draft" } }, /only save drafts/],
    // fields a published post keeps
    ["POST", "wp/v2/posts/5", { slug: "new-slug" }, /`slug` isn't one of them/],
    ["POST", "wp/v2/posts/5", { password: "secret" }, /`password` isn't one of them/],
    ["POST", "wp/v2/posts/5", { sticky: true }, /`sticky` isn't one of them/],
    ["POST", "wp/v2/posts/5", { template: "x.php" }, /`template` isn't one of them/],
    ["POST", "wp/v2/posts/5", { comment_status: "closed" }, /`comment_status` isn't one of them/],
    ["POST", "wp/v2/posts/5", { parent: 3 }, /`parent` isn't one of them/],
    ["POST", "wp/v2/posts/5", { product_cat: [1] }, /`product_cat` isn't one of them/],
    ["POST", "wp/v2/posts/5", { id: 7, title: "x" }, /Leave `id` out/],
    ["POST", "wp/v2/posts/5", { _method: "DELETE" }, /field isn't allowed/],
    ["POST", "wp/v2/posts/5", { rest_route: "/wp/v2/users" }, /field isn't allowed/],
    // nested smuggling
    ["POST", "wp/v2/posts/5", { title: { raw: "x", status: "draft" } }, /`title` must be a string/],
    ["POST", "wp/v2/posts/5", { content: { raw: "x", author: 1 } }, /`content` must be a string/],
    ["POST", "wp/v2/posts/5", { excerpt: { rendered: "x" } }, /`excerpt` must be a string/],
    ["POST", "wp/v2/posts/5", { meta: { status: "draft" } }, /meta key "status"/],
    ["POST", "wp/v2/posts/5", { meta: { _post_author: 1 } }, /meta key "_post_author"/],
    ["POST", "wp/v2/posts/5", { meta: { post_name: "slug" } }, /meta key "post_name"/],
    ["POST", "wp/v2/posts/5", { meta: { Post_Status: "draft" } }, /meta key "Post_Status"/],
    ["POST", "wp/v2/posts/5", { meta: { _slug: "x" } }, /meta key "_slug"/],
    ["POST", "wp/v2/posts/5", { meta: [{ key: "status" }] }, /`meta` must be an object/],
    ["POST", "wp/v2/posts/5", { categories: ["1"] }, /list of term ids/],
    ["POST", "wp/v2/posts/5", { categories: "1,2" }, /list of term ids/],
    ["POST", "wp/v2/posts/5", { categories: [{ id: 1, status: "draft" }] }, /list of term ids/],
    ["POST", "wp/v2/posts/5", { featured_media: { id: 20 } }, /media id/],
    ["POST", "wp/v2/posts/5", { featured_media: "20" }, /media id/],
    // other states and places
    ["POST", "wp/v2/posts/8", { title: "x" }, /is scheduled; sessions can't change it/],
    ["POST", "wp/v2/posts/9", { title: "x" }, /is private; sessions can't change it/],
    ["POST", "wp/v2/posts/11", { title: "x" }, /is in the trash; sessions can't change it/],
    ["POST", "wp/v2/posts/404", { title: "x" }, /no posts item 404/],
    ["DELETE", "wp/v2/posts/5", undefined, /can't delete/],
    ["POST", "wp/v2/products/5", { title: "x" }, /can only draft posts, pages, add-ons/],
    ["POST", "wp/v2/users/12", { name: "x" }, /can only draft/],
    ["POST", "wp/v2/settings", { title: "x" }, /can only draft/],
    ["POST", "wp/v2/comments", { content: "x" }, /can only draft/],
    ["POST", "batch/v1", { requests: [] }, /core WordPress REST API/],
    ["POST", "wp/v2/posts/5/revisions", { title: "x" }, /isn't open/],
    ["POST", "wp/v2/posts/5/autosaves", { title: "x" }, /isn't open/],
  ];
  for (const [method, path, body, why] of refused) {
    const res = await check(live, method, path, body);
    assert.match(res ?? "(allowed)", why, `${method} ${path} ${JSON.stringify(body)}`);
  }
  assert.match((await check(live, "POST", "wp/v2/posts/5", { title: "x" }, { search: "?status=draft" }))!, /query string/);
  assert.match((await check(live, "POST", "wp/v2/posts/5", undefined, { raw: "title=x&status=draft", contentType: "application/x-www-form-urlencoded" }))!, /as JSON/);
});

test("drafts keep working as before (minus status changes on update)", async () => {
  assert.equal(await check(drafts, "POST", "wp/v2/posts", { title: "x", status: "pending" }), null);
  assert.equal(await check(drafts, "POST", "wp/v2/posts/7", { title: "x", slug: "x", date: "2030-01-01T00:00:00" }), null);
  assert.equal(await check(drafts, "POST", "wp/v2/media", undefined, { raw: "png", contentType: "image/png" }), null);
});

test("published posts: dates now or earlier only, in the site's time zone unless the date names one", async () => {
  const hour = 3_600_000;
  // A local time without an offset, as WordPress reads `date` on a UTC-5 site.
  const local = (ms: number) => new Date(ms - 5 * hour).toISOString().slice(0, 19);
  const gmt = (ms: number) => new Date(ms).toISOString().slice(0, 19);
  const now = Date.now();
  for (const body of [
    { date: "2020-01-01T09:00:00" }, { date: local(now - 60_000) }, { date_gmt: gmt(now - 60_000) },
    { date: "2020-01-01T09:00:00Z" }, { date: "2020-01-01 09:00:00+05:30" }, { date: "2020-01-01T09:00:00.123-05:00" },
    { date: "2020-01-01T09:00:00", date_gmt: "2020-01-01T14:00:00", title: "Refreshed" },
  ]) assert.equal(await check(live, "POST", "wp/v2/posts/5", body), null, JSON.stringify(body));

  for (const [body, why] of [
    [{ date: "2030-01-01T00:00:00" }, /future `date` would schedule it/],
    [{ date_gmt: "2030-01-01T00:00:00" }, /future `date_gmt` would schedule it/],
    // Two hours ahead in UTC but three hours behind on the site's clock: future for WordPress.
    [{ date: local(now + 2 * hour) }, /future `date`/],
    [{ date_gmt: gmt(now + 2 * hour) }, /future `date_gmt`/],
    [{ date: gmt(now - hour) + "-08:00" }, /future `date`/, ],
    [{ date: "2020-01-01T09:00:00", date_gmt: "2030-01-01T00:00:00" }, /future `date_gmt`/],
    [{ date: "2020-02-30T09:00:00" }, /must be a date like/],
    [{ date: "2020-01-01" }, /must be a date like/],
    [{ date: "next tuesday" }, /must be a date like/],
    [{ date: 1577869200 }, /must be a date like/],
    [{ date: null }, /must be a date like/],
  ] as Array<[unknown, RegExp]>) assert.match((await check(live, "POST", "wp/v2/posts/5", body)) ?? "(allowed)", why, JSON.stringify(body));

  // The site's time zone comes from the REST index, only when a `date` names no offset.
  hits = [];
  await check(live, "POST", "wp/v2/posts/5", { date_gmt: "2020-01-01T09:00:00" });
  assert.ok(!hits.some((h) => h.path === ""), "date_gmt needs no time zone");
  await check(live, "POST", "wp/v2/posts/5", { date: "2020-01-01T09:00:00" });
  assert.ok(hits.some((h) => h.path === "" && h.search === "?_fields=gmt_offset"));

  // Off on sites without updatePublished; drafts can still take any date.
  assert.match((await check(drafts, "POST", "wp/v2/posts/5", { date: "2020-01-01T09:00:00" }))!, /is published; sessions can only change drafts/);
  assert.equal(await check(live, "POST", "wp/v2/posts/7", { date: "2030-01-01T00:00:00" }), null);
});

test("author: only someone with published posts, on new posts, drafts and published posts", async () => {
  for (const [path, body] of [
    ["wp/v2/posts", { title: "x", author: 30 }], ["wp/v2/posts/7", { author: 31 }], ["wp/v2/posts/5", { author: 30, title: "x" }],
  ] as Array<[string, unknown]>) assert.equal(await check(live, "POST", path, body), null, `${path} ${JSON.stringify(body)}`);
  hits = [];
  await check(live, "POST", "wp/v2/posts/5", { author: 30 });
  assert.ok(hits.some((h) => h.path === "wp/v2/users" && h.search === "?include=30&has_published_posts=true&_fields=id"));

  for (const [path, body, why] of [
    ["wp/v2/posts", { title: "x", author: 99 }, /User 99 has no published posts on Acme/],
    ["wp/v2/posts/7", { author: 12 }, /User 12 has no published posts/],
    ["wp/v2/posts/5", { author: 99 }, /User 99 has no published posts/],
    ["wp/v2/posts/5", { author: "30" }, /`author` must be a WordPress user id/],
    ["wp/v2/posts/5", { author: 0 }, /`author` must be a WordPress user id/],
    ["wp/v2/posts/7", { author: [30] }, /`author` must be a WordPress user id/],
    ["wp/v2/posts", { author: "30&include=31" }, /`author` must be a WordPress user id/],
    ["wp/v2/media/20", { author: 30 }, /`author` isn't one of them/],
  ] as Array<[string, unknown, RegExp]>) assert.match((await check(live, "POST", path, body)) ?? "(allowed)", why, `${path} ${JSON.stringify(body)}`);
  assert.match((await check(drafts, "POST", "wp/v2/posts/5", { author: 30 }))!, /is published; sessions can only change drafts/);
});

test("users: only me, and the list of people with published posts in the view context", async () => {
  for (const search of [
    "?has_published_posts=true&_fields=id,name,slug",
    "?has_published_posts=post&search=Jane&per_page=50&page=1&include=30&order=asc&orderby=name",
    "?has_published_posts=true&context=view&orderby=id",
    "?has_published_posts=true&orderby=slug",
  ]) {
    assert.equal(await check(live, "GET", "wp/v2/users", undefined, { search }), null, search);
  }
  for (const search of ["", "?search=jane", "?has_published_posts=false", "?has_published_posts=0", "?has_published_posts=", "?has_published_posts=true&context=edit",
    "?has_published_posts=true&context=embed", "?has_published_posts=true&has_published_posts=false", "?roles=administrator",
    "?has_published_posts=true&context=view&context=edit", "?has_published_posts=true&context[]=edit", "?has_published_posts=true&has_published_posts[]=post"]) {
    assert.match((await check(live, "GET", "wp/v2/users", undefined, { search }))!, /their own WordPress user/, search);
  }
  for (const [search, why] of [
    ["?has_published_posts=true&search_columns=email", /`search_columns` isn't allowed/],
    ["?has_published_posts=true&search_columns[]=email", /`search_columns\[\]` isn't allowed/],
    ["?has_published_posts=true&roles=administrator", /`roles` isn't allowed/],
    ["?has_published_posts=true&roles[]=administrator", /`roles\[\]` isn't allowed/],
    ["?has_published_posts=true&orderby=email", /`orderby` may only be id, name, or slug/],
    ["?has_published_posts=true&orderby=registered_date", /`orderby` may only be id, name, or slug/],
    ["?has_published_posts=true&orderby=id&orderby=email", /`orderby` may only be id, name, or slug/],
    ["?has_published_posts=true&orderby[]=email", /`orderby\[\]` isn't allowed/],
  ] as Array<[string, RegExp]>) {
    assert.match((await check(live, "GET", "wp/v2/users", undefined, { search })) ?? "(allowed)", why, search);
  }
  assert.match((await check(live, "GET", "wp/v2/users/30", undefined, { search: "?has_published_posts=true" }))!, /their own WordPress user/);
});
