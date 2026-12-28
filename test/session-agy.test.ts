// Antigravity (agy) harness support: transcript parsing, herdr argv/composer/resume, live status, and saved session listing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { register } from "node:module";

register("../scripts/test-ts-loader.mjs", import.meta.url);
const { parseAgy, agyWanted, resolveSession, readTranscript, firstUserPrompt, sessionFileHead, lastContext, resumeIdFromFile, _resetCaches } = await import("../lib/sessions/transcript" + ".js");
const { prependOrchestratorContext } = await import("../lib/orchestrator/prompt" + ".ts");
const { classifyArgv, parseComposer, resumeArgs, argvSessionId, launchSpec } = await import("../lib/sessions/herdr" + ".js");
const { screenModel, parseLive, mergeBackgroundTasks } = await import("../lib/sessions/live-status" + ".js");
const { listSessionFiles, findSessionFile } = await import("../lib/sessions/saved" + ".ts");
const { summarize } = await import("../lib/sessions/watcher" + ".ts");
const { shellsPreview } = await import("../lib/inbox-state" + ".ts");
const { appMessageOf } = await import("../lib/sessions/app-messages" + ".ts");

const ts = "2026-11-25T16:10:49Z";
const uuid = "f7e78fcc-693f-49aa-b547-a7e3be125784";

test("parseAgy extracts USER_REQUEST, assistant text, and normalized tool calls", () => {
  const user = parseAgy({
    step_index: 0,
    type: "USER_INPUT",
    created_at: ts,
    content: "<USER_REQUEST>\nCheck starchart\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>",
  });
  assert.deepEqual(user, [{ item: { id: "u:0", role: "user", text: "Check starchart", ts } }]);

  const tools = parseAgy({
    step_index: 3,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: ts,
    tool_calls: [
      { name: "read_file", args: { Path: "\"/home/botley/foo.txt\"" } },
      { name: "run_command", args: { CommandLine: "\"ls -la\"", toolSummary: "\"List files\"" } },
      { name: "call_mcp_tool", args: { ServerName: "memory", ToolName: "recall_memory", Arguments: { query: "agy" } } },
    ],
  });
  assert.equal(tools.length, 3);
  assert.equal(tools[0].item.role, "tool");
  assert.equal(tools[0].item.tool.name, "read");
  assert.match(tools[0].item.tool.summary, /foo\.txt$/);
  assert.equal(tools[1].item.tool.name, "bash");
  assert.equal(tools[1].item.tool.summary, "List files");
  assert.equal(tools[1].item.tool.detail, "ls -la");
  assert.equal(tools[2].item.tool.name, "memory · recall_memory");
  assert.equal(tools[2].item.tool.summary, "agy");

  const reply = parseAgy({ step_index: 6, type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, content: "All set." });
  assert.deepEqual(reply, [{ item: { id: "a:6", role: "assistant", text: "All set.", ts } }]);

  assert.equal(agyWanted('{"step_index":4,"type":"GENERIC","content":"huge"}'), false);
  assert.equal(agyWanted('{"step_index":1,"type":"SYSTEM_MESSAGE","content":"hook"}'), true);
  assert.deepEqual(parseAgy({ step_index: 1, type: "SYSTEM_MESSAGE", content: "hook" }), []);
  assert.equal(agyWanted('{"step_index":0,"type":"USER_INPUT","content":"hi"}'), true);
  assert.equal(agyWanted('{"step_index":3,"type":"PLANNER_RESPONSE","content":"ok"}'), true);
  assert.equal(agyWanted('{"step_index":119,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","content":"# Resuming from a compaction"}'), true);
  assert.equal(agyWanted('{"step_index":120,"type":"GENERIC","content":"matched \\"CHECKPOINT\\" in log"}'), false);

  assert.deepEqual(
    parseAgy({ step_index: 119, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: ts, content: "# Resuming from a compaction\n..." }),
    [{ item: { id: "c:119", role: "system", text: "Conversation compacted", ts, compaction: { trigger: null, preTokens: null, postTokens: null } } }],
  );
  assert.deepEqual(parseAgy({ step_index: 119, source: "SYSTEM", type: "CHECKPOINT", status: "RUNNING", created_at: ts, content: "" }), []);
  assert.deepEqual(parseAgy({ step_index: 119, source: "SYSTEM", type: "CHECKPOINT", status: "ERROR", created_at: ts, content: "failed" }), []);
});

