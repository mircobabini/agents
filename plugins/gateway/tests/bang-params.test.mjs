import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseSkillParams,
  isBangCommand,
  stripCodeMarkup,
  coerceSkillParams,
} from "../src/runtime/skills/bang-commands.js";

test("plain KEY=value parses", () => {
  assert.deepEqual(
    parseSkillParams("URL=https://example.com TOPIC=spam"),
    { URL: "https://example.com", TOPIC: "spam" },
  );
});

test("Slack bold artifacts around = still parse (URL*=*value)", () => {
  // Exact shape from Casey's message, Acme #marketing 2026-06-09.
  assert.deepEqual(
    parseSkillParams("URL*=*<https://www.example.com/some-post/>"),
    { URL: "<https://www.example.com/some-post/>" },
  );
  assert.deepEqual(parseSkillParams("*URL=*value"), { URL: "value" });
});

test("asterisks inside values survive", () => {
  assert.deepEqual(parseSkillParams("QUERY=foo*bar"), { QUERY: "foo*bar" });
});

test("backtick-wrapped bang command is still detected", () => {
  // Exact shape from Morgan's message, Acme #ask-botley 2026-08-04.
  const raw = "`!skill run pr-review URL`<http://github.com/strangerstudios/agents/pull/151|github.com/strangerstudios/agents/pull/151>";
  assert.equal(isBangCommand(raw), true);
  assert.equal(
    stripCodeMarkup(raw),
    "!skill run pr-review URL <http://github.com/strangerstudios/agents/pull/151|github.com/strangerstudios/agents/pull/151>",
  );
});

test("code-fenced bang command is still detected", () => {
  assert.equal(isBangCommand("```!skill run pr-review URL=<https://github.com/o/r/pull/1>```"), true);
});

test("pr-review coercion rescues mangled URL param and normalizes http", () => {
  // "URL" token without "=" lands positionally in the URL slot; the real
  // link must win, and http:// upgrades to https://.
  const argsStr = "URL <http://github.com/strangerstudios/agents/pull/151|github.com/strangerstudios/agents/pull/151>";
  assert.deepEqual(coerceSkillParams("pr-review", argsStr, ["URL", "REPO", "PR"]), {
    URL: "https://github.com/strangerstudios/agents/pull/151",
    REPO: "strangerstudios/agents",
    PR: "151",
  });
});

test("clean pr-review command still parses exactly", () => {
  assert.deepEqual(
    coerceSkillParams("pr-review", "URL=<https://github.com/example-org/example-repo/pull/101> REPO=example-org/example-repo PR=101", ["URL", "REPO", "PR"]),
    {
      URL: "https://github.com/example-org/example-repo/pull/101",
      REPO: "example-org/example-repo",
      PR: "101",
    },
  );
});

test("'Sent using Claude' footer is stripped before parsing", () => {
  // Jordan's Acme Slack message, 2026-11-19: footer glued onto the SLUGS value.
  const expected = "!skill run acme-license-release SLUGS=acme-user-pages";
  for (const raw of [
    // Exact event.text (Slack context block id mcp_attribution_footer).
    "!skill run acme-license-release SLUGS=acme-user-pages *Sent using* Claude",
    "!skill run acme-license-release SLUGS=acme-user-pagesSent using Claude",
    "!skill run acme-license-release SLUGS=acme-user-pages\n\nSent using Claude",
    "!skill run acme-license-release SLUGS=acme-user-pages\n_Sent using <https://claude.ai|Claude>_",
    "`!skill run acme-license-release SLUGS=acme-user-pages *Sent using* Claude`",
  ]) {
    assert.equal(stripCodeMarkup(raw), expected);
  }
  assert.deepEqual(
    parseSkillParams(stripCodeMarkup("!skill run x SLUGS=acme-user-pages\nSent using Claude").replace(/^!skill run x /, "")),
    { SLUGS: "acme-user-pages" },
  );
});

test("footer stripping leaves look-alike user text alone", () => {
  for (const raw of [
    "!skill run draft-post TOPIC=messages sent with Claude",
    "!skill run x NOTE=Resent via ChatGPT",
    "!skill run x NOTE=sent using claude",
    "!skill run x NOTE=Sent using Claude>",
    "!skill run x NOTE=Sent using Claude for drafts",
  ]) {
    assert.equal(stripCodeMarkup(raw), raw);
  }
});

test("a value ending in the exact footer phrase is cut (accepted trade-off for glued footers)", () => {
  assert.equal(stripCodeMarkup("!skill run x NOTE=Sent using Claude"), "!skill run x NOTE=");
});

test("footer regex stays fast on pathological input", () => {
  for (const raw of [" ".repeat(40000) + "Sent ", "*".repeat(50000) + " Sent using", "!skill " + "_ ".repeat(20000)]) {
    const start = process.hrtime.bigint();
    stripCodeMarkup(raw);
    assert.ok(Number(process.hrtime.bigint() - start) / 1e6 < 50);
  }
});
