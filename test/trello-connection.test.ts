// Trello in sessions (plugins/trello session access through the connection proxy), against a fake Trello.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "trello-connection-"));
process.env.DATA_DIR = tmp;
process.env.STRANGER_AGENTS_FEATURES = "sessions,sessions.connections";
process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
process.env.PORT = "3999";
const STAMP = "s".repeat(48);
process.env.STRANGER_AGENTS_LOOPBACK_STAMP = STAMP;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const trello = await import("../plugins/trello/index" + ".ts");
const conn = await import("../lib/sessions/connection-proxy" + ".ts");
const { getDb } = await import("../lib/db" + ".ts");
const { setUserPluginSecret } = await import("../lib/secrets" + ".ts");
const proxyRoute = await import("../app/api/connection-proxy/[key]/[...path]/route" + ".ts");

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; rmSync(tmp, { recursive: true, force: true }); });

const db = getDb();
for (const [id, email] of [[1, "pat@acme.test"], [2, "sam@acme.test"]] as const) {
  db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'member')").run(id, email, email.split("@")[0]);
}
trello.default.register();

type Call = { url: string; method: string; auth: string | null };
let calls: Call[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  calls.push({ url: String(input), method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization") });
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const CARD = "a1b2c3d4";
const BOARD = "5f0e1d2c3b4a596877665544";

function caller(key: string) {
  return (method: string, rest: string, search = "", body?: string, contentType = "application/json") => {
    const req = new Request(`http://127.0.0.1:3999/api/connection-proxy/${key}/trello/${rest}${search}`, {
      method,
      headers: { "x-agents-loopback": STAMP, "content-type": contentType },
      body,
    });
    return (proxyRoute as Record<string, (r: Request, c: unknown) => Promise<Response>>)[method](req, { params: Promise.resolve({ key, path: ["trello", ...rest.split("/")] }) });
  };
}

test("sessions: the person's own Trello key and token go out, never into the pane", async () => {
  setUserPluginSecret(1, "trello", "credentials", { apiKey: "pat-api-key", token: "pat-token" });
  const env = conn.connectionProxyEnv("t1", 1, { local: true, isolated: true, interactive: true });
  assert.ok(env.AGENTS_TRELLO_API?.endsWith("/trello"));
  assert.ok(!Object.values(env).join(" ").includes("pat-"), "no credentials in the env");
  const call = caller(env.AGENTS_TRELLO_API.split("/")[5]);

  calls = [];
  assert.equal((await call("GET", `cards/${CARD}`, "?fields=name")).status, 200);
  assert.equal((await call("GET", `boards/${BOARD}/lists`)).status, 200);
  assert.equal((await call("POST", `cards/${CARD}/actions/comments`, "?text=hi")).status, 200);
  assert.equal((await call("PUT", `cards/${CARD}`, "", JSON.stringify({ idList: BOARD }))).status, 200);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    `GET https://api.trello.com/1/cards/${CARD}?fields=name`,
    `GET https://api.trello.com/1/boards/${BOARD}/lists`,
    `POST https://api.trello.com/1/cards/${CARD}/actions/comments?text=hi`,
    `PUT https://api.trello.com/1/cards/${CARD}`,
  ]);
  assert.ok(calls.every((c) => c.auth === 'OAuth oauth_consumer_key="pat-api-key", oauth_token="pat-token"'));
});

test("sessions: deletes, other endpoints and query credentials are refused before Trello sees them", async () => {
  const env = conn.connectionProxyEnv("t1", 1, { local: true, isolated: true, interactive: true });
  const call = caller(env.AGENTS_TRELLO_API.split("/")[5]);
  calls = [];
  assert.equal((await call("DELETE", `cards/${CARD}`)).status, 403);
  assert.equal((await call("GET", "members/someone/boards")).status, 403);
  assert.equal((await call("POST", `boards/${BOARD}/lists`)).status, 403);
  assert.equal((await call("GET", "tokens/abc")).status, 403);
  assert.equal((await call("GET", `cards/${CARD}`, "?key=other&token=other")).status, 403);
  assert.equal(calls.length, 0);
});

test("sessions: checklist items can be ticked and unticked, nothing else about them changed", async () => {
  const env = conn.connectionProxyEnv("t1", 1, { local: true, isolated: true, interactive: true });
  const call = caller(env.AGENTS_TRELLO_API.split("/")[5]);
  const item = `cards/${CARD}/checkItem/${BOARD}`;
  calls = [];
  assert.equal((await call("PUT", item, "?state=complete")).status, 200);
  assert.equal((await call("PUT", item, "", JSON.stringify({ state: "incomplete" }))).status, 200);
  assert.equal((await call("PUT", item, "", "state=complete", "application/x-www-form-urlencoded")).status, 200);
  assert.equal(calls.length, 3);
  calls = [];
  assert.equal((await call("PUT", item, "?name=Renamed")).status, 403);
  assert.equal((await call("PUT", item, "?state=complete&pos=top")).status, 403);
  assert.equal((await call("PUT", item, "", JSON.stringify({ state: "complete", idChecklist: BOARD }))).status, 403);
  assert.equal((await call("PUT", item, "?state=complete", JSON.stringify({ state: "complete" }))).status, 403);
  assert.equal((await call("PUT", item, "", "state=complete&name=x", "application/x-www-form-urlencoded")).status, 403);
  assert.equal((await call("DELETE", item)).status, 403);
  assert.equal(calls.length, 0);
});

test("sessions: custom field values can be set on cards, but not cleared, and the fields themselves can't change", async () => {
  const env = conn.connectionProxyEnv("t1", 1, { local: true, isolated: true, interactive: true });
  const call = caller(env.AGENTS_TRELLO_API.split("/")[5]);
  const item = `cards/${CARD}/customField/${BOARD}/item`;
  calls = [];
  assert.equal((await call("GET", `boards/${BOARD}/customFields`)).status, 200);
  assert.equal((await call("PUT", item, "", JSON.stringify({ value: { text: "https://acme.test/post/" } }))).status, 200);
  assert.equal((await call("PUT", item, "", JSON.stringify({ value: { checked: "true" } }))).status, 200);
  assert.equal((await call("PUT", item, "", JSON.stringify({ idValue: BOARD }))).status, 200);
  assert.equal(calls.length, 4);
  calls = [];
  for (const body of [{ value: "" }, { idValue: "" }, { value: { text: "" } }, { value: {} }, { value: { text: "a", number: "1" } }, { value: { other: "a" } }, { value: { text: "a" }, idValue: BOARD }, []]) {
    assert.equal((await call("PUT", item, "", JSON.stringify(body))).status, 403, JSON.stringify(body));
  }
  assert.equal((await call("PUT", item, "?value=x", JSON.stringify({ value: { text: "a" } }))).status, 403);
  assert.equal((await call("PUT", item, "", "value=x", "application/x-www-form-urlencoded")).status, 403);
  assert.equal((await call("PUT", item)).status, 403);
  assert.equal((await call("DELETE", item)).status, 403);
  assert.equal((await call("POST", "customFields", "", JSON.stringify({ name: "x" }))).status, 403);
  assert.equal((await call("PUT", `customFields/${BOARD}`, "", JSON.stringify({ name: "x" }))).status, 403);
  assert.equal((await call("POST", `boards/${BOARD}/customFields`)).status, 403);
  assert.equal(calls.length, 0);
});

test("sessions: someone without saved Trello values gets no one else's", async () => {
  const env = conn.connectionProxyEnv("t2", 2, { local: true, isolated: true, interactive: true });
  calls = [];
  const res = await caller(env.AGENTS_TRELLO_API.split("/")[5])("GET", `cards/${CARD}`);
  assert.notEqual(res.status, 200);
  assert.equal(calls.length, 0);
});

test("check rules", () => {
  const ok = (method: string, path: string, search = "") => trello.checkTrelloSessionRequest({ method, path, search }) === null;
  assert.ok(ok("GET", "members/me/boards"));
  assert.ok(ok("GET", `cards/${CARD}/attachments/${BOARD}/download/icon.png`));
  assert.ok(ok("POST", "cards"));
  assert.ok(ok("POST", `checklists/${BOARD}/checkItems`));
  assert.ok(!ok("PUT", `boards/${BOARD}`));
  const item = (search: string, body?: string, contentType = "application/json") =>
    trello.checkTrelloSessionRequest({ method: "PUT", path: `cards/${CARD}/checkItem/${BOARD}`, search, contentType, body: body === undefined ? null : Buffer.from(body) }) === null;
  assert.ok(item("?state=complete"));
  assert.ok(item("?state=incomplete"));
  assert.ok(item("", '{"state":"complete"}'));
  assert.ok(item("", "state=incomplete", "application/x-www-form-urlencoded; charset=utf-8"));
  assert.ok(!item(""));
  assert.ok(!item("?state=done"));
  assert.ok(!item("?state=complete&state=incomplete"));
  assert.ok(!item("?name=x"));
  assert.ok(!item("?pos=bottom"));
  assert.ok(!item("?idChecklist=abcdefgh"));
  assert.ok(!item("", '{"state":"complete","name":"x"}'));
  assert.ok(!item("", '{"state":true}'));
  assert.ok(!item("", '["state"]'));
  assert.ok(!item("", "not json"));
  assert.ok(!item("", "state=complete", "text/plain"));
  assert.ok(!ok("PUT", `cards/${CARD}/checklist/${BOARD}/checkItem/${BOARD}`, "?state=complete"));
  assert.ok(!ok("POST", `cards/${CARD}/checkItem/${BOARD}`, "?state=complete"));
  assert.ok(!ok("POST", `cards/${CARD}/attachments`, "?token=x"));
});