test("agy CHECKPOINT renders a compaction marker and resets lastContext until the next reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-compact-"));
  try {
    _resetCaches?.();
    const logDir = join(dir, "brain", uuid, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, "transcript.jsonl");
    const pre = JSON.stringify({ step_index: 117, type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, input_tokens: 2443, cache_read_tokens: 214808, output_tokens: 1025, content: "Before" });
    const cmd = JSON.stringify({ step_index: 118, type: "USER_INPUT", status: "DONE", created_at: ts, content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>" });
    const running = JSON.stringify({ step_index: 119, source: "SYSTEM", type: "CHECKPOINT", status: "RUNNING", created_at: ts, content: "" });
    const cp = JSON.stringify({ step_index: 119, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: ts, input_tokens: 219186, cache_read_tokens: 0, output_tokens: 4292, content: "# Resuming from a compaction\n\nSummary..." });

    // While compaction is still running, the pre-compaction context stays loaded and no divider shows yet.
    writeFileSync(logPath, [pre, cmd, running].join("\n") + "\n");
    assert.deepEqual(await lastContext("agy", logPath), { tokens: 218276, window: null });
    const mid = await readTranscript({ source: "agy", path: logPath }, { limit: 20 });
    assert.deepEqual(mid.items.map((i: { id: string; role: string; text: string }) => [i.id, i.role, i.text]), [
      ["a:117", "assistant", "Before"],
      ["u:118", "user", "/compact"],
    ]);

    // Once DONE, the divider appears and stale pre-compaction usage clears.
    writeFileSync(logPath, [pre, cmd, cp].join("\n") + "\n");
    const tr = await readTranscript({ source: "agy", path: logPath }, { limit: 20, after: mid.live_cursor });
    assert.deepEqual(tr.items.map((i: { id: string; role: string; text: string }) => [i.id, i.role, i.text]), [
      ["a:117", "assistant", "Before"],
      ["u:118", "user", "/compact"],
      ["c:119", "system", "Conversation compacted"],
    ]);
    assert.equal(await lastContext("agy", logPath), null);

    // Next turn after compaction supplies fresh post-compaction token usage.
    const post = JSON.stringify({ step_index: 120, type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, input_tokens: 26000, cache_read_tokens: 0, output_tokens: 500, content: "After" });
    appendFileSync(logPath, post + "\n");
    assert.deepEqual(await lastContext("agy", logPath), { tokens: 26500, window: null });
  } finally {
    _resetCaches?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSession, readTranscript, lastContext, and resumeIdFromFile work on agy brain logs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-test-"));
  try {
    const brain = join(dir, "brain");
    const logDir = join(brain, uuid, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, "transcript.jsonl");
    writeFileSync(logPath, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\nHello agy\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, type: "SYSTEM_MESSAGE", created_at: ts, content: "hook output" }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, input_tokens: 2000, cache_read_tokens: 18000, output_tokens: 400, tool_calls: [{ name: "run_command", args: { CommandLine: "echo hi", toolSummary: "Say hi" } }, { name: "run_command", args: { CommandLine: "false", toolSummary: "Fail cmd" } }] }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", created_at: ts, content: "hi" }),
      JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", created_at: ts, content: "Created At: 2026-11-25\nCommand exited with code 1.\n\nCommand output:\nboom" }),
      JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, input_tokens: 1000, cache_read_tokens: 21000, output_tokens: 500, content: "Done!" }),
    ].join("\n") + "\n");

    const resolved = await resolveSession(
      { agent: "agy", agent_session: { agent: "agy", kind: "id", value: uuid } },
      { agy: brain },
    );
    assert.equal(resolved?.source, "agy");
    assert.equal(resolved?.path, logPath);
    assert.equal(resumeIdFromFile(resolved), uuid);

    const tr = await readTranscript(resolved, { limit: 20 });
    assert.deepEqual(tr.items.map((i: { role: string; text: string; tool?: { status: string } }) => [i.role, i.text, i.tool?.status ?? null]), [
      ["user", "Hello agy", null],
      ["tool", "", "ok"],
      ["tool", "", "error"],
      ["assistant", "Done!", null],
    ]);

    const ctx = await lastContext("agy", logPath);
    assert.deepEqual(ctx, { tokens: 22500, window: null });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readTranscript shows transcript_full.jsonl text where transcript.jsonl cut a hole", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-test-"));
  try {
    _resetCaches?.();
    const logDir = join(dir, "brain", uuid, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const whole = "Local source: [index.html](file:///home/botley/projects/sample-app/index.html) and more";
    const line = (content: string) => JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, content }) + "\n";
    const shortPath = join(logDir, "transcript.jsonl");
    writeFileSync(shortPath, line("Local source: [index.html](file:///home/botley/pr<truncated 60 bytes> and more"));
    const tr = await readTranscript({ source: "agy", path: shortPath }, { limit: 20 });
    assert.match(tr.items[0].text, /<truncated/);

    _resetCaches?.();
    writeFileSync(join(logDir, "transcript_full.jsonl"), line(whole));
    const full = await readTranscript({ source: "agy", path: shortPath }, { limit: 20 });
    assert.equal(full.items[0].text, whole);

    // A full log that links out of the log dir is ignored.
    _resetCaches?.();
    const outside = join(dir, "outside.jsonl");
    writeFileSync(outside, line("from outside"));
    rmSync(join(logDir, "transcript_full.jsonl"));
    symlinkSync(outside, join(logDir, "transcript_full.jsonl"));
    const linked = await readTranscript({ source: "agy", path: shortPath }, { limit: 20 });
    assert.match(linked.items[0].text, /<truncated/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("herdr classifyArgv, launchSpec, resumeArgs, argvSessionId, and parseComposer support agy", () => {
  assert.deepEqual(classifyArgv(["agy", "--model", "gemini-4-neon-high"]), {
    harness: "agy",
    model: "gemini-4-neon-high",
    command: "agy --model gemini-4-neon-high",
  });
  assert.equal(argvSessionId(["agy", "--model", "gemini-4-neon-high", "--resume", uuid], "agy"), uuid);
  assert.equal(argvSessionId(["agy", "--conversation", uuid], "agy"), uuid);
  assert.equal(argvSessionId(["agy", "-r", uuid], "agy"), uuid);
  assert.deepEqual(resumeArgs("agy", uuid, ["--model", "gemini-4-neon-high"]), ["--model", "gemini-4-neon-high", "--resume", uuid]);

  const spec = launchSpec("agy", "gemini-4-neon-high", { skipPermissions: true });
  assert.equal(spec.kind, "agy");
  assert.deepEqual(spec.args, ["--model", "gemini-4-neon-high", "--dangerously-skip-permissions"]);

  const screen = [
    "● Ran command",
    "────────────────────────────────────────────────────────────────",
    "> hello draft",
    "────────────────────────────────────────────────────────────────",
    "  Press up to edit queued messages          Gemini 4 Neon · high",
  ];
  const comp = parseComposer(screen, "agy");
  assert.equal(comp?.draft, "hello draft");
  assert.deepEqual(comp?.region, { start: 1, end: 3 });
});

test("screenModel and parseLive parse agy footer model and spinner status", () => {
  const lines = [
    "● Called 1 MCP tool",
    "⣯  Running command... 12s",
    "────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────",
    "  Press up to edit queued messages          Gemini 4 Neon · high",
  ];
  assert.equal(screenModel(lines, "agy"), "gemini-4-neon-high");
  assert.equal(screenModel(["   Claude Opus 5.5 · high"], "agy"), "claude-opus-5-5-high");
  const live = parseLive(lines, { harness: "agy", agentStatus: "working", stop: 2 });
  assert.equal(live.state, "working");
  assert.equal(live.verb, "Running command");
  assert.equal(live.elapsed, "12s");
});

test("listSessionFiles and findSessionFile filter agy sessions by history.jsonl and fail closed when missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-saved-"));
  try {
    const brain = join(dir, "brain");
    const u1 = "11111111-1111-4111-8111-111111111111";
    const u2 = "22222222-2222-4222-8222-222222222222";
    for (const [id, prompt] of [[u1, "Work in home"], [u2, "Work elsewhere"]]) {
      const logDir = join(brain, id, ".system_generated", "logs");
      mkdirSync(logDir, { recursive: true });
      writeFileSync(join(logDir, "transcript.jsonl"), JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: ts, content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }) + "\n");
    }

    // Point default server's agy root at our temp brain dir for this test.
    const herdr = await import("../lib/sessions/herdr" + ".js");
    const def = herdr.herdrServer(null);
    const savedRoot = def.roots.agy;
    def.roots.agy = brain;
    try {
      // Missing history.jsonl must fail closed (list nothing, find nothing).
      assert.deepEqual(await listSessionFiles("agy", "/home/botley"), []);
      assert.equal(await findSessionFile("agy", "/home/botley", u1), null);

      // Valid + malformed lines in history.jsonl scope strictly to matching workspace.
      writeFileSync(join(dir, "history.jsonl"), [
        "{not json",
        JSON.stringify({ conversationId: u1, workspace: "/home/botley", display: "Work in home" }),
        JSON.stringify({ conversationId: u2, workspace: "/tmp/other", display: "Work elsewhere" }),
      ].join("\n") + "\n");

      const listed = await listSessionFiles("agy", "/home/botley");
      assert.deepEqual(listed.map((f: { id: string; prompt: string | null }) => [f.id, f.prompt]), [[u1, "Work in home"]]);
      const hit = await findSessionFile("agy", "/home/botley", u1);
      assert.equal(hit?.id, u1);
      const miss = await findSessionFile("agy", "/home/botley", u2);
      assert.equal(miss, null);

      // Remote server must fail closed (list nothing, find nothing).
      const prevRemote = def.remote;
      def.remote = { url: "http://127.0.0.1:7717" };
      try {
        assert.deepEqual(await listSessionFiles("agy", "/home/botley"), []);
        assert.equal(await findSessionFile("agy", "/home/botley", u1), null);
      } finally {
        def.remote = prevRemote;
      }
    } finally {
      def.roots.agy = savedRoot;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a grown in-place rewrite is reread in file order; a pure append is not a reset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-rewrite-"));
  const log = join(dir, "transcript.jsonl");
  const line = (o: unknown) => JSON.stringify(o) + "\n";
  const reply = { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, content: "Done!" };
  const user = { step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-11-25T16:10:40Z", content: "<USER_REQUEST>\nSteer\n</USER_REQUEST>" };
  const later = { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-25T16:11:00Z", content: "Next" };
  try {
    writeFileSync(log, line(reply));
    _resetCaches();
    const first = await readTranscript({ source: "agy", path: log }, { limit: 20 });
    assert.equal(first.items.at(-1)?.text, "Done!");
    assert.equal(first.reset, undefined);

    writeFileSync(log, line(user) + line(reply));
    const second = await readTranscript({ source: "agy", path: log }, { limit: 20, after: first.live_cursor });
    assert.equal(second.reset, true);
    assert.equal(second.reset_reason, "rewrite");
    assert.deepEqual(second.items.map((i: { role: string; text: string }) => [i.role, i.text]), [
      ["user", "Steer"],
      ["assistant", "Done!"],
    ]);

    appendFileSync(log, line(later));
    const third = await readTranscript({ source: "agy", path: log }, { limit: 20, after: second.live_cursor });
    assert.equal(third.reset, undefined);
    assert.deepEqual(third.items.map((i: { role: string; text: string }) => [i.role, i.text]), [["assistant", "Next"]]);
  } finally {
    _resetCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseComposer and parseLive detect agy background tasks, footer count, working detail, and steps", () => {
  // Idle/done pane waiting on a background task strip below the composer (e.g. PR review council).
  const idleWithTask = [
    "  PR review council round 1 is running now.",
    "─────────────────────────────────────────────────────────────────────────────────────────────",
    "> draft reply",
    "─────────────────────────────────────────────────────────────────────────────────────────────",
    "  ● [10:11:57] mkdir -p /home/botley/.gemini/antigravity-cli/brain/3fe19923... running",
    "─────────────────────────────────────────────────────────────────────────────────────────────",
    "? for shortcuts                                     Gemini 4 Neon · high · 1 task(s) · /tasks",
  ];
  const comp = parseComposer(idleWithTask, "agy");
  assert.equal(comp?.draft, "draft reply");
  assert.deepEqual(comp?.region, { start: 1, end: 3 });

  const liveIdle = parseLive(idleWithTask, {
    harness: "agy",
    agentStatus: "done",
    stop: comp?.region.start ?? null,
    composerEnd: comp?.region.end ?? null,
  });
  assert.equal(liveIdle.state, "done");
  assert.equal(liveIdle.shells, 1);
  assert.deepEqual(liveIdle.tasks, [
    { label: "mkdir -p /home/botley/.gemini/antigravity-cli/brain/3fe19923...", started_at: "10:11:57", status: "running" },
  ]);

  // Working pane with Running detail, braille spinner, ⎿ checklist, AND a background task strip.
  const workingWithSteps = [
    "● Running (node /home/botley/skills/pr-check/scripts/run.mjs) (ctrl+o to expand)",
    "⣷  4/5 steps · Running command... 6s",
    "  ⎿  ✓ Inspect repos, tests, and PR workflow",
    "     ✓ Run test suites",
    "     ● Open PRs and run review council babysit",
    "     ○ Report back",
    "─────────────────────────────────────────────────────────────────────────────────────────────",
    ">",
    "─────────────────────────────────────────────────────────────────────────────────────────────",
    "  ● [10:14:28] node /home/botley/skills/pr-check/scripts/run.mjs ... running",
    "─────────────────────────────────────────────────────────────────────────────────────────────",
    "esc to cancel                                       Gemini 4 Neon · high · 1 task(s) · /tasks",
  ];
  const comp2 = parseComposer(workingWithSteps, "agy");
  assert.deepEqual(comp2?.region, { start: 6, end: 8 });
  const liveWorking = parseLive(workingWithSteps, {
    harness: "agy",
    agentStatus: "working",
    stop: comp2?.region.start ?? null,
    composerEnd: comp2?.region.end ?? null,
  });
  assert.equal(liveWorking.state, "working");
  assert.equal(liveWorking.verb, "4/5 steps · Running command");
  assert.equal(liveWorking.elapsed, "6s");
  assert.equal(liveWorking.detail, "node /home/botley/skills/pr-check/scripts/run.mjs");
  assert.equal(liveWorking.shells, 1);
  assert.deepEqual(liveWorking.steps, [
    { status: "done", title: "Inspect repos, tests, and PR workflow" },
    { status: "done", title: "Run test suites" },
    { status: "in_progress", title: "Open PRs and run review council babysit" },
    { status: "pending", title: "Report back" },
  ]);

  // Footer-only task count still marks shells when task rows aren't visible.
  const footerOnly = [
    "────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────",
    "? for shortcuts                Gemini 4 Neon · high · 2 task(s) · /tasks",
  ];
  const liveFooter = parseLive(footerOnly, { harness: "agy", agentStatus: "idle", stop: 0, composerEnd: 2 });
  assert.equal(liveFooter.shells, 2);

  // Completed task row with no footer task count does not keep shells > 0.
  const finishedTask = [
    "────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────",
    "  ✓ [10:11:57] echo done done",
    "────────────────────────────────────────────────────────────────",
    "? for shortcuts                Gemini 4 Neon · high",
  ];
  assert.equal(parseLive(finishedTask, { harness: "agy", agentStatus: "done", stop: 0, composerEnd: 2 }).shells, 0);

  // An unpaired bottom rule does not cause parseComposer to scan up into a markdown blockquote.
  const unpairedRuleWithBlockquote = [
    "────────────────────────────────────────────────────────────────",
    "> quoted markdown text",
    "────────────────────────────────────────────────────────────────",
    "Regular assistant output",
    "────────────────────────────────────────────────────────────────",
    "? for shortcuts                Gemini 4 Neon · high",
  ];
  assert.equal(parseComposer(unpairedRuleWithBlockquote, "agy"), null);

  // Task strip with "… 2 more" overflow line still steps cleanly to the composer above it.
  const overflowTaskStrip = [
    "────────────────────────────────────────────────────────────────",
    "> keep typing",
    "────────────────────────────────────────────────────────────────",
    "  ● [10:11:57] task one running",
    "  … 2 more",
    "────────────────────────────────────────────────────────────────",
    "? for shortcuts                Gemini 4 Neon · high · 3 task(s) · /tasks",
  ];
  const compOverflow = parseComposer(overflowTaskStrip, "agy");
  assert.equal(compOverflow?.draft, "keep typing");
  assert.deepEqual(compOverflow?.region, { start: 0, end: 2 });
});

test("parseAgy and readTranscript track background task lifecycle and summarize agy workflow tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-bg-"));
  const log = join(dir, "transcript.jsonl");
  const line = (o: unknown) => JSON.stringify(o) + "\n";
  const pad = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n";
  const stepsCall = {
    step_index: 10,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: ts,
    tool_calls: [
      {
        name: "update_steps",
        args: { steps: JSON.stringify([{ status: "done", title: "Read code" }, { status: "in_progress", title: "Run council" }]) },
      },
      {
        name: "run_command",
        args: { CommandLine: "\"node /home/botley/skills/pr-check/scripts/run.mjs --pr-url https://example.com/1\"", toolSummary: "\"Run PR review check round 1\"" },
      },
    ],
  };
  const runningResult = {
    step_index: 12,
    type: "GENERIC",
    status: "RUNNING",
    created_at: ts,
    content: `Created At: 2026-11-28T10:05:36-05:00\nTool is running as a background task with task id: ${uuid}/task-12\nTask Description: node /home/botley/skills/pr-check/scripts/run.mjs`,
  };
  const interimReply = {
    step_index: 13,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: ts,
    content: "Round 1 of the review council is running now.",
  };
  const stillRunning = {
    step_index: 14,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: ts,
    content: `${pad}[Message] timestamp=2026-11-28T15:08:00Z sender=${uuid}/task-12 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 180s: node run.mjs`,
  };
  const completedMsg = {
    step_index: 15,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: ts,
    content: `${pad}[Message] timestamp=2026-11-28T15:11:05Z sender=${uuid}/task-12 priority=MESSAGE_PRIORITY_HIGH content=Task id "${uuid}/task-12" finished with result:\nCommand exited with code 0.\n\nAll good`,
  };
  try {
    _resetCaches();
    writeFileSync(log, line(stepsCall) + line(runningResult) + line(interimReply));
    const first = await readTranscript({ source: "agy", path: log }, { limit: 20, inProgress: false });
    const stepTool = first.items.find((i: { id: string }) => i.id === "t:11");
    const cmdTool = first.items.find((i: { id: string }) => i.id === "t:12");
    assert.equal(stepTool?.tool?.name, "steps");
    assert.equal(stepTool?.tool?.summary, "1/2 · Run council");
    assert.equal(cmdTool?.tool?.status, "running", "background GENERIC RUNNING keeps tool status running even when turn is idle");

    // Pairing live screen task strip with running tool yields the human-readable summary + full command.
    const merged = mergeBackgroundTasks(
      [{ label: "node /home/botley/skills/pr-check/scripts/run.mjs...", started_at: "10:05:36", status: "running" }],
      [{ id: cmdTool.id, name: cmdTool.tool.name, summary: cmdTool.tool.summary, detail: cmdTool.tool.detail }],
    );
    assert.deepEqual(merged, [{
      key: "t:12",
      title: "Run PR review check round 1",
      command: "node /home/botley/skills/pr-check/scripts/run.mjs --pr-url https://example.com/1",
      startedAt: "10:05:36",
      status: "running",
    }]);

    // Incremental poll picks up the still-running notice and completion, flipping t:12 from running → ok.
    appendFileSync(log, line(stillRunning) + line(completedMsg));
    const next = await readTranscript({ source: "agy", path: log }, { limit: 20, after: first.live_cursor });
    assert.equal(next.items.find((i: { id: string }) => i.id === "t:12")?.tool?.status, "ok");
    assert.match(next.items.find((i: { id: string }) => i.id === "s:14")?.text || "", /still running after 180s/);
    assert.equal(next.items.find((i: { id: string }) => i.id === "s:15")?.text, "Background task completed");

    // Non-zero exit code flips tool to error and reports exit code.
    const failDone = parseAgy({
      step_index: 20,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: ts,
      content: `${pad}[Message] timestamp=2026-11-28T15:12:00Z sender=${uuid}/task-19 priority=MESSAGE_PRIORITY_HIGH content=Task id "${uuid}/task-19" finished with result:\nCommand exited with code 2.\nboom`,
    });
    assert.equal(failDone[0]?.result?.id, "t:19");
    assert.equal(failDone[0]?.result?.status, "error");
    assert.equal(failDone[1]?.item?.text, "Background task failed (exit 2)");

    // Canceled task flips tool to error (not ok) and emits a canceled system divider.
    const canceledDone = parseAgy({
      step_index: 22,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: ts,
      content: `${pad}[Message] timestamp=2026-11-28T15:13:00Z sender=${uuid}/task-21 priority=MESSAGE_PRIORITY_LOW content=Task id "${uuid}/task-21" was canceled with result:\n`,
    });
    assert.equal(canceledDone[0]?.result?.id, "t:21");
    assert.equal(canceledDone[0]?.result?.status, "error");
    assert.equal(canceledDone[0]?.result?.error, "Canceled");
    assert.equal(canceledDone[1]?.item?.text, "Background task canceled");

    // Foreground GENERIC RUNNING without the background-task marker never strands a tool as running.
    const fgLog = join(dir, "fg.jsonl");
    writeFileSync(fgLog, [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, tool_calls: [{ name: "run_command", args: { CommandLine: "\"echo hi\"", toolSummary: "\"Say hi\"" } }] },
      { step_index: 1, type: "GENERIC", status: "RUNNING", created_at: ts, content: "Created At: 2026-11-28T10:00:00-05:00\n" },
      { step_index: 1, type: "GENERIC", status: "DONE", created_at: ts, content: "Command exited with code 0.\nhi" },
    ].map(line).join(""));
    _resetCaches();
    const fg = await readTranscript({ source: "agy", path: fgLog }, { limit: 20, inProgress: false });
    assert.equal(fg.items.find((i: { id: string }) => i.id === "t:1")?.tool?.status, "ok");

    // Verbatim real-log shape (extra metadata fields before content pushing the message past byte 400).
    const realLog = join(dir, "real-shape.jsonl");
    const realConv = "71ebaacc-ef36-4291-81ea-ca4ec133d124";
    const realLines = [
      `{"step_index":8,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T15:10:23Z","model":"gemini-4-neon-high","input_tokens":8075,"cache_read_tokens":21141,"output_tokens":806,"tool_calls":[{"name":"run_command","args":{"CommandLine":"\\"git pull\\"","toolSummary":"\\"Pull latest repos\\""}}]}`,
      `{"step_index":9,"source":"MODEL","type":"GENERIC","status":"RUNNING","created_at":"2026-11-28T15:10:30Z","metadata":"${"x".repeat(320)}","content":"Created At: 2026-11-28T10:10:30-05:00\\nTool is running as a background task with task id: ${realConv}/task-9\\nTask Description: git pull"}`,
      `{"step_index":46,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","created_at":"2026-11-28T15:11:57Z","metadata":"${"y".repeat(320)}","content":"The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\\n\\n<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-28T15:11:54Z sender=${realConv}/task-9 priority=MESSAGE_PRIORITY_HIGH content=Task id \\"${realConv}/task-9\\" finished with result:\\nCommand exited with code 0.\\n"}`,
    ];
    writeFileSync(realLog, realLines.slice(0, 2).join("\n") + "\n");
    _resetCaches();
    const realRunning = await readTranscript({ source: "agy", path: realLog }, { limit: 20, inProgress: false });
    assert.equal(realRunning.items.find((i: { id: string }) => i.id === "t:9")?.tool?.status, "running");
    appendFileSync(realLog, realLines[2] + "\n");
    const realDone = await readTranscript({ source: "agy", path: realLog }, { limit: 20, after: realRunning.live_cursor });
    assert.equal(realDone.items.find((i: { id: string }) => i.id === "t:9")?.tool?.status, "ok");
    assert.equal(realDone.items.find((i: { id: string }) => i.id === "s:46")?.text, "Background task completed");

    // mergeBackgroundTasks never falls back to a foreground tool when allowToolFallback is false or commands don't match.
    assert.deepEqual(mergeBackgroundTasks([], [{ id: "fg1", name: "read", summary: "foo.ts" }], { allowToolFallback: false }), []);
    assert.deepEqual(
      mergeBackgroundTasks(
        [{ label: "node /home/botley/skills/pr-check/scripts/run.mjs...", started_at: "10:05:36", status: "running" }],
        [{ id: "fg2", name: "read", summary: "unrelated.ts", detail: "/home/botley/unrelated.ts" }],
        { allowToolFallback: false },
      ),
      [{
        key: "task:0:10:05:36",
        title: "node /home/botley/skills/pr-check/scripts/run.mjs...",
        command: null,
        startedAt: "10:05:36",
        status: "running",
      }],
    );
  } finally {
    _resetCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("watcher summarize and shellsPreview carry agy background tasks into working inbox state", () => {
  const sum = summarize({
    pane_id: "wX:p7",
    agent_status: "done",
    live: {
      shells: 1,
      tasks: [
        { label: "node run.mjs", started_at: "10:11:57", status: "running" },
        { label: "old cmd", started_at: "10:01:00", status: "done" },
      ],
    },
  });
  assert.equal(sum.shells, 1);
  assert.deepEqual(sum.tasks, [{ label: "node run.mjs", started_at: "10:11:57", status: "running" }]);
  assert.equal(shellsPreview(1, "agy", "node run.mjs"), "Running in background · node run.mjs");
  assert.equal(shellsPreview(2, "agy"), "Waiting on 2 background tasks");
  assert.equal(shellsPreview(1), "Waiting on 1 shell");
});

test("agy transcript reading, firstUserPrompt, and sessionFileHead strip turn-1 decision briefings and sender tags", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-launch-ctx-"));
  try {
    _resetCaches();
    const logDir = join(dir, "brain", uuid, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, "transcript.jsonl");
    const flattened = prependOrchestratorContext("[From Alex Rivera] Check the dossiers", { threadId: "t-agy-1", decisions: true })
      .replace(/\s*[\r\n]+\s*/g, " ")
      .trim();
    const step0 = {
      step_index: 0,
      type: "USER_INPUT",
      created_at: ts,
      content: `<USER_REQUEST>\n${flattened}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>`,
    };
    const step1 = {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: ts,
      content: "Checking now.",
    };
    writeFileSync(logPath, [JSON.stringify(step0), JSON.stringify(step1)].join("\n") + "\n");

    const transcript = await readTranscript({ source: "agy", path: logPath }, { limit: 20 });
    assert.equal(transcript.items[0]?.role, "user");
    assert.equal(transcript.items[0]?.text, "Check the dossiers");
    assert.equal(transcript.items[0]?.from, "Alex Rivera");

    assert.equal(await firstUserPrompt({ source: "agy", path: logPath }), "Check the dossiers");
    const head = await sessionFileHead({ source: "agy", path: logPath });
    assert.equal(head?.prompt, "Check the dossiers");
  } finally {
    _resetCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agy readTranscript splits coalesced USER_INPUT lines and preserves appMessageOf card folding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-coalesced-"));
  try {
    _resetCaches();
    const logDir = join(dir, "brain", uuid, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, "transcript.jsonl");
    const step668 = {
      step_index: 668,
      type: "USER_INPUT",
      created_at: ts,
      content: [
        "<USER_REQUEST>",
        "[From Alex Parker] [Decision #6 done] Rotate Botley's API token and verify permissions: user says it's done. Verify.",
        "[From Alex Parker] We probably need \"Botley stop\" from anyone stopping you.",
        "</USER_REQUEST>",
      ].join("\n"),
    };
    writeFileSync(logPath, JSON.stringify(step668) + "\n");

    const transcript = await readTranscript({ source: "agy", path: logPath }, { limit: 20 });
    assert.equal(transcript.items.length, 2);
    assert.deepEqual(
      transcript.items.map((it: { id: string; text: string; from?: string }) => ({ id: it.id, text: it.text, from: it.from })),
      [
        {
          id: "u:668",
          text: "[Decision #6 done] Rotate Botley's API token and verify permissions: user says it's done. Verify.",
          from: "Alex Parker",
        },
        {
          id: "u:668:1",
          text: "We probably need \"Botley stop\" from anyone stopping you.",
          from: "Alex Parker",
        },
      ],
    );
    assert.deepEqual(appMessageOf(transcript.items[0].text, "user", transcript.items[0].from ?? null), {
      kinds: ["card"],
      label: "Card #6 done",
    });
    assert.equal(appMessageOf(transcript.items[1].text, "user", transcript.items[1].from ?? null), null);

    // Merged turns exceeding MAX_TEXT (16000) must split before clipping so trailing sends survive.
    const longStep = {
      step_index: 669,
      type: "USER_INPUT",
      created_at: ts,
      content: `<USER_REQUEST>\n!ls -la\n[From Alex Parker] ${"a".repeat(17_000)}\n[From Alex Parker] trailing send\n</USER_REQUEST>`,
    };
    appendFileSync(logPath, JSON.stringify(longStep) + "\n");
    _resetCaches();
    const afterLong = await readTranscript({ source: "agy", path: logPath }, { limit: 20 });
    const longParts = afterLong.items.filter((it: { id: string }) => it.id === "u:669" || it.id.startsWith("u:669:"));
    assert.equal(longParts.length, 3);
    assert.deepEqual([longParts[0].text, longParts[0].from], ["!ls -la", undefined]);
    assert.equal(longParts[1].text.length, 16_000);
    assert.deepEqual([longParts[2].text, longParts[2].from], ["trailing send", "Alex Parker"]);
  } finally {
    _resetCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sessionFileHead flags Antigravity subagent logs without marking normal user sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-subagent-head-"));
  try {
    _resetCaches();
    // Standard subagent transcript: SYSTEM_SDK + SYSTEM [Message] + PLANNER_RESPONSE (no USER_INPUT).
    const subDir = join(dir, "brain", uuid, ".system_generated", "logs");
    mkdirSync(subDir, { recursive: true });
    const subPath = join(subDir, "transcript.jsonl");
    writeFileSync(subPath, [
      JSON.stringify({ step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", status: "DONE", created_at: ts, content: "=== Context Mode: work ===" }),
      JSON.stringify({ step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: ts, content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-13T15:09:18Z sender=parent-uuid\nRun audit\n</SYSTEM_MESSAGE>" }),
      JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, content: "Auditing..." }),
    ].join("\n") + "\n");
    const subHead = await sessionFileHead({ source: "agy", path: subPath });
    assert.equal(subHead?.subagent, true);
    assert.equal(subHead?.prompt, null);

    // Subagent whose step 1 [Message] starts past the 16KB first chunk, and also exceeds 512KB (truncatedLine fallback).
    const bigUuid = "11111111-2222-4333-8444-555555555555";
    const bigDir = join(dir, "brain", bigUuid, ".system_generated", "logs");
    mkdirSync(bigDir, { recursive: true });
    const bigPath = join(bigDir, "transcript.jsonl");
    writeFileSync(bigPath, [
      JSON.stringify({ step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", status: "DONE", created_at: ts, content: "x".repeat(20_000) }),
      JSON.stringify({ step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: ts, content: `[Message] timestamp=2026-12-13T15:09:18Z sender=parent-uuid\n${"y".repeat(600_000)}` }),
    ].join("\n") + "\n");
    const bigHead = await sessionFileHead({ source: "agy", path: bigPath });
    assert.equal(bigHead?.subagent, true);
    assert.equal(bigHead?.prompt, null);

    // Normal user conversation starting with a slash command followed by a subagent callback [Message] is NOT a subagent.
    const userUuid = "22222222-3333-4444-8555-666666666666";
    const userDir = join(dir, "brain", userUuid, ".system_generated", "logs");
    mkdirSync(userDir, { recursive: true });
    const userPath = join(userDir, "transcript.jsonl");
    writeFileSync(userPath, [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: ts, content: "<USER_REQUEST>\n/chat\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: ts, content: "[Message] timestamp=2026-12-13T15:15:00Z sender=child-uuid\nSubagent result" }),
      JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, content: "Got it." }),
    ].join("\n") + "\n");
    const userHead = await sessionFileHead({ source: "agy", path: userPath });
    assert.equal(userHead?.subagent, false);
  } finally {
    _resetCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});
