import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

const digestPath = join(mkdtempSync(join(tmpdir(), "profile-files-")), "digest.md");
writeFileSync(digestPath, "# Ops Digest\nFull reference: /home/botley/OPS.md");

const config = {
  identity: { assistant_name: "Botley" },
  deployment: { name: "test" },
  prompts: { profile_files: { "trusted-dev": [digestPath] } },
};

function stableFor(permissionLevel, userName = "Peer") {
  const { stable } = buildSystemPromptParts({
    config,
    context: { platform: "walkie", permissionLevel, userName, workspace: "walkie-p2p" },
    profile: null,
    memories: [],
    history: [],
  });
  return stable;
}

test("profile_files: trusted-dev gets its digest", () => {
  assert.ok(stableFor("trusted-dev").includes("# Ops Digest"));
});

test("profile_files: other levels do not get the trusted-dev digest", () => {
  assert.ok(!stableFor("chat").includes("# Ops Digest"));
  assert.ok(!stableFor("admin", "Alex").includes("# Ops Digest"));
});

test("prompt source paths resolve relative to the deployment config", () => {
  const root = mkdtempSync(join(tmpdir(), "prompt-source-paths-"));
  const configDir = join(root, "config", "deployments", "project-alpha");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(root, "identity.md"), "# Project Alpha Identity");
  writeFileSync(join(root, "admin.md"), "# Project Alpha Admin");
  writeFileSync(join(root, "profile.md"), "# Project Alpha Profile");

  const relativeConfig = {
    __meta: { configPath: join(configDir, "deployment.yaml") },
    identity: {
      assistant_name: "Alpha",
      prompt_files: ["../../../identity.md"],
    },
    deployment: { name: "project-alpha" },
    prompts: {
      admin_files: ["../../../admin.md"],
      profile_files: { admin: ["../../../profile.md"] },
    },
  };

  const { stable } = buildSystemPromptParts({
    config: relativeConfig,
    context: { platform: "slack", permissionLevel: "admin", userName: "Test User", workspace: "test-workspace" },
    profile: null,
    memories: [],
    history: [],
  });

  assert.match(stable, /# Project Alpha Identity/);
  assert.match(stable, /# Project Alpha Admin/);
  assert.match(stable, /# Project Alpha Profile/);
});

test("single-string profile_files and a relative workspace_context_dir resolve from the config dir", () => {
  const root = mkdtempSync(join(tmpdir(), "prompt-source-single-"));
  const configDir = join(root, "config", "deployments", "project-alpha");
  mkdirSync(join(configDir, "workspaces"), { recursive: true });
  writeFileSync(join(configDir, "profile.md"), "# Single String Profile");
  writeFileSync(join(configDir, "workspaces", "test-workspace.md"), "# Test Workspace Context");

  const parts = buildSystemPromptParts({
    config: {
      __meta: { configPath: join(configDir, "deployment.yaml") },
      identity: { assistant_name: "Alpha" },
      deployment: { name: "project-alpha" },
      prompts: {
        profile_files: { admin: "profile.md" },
        workspace_context_dir: "workspaces",
      },
    },
    context: { platform: "slack", permissionLevel: "admin", userName: "Test User", workspace: "test-workspace" },
    profile: null,
    memories: [],
    history: [],
  });
  const all = Object.values(parts).filter((value) => typeof value === "string").join("\n");
  assert.match(all, /# Single String Profile/);
  assert.match(all, /# Test Workspace Context/);
});
