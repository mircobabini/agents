import { test } from "node:test";
import assert from "node:assert/strict";
import type { WorkspaceLayout } from "../lib/workspace-layout";

const { projectFocusViewOpen }: typeof import("../lib/project-focus-view") = await import("../lib/project-focus-view" + ".ts");
const raw = (open: string[]): WorkspaceLayout => ({ open, collapsed: [], maximized: null });

test("focus waits for the current chat's layout and uses its actual default", () => {
  assert.equal(projectFocusViewOpen({ loaded: false, raw: raw(["files"]) }, "changed", true), false);
  assert.equal(projectFocusViewOpen({ loaded: true, raw: null }, "decisions", true), false);
  assert.equal(projectFocusViewOpen({ loaded: true, raw: null }, "changed", true), true);
});

test("view-menu changes activate and stop focus without the legacy view state", () => {
  for (const stack of [true, false]) {
    for (const open of [["files"], ["changed"], ["artifacts"], ["decisions"], ["terminal"], ["browser"]]) {
      assert.equal(projectFocusViewOpen({ loaded: true, raw: raw(open) }, "decisions", stack), ["files", "changed"].includes(open[0]));
    }
  }
  assert.equal(projectFocusViewOpen({ loaded: true, raw: raw([]) }, "changed", true), false);
  assert.equal(projectFocusViewOpen({ loaded: true, raw: raw([]) }, "changed", false), true);
});

test("only visible views activate focus in stacked and narrow layouts", () => {
  assert.equal(projectFocusViewOpen({ loaded: true, raw: raw(["artifacts", "files"]) }, "changed", true), true);
  assert.equal(projectFocusViewOpen({ loaded: true, raw: raw(["artifacts", "files"]) }, "changed", false), false);
  const hidden = { ...raw(["files", "artifacts"]), collapsed: ["files"] };
  assert.equal(projectFocusViewOpen({ loaded: true, raw: hidden }, "changed", true), false);
  assert.equal(projectFocusViewOpen({ loaded: true, raw: { ...hidden, maximized: "files" } }, "changed", true), true);
  assert.equal(projectFocusViewOpen({ loaded: true, raw: { ...hidden, collapsed: [], maximized: "artifacts" } }, "changed", true), false);
  assert.equal(projectFocusViewOpen({ loaded: true, raw: { ...raw(["files"]), maximized: "gone" } }, "changed", true), true);
});
