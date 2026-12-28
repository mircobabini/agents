import test, { after, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadDeploymentConfig } from "../src/config/load-config.js";
import { cleanGuardUrl, evaluateUrlGuard, validateUrlGuardsConfig } from "../src/runtime/url-guards.js";
import { buildTools, evaluateUrlGuard as evaluateUrlGuardFromTools } from "../src/runtime/tools.js";

const root = mkdtempSync(join(tmpdir(), "url-guards-config-"));
const savedEnv = { ...process.env };
after(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  process.env.STRANGER_AGENTS_GATEWAY_CONFIG_DIR = root;
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

let count = 0;
function makeDeployment(base, overlay) {
  const id = `guards-${count += 1}`;
  mkdirSync(join(root, id));
  writeFileSync(join(root, id, "deployment.yaml"), base);
  if (overlay !== undefined) writeFileSync(join(root, id, "deployment.local.yaml"), overlay);
  return id;
}

const HELPDESK_GUARD = {
  match: "^https?://(www\\.)?support\\.example\\.com/conversation/",
  tools: ["ticket_get_conversation"],
  label: "Helpdesk conversation",
  when_unavailable: "block",
  reason: "login-gated; web_fetch returns the login page",
};

const GITHUB_GUARD = {
  match: "^https?://github\\.com/[^/]+/[^/]+/(issues|pull)/",
  tool: "github_read",
  label: "GitHub issue/PR",
  when_unavailable: "fetch",
  reason: "uses authenticated GitHub API",
};

// --- Config validation ---

test("loadDeploymentConfig accepts valid tools.url_guards with tools list or singular tool", () => {
  const id = makeDeployment([
    "deployment:",
    "  id: acme",
    "tools:",
    "  url_guards:",
    "    - match: '^https?://(www\\.)?support\\.example\\.com/conversation/'",
    "      tools: [ticket_get_conversation]",
    "      label: Helpdesk conversation",
    "      when_unavailable: block",
    "      reason: 'login-gated; web_fetch returns the login page'",
    "    - match: '^https?://github\\.com/'",
    "      tool: github_read",
    "      when_unavailable: fetch",
    "",
  ].join("\n"));

  const config = loadDeploymentConfig(id);
  assert.equal(config.tools.url_guards.length, 2);
  assert.equal(config.tools.url_guards[1].tool, "github_read");
});

test("validateUrlGuardsConfig rejects non-array, bad regex, missing tools, and invalid when_unavailable", () => {
  assert.doesNotThrow(() => validateUrlGuardsConfig({}));
  assert.doesNotThrow(() => validateUrlGuardsConfig({ tools: { url_guards: null } }));

  assert.throws(
    () => validateUrlGuardsConfig({ tools: { url_guards: "nope" } }),
    /must be a list/,
  );
  assert.throws(
    () => validateUrlGuardsConfig({ tools: { url_guards: ["not-an-object"] } }),
    /must be a mapping/,
  );
  assert.throws(
    () => validateUrlGuardsConfig({ tools: { url_guards: [{ match: "", tools: ["a"] }] } }),
    /\.match is required/,
  );
  assert.throws(
    () => validateUrlGuardsConfig({ tools: { url_guards: [{ match: "[unclosed", tools: ["a"] }] } }),
    /not a valid regex/,
  );
  assert.throws(
    () => validateUrlGuardsConfig({ tools: { url_guards: [{ match: "^https://x" }] } }),
    /must define a non-empty `tools` list or `tool` string/,
  );
  assert.throws(
    () => validateUrlGuardsConfig({ tools: { url_guards: [{ match: "^https://x", tools: [] }] } }),
    /\.tools must be a non-empty list/,
  );
  assert.throws(
    () => validateUrlGuardsConfig({ tools: { url_guards: [{ match: "^https://x", tools: [""] }] } }),
    /\.tools entries must be non-empty strings/,
  );
  assert.throws(
    () => validateUrlGuardsConfig({ tools: { url_guards: [{ match: "^https://x", tool: "  " }] } }),
    /\.tool must be a non-empty string/,
  );
  assert.throws(
    () => validateUrlGuardsConfig({ tools: { url_guards: [{ match: "^https://x", tool: "a", label: 123 }] } }),
    /\.label must be a string/,
  );
  assert.throws(
    () => validateUrlGuardsConfig({ tools: { url_guards: [{ match: "^https://x", tool: "a", reason: {} }] } }),
    /\.reason must be a string/,
  );
  assert.throws(
    () => validateUrlGuardsConfig({ tools: { url_guards: [{ match: "^https://x", tool: "a", when_unavailable: "skip" }] } }),
    /when_unavailable must be "block" or "fetch"/,
  );
});

test("loadDeploymentConfig fails fast on bad tools.url_guards and names overlay files", () => {
  const id = makeDeployment(
    "deployment:\n  id: acme\n",
    "tools:\n  url_guards:\n    - match: '([unclosed'\n      tool: ticket_get_conversation\n",
  );
  assert.throws(
    () => loadDeploymentConfig(id),
    (err) => /Invalid tools\.url_guards config/.test(err.message)
      && /deployment\.yaml \+ .*deployment\.local\.yaml/.test(err.message)
      && /not a valid regex/.test(err.message),
  );
});

// --- Pure evaluateUrlGuard & cleanGuardUrl ---

test("evaluateUrlGuard is exported from both url-guards.js and tools.js", () => {
  assert.equal(evaluateUrlGuardFromTools, evaluateUrlGuard);
});

test("cleanGuardUrl strips Slack angle brackets, pipe labels, trailing %3E / >, and whitespace", () => {
  const expected = "https://support.example.com/conversation/104201";
  assert.equal(cleanGuardUrl(`  ${expected}  `), expected);
  assert.equal(cleanGuardUrl(`<${expected}>`), expected);
  assert.equal(cleanGuardUrl(`<${expected}|Conversation 104201>`), expected);
  assert.equal(cleanGuardUrl(`${expected}%3E`), expected);
  assert.equal(cleanGuardUrl(`${expected}%3e`), expected);
  assert.equal(cleanGuardUrl(`${expected}>`), expected);
  assert.equal(cleanGuardUrl(`<${expected}%3E|label>`), expected);
});

test("evaluateUrlGuard matches clean, Slack-wrapped, and normalized URLs case-insensitively", () => {
  const allowed = new Set(["ticket_get_conversation"]);
  const variants = [
    "https://support.example.com/conversation/104201",
    "<https://support.example.com/conversation/104201>",
    "<https://support.example.com/conversation/104201|Conversation 104201>",
    "https://support.example.com/conversation/104201%3E",
    "HTTPS://SUPPORT.EXAMPLE.COM/CONVERSATION/104201",
    "https://support.example.com:443/conversation/104201",
    "https://support.example.com/x/../conversation/104201",
  ];

  for (const raw of variants) {
    const res = evaluateUrlGuard(raw, [HELPDESK_GUARD], allowed);
    assert.ok(res?.blocked, `expected match for ${raw}`);
    assert.equal(res.available, true);
    assert.deepEqual(res.tools, ["ticket_get_conversation"]);
    assert.equal(res.label, "Helpdesk conversation");
    assert.ok(!res.message.includes("%3E") && !res.message.includes("|Conversation"), `cleaned URL in message: ${res.message}`);
    assert.match(res.message, /Call ticket_get_conversation with url=https?:\/\/support\.example\.com/i);
    assert.match(res.message, /\(login-gated; web_fetch returns the login page\)/);
  }
});

test("evaluateUrlGuard does not match anchored guard against query parameter URL", () => {
  const allowed = new Set(["ticket_get_conversation"]);
  const res = evaluateUrlGuard(
    "https://example.com/redirect?next=https://support.example.com/conversation/104201",
    [HELPDESK_GUARD],
    allowed,
  );
  assert.equal(res, null);
});

test("evaluateUrlGuard handles available, unavailable+block, unavailable+fetch, and multi-tool subsets", () => {
  const multiGuard = {
    match: "^https?://internal\\.example\\.com/",
    tools: ["tool_a", "tool_b"],
    label: "internal doc",
  };

  // Both tools available
  const both = evaluateUrlGuard("https://internal.example.com/1", [multiGuard], new Set(["tool_a", "tool_b"]));
  assert.equal(both.blocked, true);
  assert.equal(both.available, true);
  assert.deepEqual(both.tools, ["tool_a", "tool_b"]);
  assert.match(both.message, /Call tool_a or tool_b with url=https:\/\/internal\.example\.com\/1 instead\./);

  // Only one tool available
  const one = evaluateUrlGuard("https://internal.example.com/1", [multiGuard], new Set(["tool_b"]));
  assert.equal(one.available, true);
  assert.deepEqual(one.tools, ["tool_b"]);
  assert.match(one.message, /Call tool_b with url=https:\/\/internal\.example\.com\/1 instead\./);

  // Unavailable + default block
  const blocked = evaluateUrlGuard(
    "https://support.example.com/conversation/104201",
    [HELPDESK_GUARD],
    new Set(["web_fetch"]),
  );
  assert.deepEqual(blocked, {
    blocked: true,
    available: false,
    tools: ["ticket_get_conversation"],
    label: "Helpdesk conversation",
    message: "This Helpdesk conversation needs a login you don't have in this conversation. Tell the user you can't open it from here. Don't guess at its contents or retry with another fetch tool.",
  });

  // Unavailable + when_unavailable: "fetch" returns null (permit normal fetch)
  const allowFetch = evaluateUrlGuard(
    "https://github.com/strangerstudios/agents/pull/534",
    [GITHUB_GUARD],
    new Set(["web_fetch"]),
  );
  assert.equal(allowFetch, null);

  // Available singular `tool: "github_read"` blocks web_fetch and redirects
  const redirectGh = evaluateUrlGuard(
    "https://github.com/strangerstudios/agents/pull/534",
    [GITHUB_GUARD],
    new Set(["web_fetch", "github_read"]),
  );
  assert.equal(redirectGh.blocked, true);
  assert.equal(redirectGh.available, true);
  assert.deepEqual(redirectGh.tools, ["github_read"]);
  assert.match(redirectGh.message, /Call github_read with url=https:\/\/github\.com\/strangerstudios\/agents\/pull\/534 instead/);
});

// --- web_fetch integration & api.checkUrlGuard lazy post-ACL resolution ---

function buildGuardedTools({ urlGuards, aclAllow, aclDeny = [], plugins = [] }) {
  return buildTools({
    context: { platform: "slack", workspace: "test" },
    profile: { can_use_tools: true },
    deployment: {
      deployment: { id: "test" },
      memory: {},
      tools: { url_guards: urlGuards },
      __toolPlugins: plugins,
    },
    acl: { tools: { enabled: true, allow: aclAllow, deny: aclDeny } },
    onToolEvent: async () => {},
  });
}

test("web_fetch blocks guarded URL before network call and returns plain message without UNTRUSTED fence", async (t) => {
  const originalFetch = global.fetch;
  let fetchCalled = false;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async () => {
    fetchCalled = true;
    return new Response("should not be fetched", { status: 200, headers: { "content-type": "text/plain" } });
  };

  const helpdeskPlugin = {
    name: "helpdesk",
    factory: ({ tool, z }) => ({
      ticket_get_conversation: tool({
        description: "Get Helpdesk conversation",
        inputSchema: z.object({ url: z.string() }),
        execute: async () => "ok",
      }),
    }),
  };

  const tools = buildGuardedTools({
    urlGuards: [HELPDESK_GUARD],
    aclAllow: ["web_fetch", "ticket_get_conversation"],
    plugins: [helpdeskPlugin],
  });

  assert.ok(!tools.web_fetch.description.includes("tap_read_url"), "stale tap_read_url reference removed");
  assert.match(tools.web_fetch.description, /authenticated/i, "description notes authenticated tools");

  const out = await tools.web_fetch.execute({
    url: "https://support.example.com/conversation/104201%3E",
  });
  assert.equal(fetchCalled, false, "network fetch must not be called when guarded");
  assert.ok(!out.includes("UNTRUSTED WEB CONTENT"), "guard message must not be wrapped in UNTRUSTED fence");
  assert.match(out, /Call ticket_get_conversation with url=https:\/\/support\.example\.com\/conversation\/104201 instead/);
});

test("web_fetch falls through to network when when_unavailable is fetch and tool is disallowed", async (t) => {
  const originalFetch = global.fetch;
  let fetchCalled = false;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async () => {
    fetchCalled = true;
    return new Response("public issue page", { status: 200, headers: { "content-type": "text/plain" } });
  };

  const tools = buildGuardedTools({
    urlGuards: [{
      match: "^https?://93\\.184\\.216\\.34/public/",
      tool: "github_read",
      label: "GitHub page",
      when_unavailable: "fetch",
    }],
    aclAllow: ["web_fetch"],
  });

  const out = await tools.web_fetch.execute({ url: "https://93.184.216.34/public/1" });
  assert.equal(fetchCalled, true);
  assert.ok(out.includes("UNTRUSTED WEB CONTENT"));
  assert.ok(out.includes("public issue page"));
});

test("api.checkUrlGuard lazily reads the final post-ACL merged tool set", async () => {
  const feedsPlugin = {
    name: "feeds",
    factory: ({ tool, z, checkUrlGuard }) => ({
      read_url: tool({
        description: "Read a web URL",
        inputSchema: z.object({ url: z.string() }),
        execute: async ({ url }) => {
          const guard = checkUrlGuard?.(url);
          if (guard?.blocked) return guard.message;
          return `fetched:${url}`;
        },
      }),
    }),
  };

  const helpdeskPlugin = {
    name: "helpdesk",
    factory: ({ tool, z }) => ({
      ticket_get_conversation: tool({
        description: "Get Helpdesk conversation",
        inputSchema: z.object({ url: z.string() }),
        execute: async () => "ok",
      }),
    }),
  };

  // 1. Both plugins loaded and allowed -> read_url sees ticket_get_conversation as available
  const allowedTools = buildGuardedTools({
    urlGuards: [HELPDESK_GUARD],
    aclAllow: ["read_url", "ticket_get_conversation"],
    plugins: [feedsPlugin, helpdeskPlugin],
  });
  const resAllowed = await allowedTools.read_url.execute({
    url: "<https://support.example.com/conversation/104201|Conversation 104201>",
  });
  assert.match(resAllowed, /Call ticket_get_conversation with url=https:\/\/support\.example\.com\/conversation\/104201 instead/);

  // 2. Plugin loaded, but denied by ACL -> read_url sees it as unavailable and blocks
  const deniedTools = buildGuardedTools({
    urlGuards: [HELPDESK_GUARD],
    aclAllow: ["*"],
    aclDeny: ["ticket_get_conversation"],
    plugins: [feedsPlugin, helpdeskPlugin],
  });
  const resDenied = await deniedTools.read_url.execute({
    url: "https://support.example.com/conversation/104201",
  });
  assert.match(resDenied, /needs a login you don't have in this conversation/);

  // 3. ACL allows "*", but helpdesk plugin is not loaded at all -> unavailable (not in merged tool set)
  const missingPluginTools = buildGuardedTools({
    urlGuards: [HELPDESK_GUARD],
    aclAllow: ["*"],
    plugins: [feedsPlugin],
  });
  const resMissing = await missingPluginTools.read_url.execute({
    url: "https://support.example.com/conversation/104201",
  });
  assert.match(resMissing, /needs a login you don't have in this conversation/);

  // 4. when_unavailable: "fetch" when tool is denied -> read_url proceeds
  const fetchFallbackTools = buildGuardedTools({
    urlGuards: [GITHUB_GUARD],
    aclAllow: ["read_url"],
    plugins: [feedsPlugin],
  });
  const resFallback = await fetchFallbackTools.read_url.execute({
    url: "https://github.com/strangerstudios/agents/pull/534",
  });
  assert.equal(resFallback, "fetched:https://github.com/strangerstudios/agents/pull/534");
});
