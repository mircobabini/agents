import assert from "node:assert/strict";
import test from "node:test";

import { lookupUser } from "../src/platforms/slack/helpers.js";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";
import { buildRuntimeContext, resolveTemplate } from "../src/runtime/skills/runner.js";
import {
  buildRecentCalendarLine,
  buildTemporalContextBlock,
  getTemporalContext,
  resolveTimeZone,
} from "../src/runtime/time-context.js";

test("requester timezone wins over deployment default and observes DST", () => {
  const temporal = getTemporalContext({
    context: { timeZone: "America/New_York" },
    config: { time: { default_timezone: "Europe/Rome" } },
    now: "2026-07-28T16:30:00.000Z",
  });

  assert.equal(temporal.timeZone, "America/New_York");
  assert.equal(temporal.source, "requester");
  assert.equal(temporal.localIso, "2026-07-28T12:30:00-04:00");
  assert.equal(temporal.utcIso, "2026-07-28T16:30:00.000Z");
});

test("deployment timezone is used when requester timezone is absent or invalid", () => {
  assert.deepEqual(
    resolveTimeZone({
      context: { timeZone: "not/a-zone" },
      config: { time: { default_timezone: "Europe/Rome" } },
    }),
    { timeZone: "Europe/Rome", source: "deployment-default" },
  );

  const temporal = getTemporalContext({
    config: { time: { default_timezone: "Europe/Rome" } },
    now: "2026-12-28T16:30:00.000Z",
  });
  assert.equal(temporal.localIso, "2026-12-28T17:30:00+01:00");
});

test("UTC is the safe final fallback", () => {
  const temporal = getTemporalContext({
    config: { time: { default_timezone: "invalid" } },
    now: "2026-07-28T16:30:00.000Z",
  });

  assert.equal(temporal.timeZone, "UTC");
  assert.equal(temporal.source, "utc-fallback");
  assert.equal(temporal.localIso, "2026-07-28T16:30:00Z");
});

test("temporal prompt anchors relative language in historical records", () => {
  const block = buildTemporalContextBlock({
    context: { timeZone: "Europe/Rome" },
    now: "2026-07-28T16:30:00.000Z",
  });

  assert.match(block, /Current time for this conversation/);
  assert.match(block, /2026-07-28T18:30:00\+02:00/);
  assert.match(block, /anchor them to that source record's timestamp first/);
  assert.match(block, /Do not present an old "tomorrow" as tomorrow/);
  assert.match(block, /absolute ISO format \(YYYY-MM-DD\)/);
  assert.match(block, /Do not add a weekday unless it is present in the source or has been deterministically calculated/);
});

test("ordinary turns and background skills receive the same temporal rules", () => {
  const config = {
    identity: { assistant_name: "Test Agent" },
    time: { default_timezone: "Europe/Rome" },
    history: { enabled: false },
  };
  const context = {
    platform: "slack",
    userName: "Test User",
    permissionLevel: "admin",
    timeZone: "America/New_York",
  };
  const prompt = buildSystemPromptParts({
    config,
    context,
    profile: {},
    memories: [],
    acl: {},
  }).dynamic;
  const skillPrompt = buildRuntimeContext("test-skill", {}, {
    deployment: config,
    timeZone: context.timeZone,
  });

  for (const value of [prompt, skillPrompt]) {
    assert.match(value, /## Temporal Context/);
    assert.match(value, /America\/New_York/);
    assert.match(value, /historical message, ticket, action, email, or log/);
  }
});

test("Slack user lookup exposes the IANA timezone", async () => {
  const user = await lookupUser({
    users: {
      info: async () => ({
        user: {
          id: "U_TEST",
          real_name: "Test User",
          tz: "Europe/Rome",
          tz_label: "Central European Summer Time",
          tz_offset: 7200,
          profile: { email: "test@example.com" },
        },
      }),
    },
  }, "U_TEST");

  assert.equal(user.timeZone, "Europe/Rome");
  assert.equal(user.timeZoneOffset, 7200);
  assert.equal(user.timeZoneLabel, "Central European Summer Time");
});

test("skill date placeholders follow the requester timezone across the UTC day boundary", () => {
  // 02:00Z on 2026-07-29 is still 22:00 on 2026-07-28 in New York.
  const body = "today={{TODAY}} yesterday={{YESTERDAY}} month={{MONTH}} ts={{TIMESTAMP}}";
  const local = resolveTemplate(body, {}, {
    timeZone: "America/New_York",
    deployment: { time: { default_timezone: "Europe/Rome" } },
    now: new Date("2026-07-29T02:00:00.000Z"),
  });
  assert.equal(local, "today=2026-07-28 yesterday=2026-07-27 month=2026-07 ts=2026-07-29T02:00:00.000Z");

  // Month rollover in local time: 2026-08-01T02:00Z is 2026-07-31 in New York.
  const rollover = resolveTemplate("{{TODAY}} {{YESTERDAY}} {{MONTH}}", {}, {
    timeZone: "America/New_York",
    now: new Date("2026-08-01T02:00:00.000Z"),
  });
  assert.equal(rollover, "2026-07-31 2026-07-30 2026-07");

  // No requester zone: deployment default applies.
  const fallback = resolveTemplate("{{TODAY}}", {}, {
    deployment: { time: { default_timezone: "Asia/Tokyo" } },
    now: new Date("2026-07-28T20:00:00.000Z"),
  });
  assert.equal(fallback, "2026-07-29");
});

test("buildRecentCalendarLine lists a week back through two weeks ahead with weekdays", () => {
  const line = buildRecentCalendarLine({ context: { timeZone: "America/New_York" }, now: new Date("2026-10-26T21:02:00Z") });
  assert.match(line, /^- Calendar \(computed, authoritative\): Monday 2026-10-19;/);
  assert.match(line, /Friday 2026-10-23; Saturday 2026-10-24; Sunday 2026-10-25; Monday 2026-10-26 \(today\); Tuesday 2026-10-27;/);
  // A future options expiry is covered.
  assert.match(line, /Friday 2026-11-06;/);
  assert.match(line, /Monday 2026-11-09$/);
  assert.equal(line.split(";").length, 22);
});

test("buildRecentCalendarLine uses the local date across a DST change", () => {
  const line = buildRecentCalendarLine({ context: { timeZone: "America/New_York" }, now: new Date("2026-11-02T04:30:00Z") });
  assert.match(line, /Saturday 2026-10-31; Sunday 2026-11-01 \(today\); Monday 2026-11-02;/);
  assert.equal(line.split(";").length, 22);
});
