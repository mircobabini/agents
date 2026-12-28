---
author: Stranger Agents
date: 2026-05-26
tags: [agents, tool-calling, evals]
status: working-note
---

# Tool-Call Evals

Stranger Agents has a small CLI eval harness for running the same chat scenarios across
models and storing the raw UI stream output for later inspection.

The current eval is a smoke test. It catches request failures, streamed errors,
duration regressions, and obvious final-answer issues. It does not yet
automatically classify "bad tool call, model self-retried, final answer worked"
cases.

## Scripts

Run the 10-scenario model eval:

```bash
source ~/.env
export STRANGER_AGENTS_URL=https://agents.example.com
export STRANGER_AGENTS_API_KEY=fg_your_key_here
node scripts/run-tool-call-eval.mjs \
  --url "$STRANGER_AGENTS_URL" \
  --models claude-opus-4-7,openai/gpt-5.4,deepseek/deepseek-v4-pro,moonshotai/kimi-k2.6
```

Results are appended to:

```text
data/tool-call-eval-results.jsonl
```

Each row includes:

- `model`
- `scenarioId`
- `threadId`
- `ok`
- `status`
- `text`
- `raw`
- `streamErrors`
- `durationMs`

Quick summary:

```bash
node - <<'NODE'
const fs = require("fs");
const rows = fs.readFileSync("data/tool-call-eval-results.jsonl", "utf8")
  .trim().split("\n").map(JSON.parse);
for (const model of [...new Set(rows.map((r) => r.model))]) {
  const rs = rows.filter((r) => r.model === model);
  const ok = rs.filter((r) => r.ok).length;
  const avg = rs.reduce((sum, r) => sum + r.durationMs, 0) / rs.length / 1000;
  console.log(`${model}: ${ok}/${rs.length} ok, avg ${avg.toFixed(1)}s`);
}
NODE
```

Check chat/tool errors:

```bash
sudo journalctl -u stranger-agents --since "30 minutes ago" --no-pager \
  | rg "InvalidTool|ToolCall|streamText error|ui stream error"
```

## 2026-05-26 Baseline

First clean smoke-test run:

| Model | Result | Avg Duration |
|---|---:|---:|
| `claude-opus-4-7` | 10/10 ok | 16.4s |
| `openai/gpt-5.4` | 10/10 ok | 9.2s |
| `deepseek/deepseek-v4-pro` | 10/10 ok | 42.1s |
| `moonshotai/kimi-k2.6` | 10/10 ok | 39.9s |

Harness issues found while setting this up:

- `/api/chat` only accepted browser-cookie auth; evals using API keys got 401s.
  Fixed by switching the route to unified `getApiSession(request)` auth.
- `claude-opus-4-7` rejected `temperature`. Fixed by omitting temperature for
  Anthropic models.
- The eval runner initially treated HTTP 200 streams with `error` chunks as ok.
  Fixed by tracking `streamErrors`.

## Next Metrics

To optimize for "gets it right the first time", the next version should parse
the UI stream into metrics:

- first tool call valid or invalid
- number of tool calls per scenario
- number of tool outputs with `error`
- number of model self-retries after a tool error
- final task success score

That would separate:

- `clean_success`: correct first call, no tool error
- `self_recovered`: tool failed, model retried and eventually succeeded
- `failed`: no successful completion
