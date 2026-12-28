#!/usr/bin/env node
// Minimal herdr stand-in for session tests: state in $FAKE_HERDR_STATE, every call appended to $FAKE_HERDR_LOG.
// With $FAKE_HERDR_BY_SOCKET set, each server socket has its own state (<socket>.json) and log (<socket>.log).
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const bySocket = !!process.env.FAKE_HERDR_BY_SOCKET;
const file = bySocket ? `${process.env.HERDR_SOCKET_PATH}.json` : process.env.FAKE_HERDR_STATE;
const args = process.argv.slice(2);
appendFileSync(bySocket ? `${process.env.HERDR_SOCKET_PATH}.log` : process.env.FAKE_HERDR_LOG, `${JSON.stringify(args)}\n`);
const st = JSON.parse(readFileSync(file, "utf8"));
const out = (result) => { process.stdout.write(`${JSON.stringify({ result })}\n`); };
const save = () => writeFileSync(file, JSON.stringify(st));
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const counts = () => { for (const t of st.tabs) t.pane_count = st.panes.filter((p) => p.tab_id === t.tab_id).length; };
const next = (prefix) => `${prefix}${++st.seq}`;
const [a, b] = args;

if (st.fail?.includes(`${a} ${b}`)) { process.stderr.write("forced failure\n"); process.exit(1); }
if (a === "api" && b === "snapshot") { counts(); out({ snapshot: st }); process.exit(0); }
if (a === "workspace" && b === "create") {
  const ws = { workspace_id: next("w"), label: flag("--label"), number: st.workspaces.length + 1 };
  const tab = { tab_id: `${ws.workspace_id}:${next("t")}`, label: "shell", workspace_id: ws.workspace_id };
  const pane = { pane_id: `${ws.workspace_id}:${next("p")}`, workspace_id: ws.workspace_id, tab_id: tab.tab_id, agent: null, agent_status: "unknown", cwd: flag("--cwd"), terminal_id: next("term_"), revision: 0 };
  st.workspaces.push(ws); st.tabs.push(tab); st.panes.push(pane); save();
  out({ workspace: ws, tab, root_pane: pane });
  process.exit(0);
}
if (a === "workspace" && b === "rename") { st.workspaces.find((w) => w.workspace_id === args[2]).label = args[3]; save(); out({}); process.exit(0); }
if (a === "pane" && b === "move") {
  const pane = st.panes.find((p) => p.pane_id === args[2]);
  const ws = flag("--workspace");
  const tab = { tab_id: `${ws}:${next("t")}`, label: flag("--label"), workspace_id: ws };
  const oldTab = pane.tab_id;
  st.tabs.push(tab);
  pane.pane_id = `${ws}:${next("p")}`; pane.workspace_id = ws; pane.tab_id = tab.tab_id;
  if (!st.panes.some((p) => p.tab_id === oldTab)) st.tabs = st.tabs.filter((t) => t.tab_id !== oldTab);
  save();
  out({ move_result: { changed: true, pane: { pane_id: pane.pane_id, tab_id: tab.tab_id }, created_tab: { tab_id: tab.tab_id } } });
  process.exit(0);
}
if (a === "tab" && b === "close") { st.panes = st.panes.filter((p) => p.tab_id !== args[2]); st.tabs = st.tabs.filter((t) => t.tab_id !== args[2]); save(); out({}); process.exit(0); }
if (a === "pane" && b === "close") { st.panes = st.panes.filter((p) => p.pane_id !== args[2]); save(); out({}); process.exit(0); }
if (a === "tab" && b === "create") {
  const ws = flag("--workspace");
  const tab = { tab_id: `${ws}:${next("t")}`, label: flag("--label"), workspace_id: ws };
  const pane = { pane_id: `${ws}:${next("p")}`, workspace_id: ws, tab_id: tab.tab_id, agent: null, agent_status: "unknown", cwd: flag("--cwd"), terminal_id: next("term_"), revision: 0 };
  st.tabs.push(tab); st.panes.push(pane); save();
  out({ tab, root_pane: pane });
  process.exit(0);
}
if (a === "agent" && b === "prompt" && st.agent_not_found?.includes(args[2])) { process.stdout.write(`${JSON.stringify({ error: { code: "agent_not_found", message: "agent not found" } })}\n`); process.exit(1); }
if (bySocket && a === "pane" && b === "read") { process.stdout.write(st.screens?.[args[2]] ?? ""); process.exit(0); } // empty unless the test set a screen
if (bySocket && ((a === "agent" && (b === "prompt" || b === "start")) || (a === "pane" && ["send-keys", "send-text", "run"].includes(b)))) { out({}); process.exit(0); }
if (a === "pane" && b === "process-info" && st.process_info?.[flag("--pane")]) { out({ process_info: st.process_info[flag("--pane")] }); process.exit(0); }
// read, other process-info, and anything else: not available, as when a pane can't be inspected.
process.exit(1);
