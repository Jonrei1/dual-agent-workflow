"use strict";

require("./setup");
const { test } = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const installer = path.join(__dirname, "..", "skills", "dual-agent-workflow", "scripts", "install.js");
const plain = ["--project-only", "--skip-graphify"];
const pluginVersion = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;
const codexConfig = ".codex/config.toml";

function installerRun(cwd, args, env = {}) {
  return spawnSync(process.execPath, [installer, ...args], { cwd, encoding: "utf8", env: { ...process.env, ...env } });
}

function tempProject(...args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-sync-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  assert.strictEqual(installerRun(dir, [...plain, ...args]).status, 0);
  return dir;
}

const read = (dir, file) => fs.readFileSync(path.join(dir, file), "utf8");
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
const git = (dir, ...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
const gitStatus = (dir) => git(dir, "status", "--porcelain").stdout.trim();

function editManifest(dir, change) {
  const file = path.join(dir, ".codex", "workflow-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  change(manifest);
  fs.writeFileSync(file, JSON.stringify(manifest));
}

function commitAll(dir, ...files) {
  git(dir, "add", "-f", ...files);
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "tracked");
}

test("install records the owned scripts in a manifest at the plugin's version", () => {
  const dir = tempProject();
  const manifest = JSON.parse(read(dir, ".codex/workflow-manifest.json"));
  assert.strictEqual(manifest.version, pluginVersion);
  for (const file of [".codex/autopilot.js", ".codex/hooks/claude-verify.js", ".codex/hooks/workflow-lib.js", ".codex/hooks/ui-capture.js", ".codex/workflow/CODEX.md"]) assert.ok(manifest.files.includes(file), file);
  assert.match(read(dir, ".git/info/exclude"), /^\.codex\/hooks\/ui-capture\.js$/m);
  const config = read(dir, codexConfig);
  assert.deepStrictEqual(config.split(/\r?\n/).filter((line) => line && !line.startsWith("#")), [
    'approval_policy = "on-request"',
    'approvals_reviewer = "auto_review"',
    "model_auto_compact_token_limit = 120000",
  ]);
  assert.strictEqual(manifest.managed[codexConfig], sha(config));
  assert.ok(!manifest.files.includes(codexConfig));
});

test("sync adds Codex approval config to older projects and refreshes an unedited version", () => {
  const dir = tempProject();
  const file = path.join(dir, codexConfig);
  const template = read(dir, codexConfig);
  fs.unlinkSync(file);
  editManifest(dir, (manifest) => {
    manifest.version = "4.0.0";
    delete manifest.managed[codexConfig];
  });
  const exclude = path.join(dir, ".git/info/exclude");
  fs.writeFileSync(exclude, fs.readFileSync(exclude, "utf8").replace(/^\.codex\/config\.toml\r?\n/m, ""));
  const added = installerRun(dir, ["--sync"]);
  assert.strictEqual(added.status, 0, added.stderr);
  assert.match(added.stdout, /updated .*\.codex\/config\.toml/);
  assert.strictEqual(read(dir, codexConfig), template);
  assert.match(read(dir, ".git/info/exclude"), /^\.codex\/config\.toml$/m);

  const older = '# Older managed template\napprovals_reviewer = "auto_review"\n';
  fs.writeFileSync(file, older);
  editManifest(dir, (manifest) => (manifest.managed[codexConfig] = sha(older)));
  assert.match(installerRun(dir, ["--sync"]).stdout, /updated .*\.codex\/config\.toml/);
  assert.strictEqual(read(dir, codexConfig), template);
  assert.strictEqual(JSON.parse(read(dir, ".codex/workflow-manifest.json")).managed[codexConfig], sha(template));
  assert.strictEqual(gitStatus(dir), "");
});

test("sync and switching to Claude-only keep an edited managed Codex config", () => {
  const dir = tempProject();
  const wanted = read(dir, codexConfig);
  const edited = `\uFEFF${wanted}`;
  fs.writeFileSync(path.join(dir, codexConfig), edited);
  assert.strictEqual(installerRun(dir, ["--sync"]).stdout, "");
  assert.strictEqual(read(dir, codexConfig), edited);
  assert.strictEqual(JSON.parse(read(dir, ".codex/workflow-manifest.json")).managed[codexConfig], sha(wanted));
  assert.strictEqual(installerRun(dir, [...plain, "--claude-only"]).status, 0);
  assert.strictEqual(read(dir, codexConfig), edited);
});

test("sync leaves an unowned Codex config in place and prints the suggested settings", () => {
  const dir = tempProject();
  const custom = 'approval_policy = "never"\n';
  fs.writeFileSync(path.join(dir, codexConfig), custom);
  editManifest(dir, (manifest) => delete manifest.managed[codexConfig]);
  const result = installerRun(dir, ["--sync"]);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /\.codex\/config\.toml was kept[\s\S]*approval_policy = "on-request"\r?\n  approvals_reviewer = "auto_review"/);
  assert.strictEqual(read(dir, codexConfig), custom);
});

test("Claude-only setup does not hide the user's own Codex config from git", () => {
  const dir = tempProject("--claude-only");
  assert.doesNotMatch(read(dir, ".git/info/exclude"), /config\.toml/);
  fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(dir, codexConfig), 'model = "mine"\n');
  assert.match(git(dir, "status", "--porcelain", "-uall").stdout, /\.codex\/config\.toml/);
});

test("sync lets Claude use Playwright without asking and keeps the user's own permissions", () => {
  const dir = tempProject();
  const file = path.join(dir, ".claude", "settings.local.json");
  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  const rules = settings.permissions.allow;
  assert.ok(rules.includes("mcp__playwright") && rules.includes("mcp__playwright-headed"));
  settings.permissions = { allow: ["Bash(npm test)"], deny: ["Read(.env)"] };
  fs.writeFileSync(file, JSON.stringify(settings));
  editManifest(dir, (manifest) => (manifest.version = "5.1.0"));
  assert.strictEqual(installerRun(dir, ["--sync"]).status, 0);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")).permissions, { allow: ["Bash(npm test)", ...rules], deny: ["Read(.env)"] });
});

const preCommit = (dir) => path.resolve(dir, git(dir, "rev-parse", "--git-path", "hooks").stdout.trim(), "pre-commit");

test("dual mode installs and refreshes the executable Git hook and single-agent modes remove it", () => {
  const dir = tempProject();
  const file = preCommit(dir);
  const original = fs.readFileSync(file, "utf8");
  assert.match(original, /^#!\/bin\/sh\n# Owned by dual-agent-workflow\n/);
  assert.match(original, /exec node "\$root\/\.codex\/hooks\/claude-commit-gate\.js" --git/);
  if (process.platform !== "win32") assert.ok(fs.statSync(file).mode & 0o100);
  assert.strictEqual(JSON.parse(read(dir, ".codex/workflow-manifest.json")).gitHook, "pre-commit");
  fs.appendFileSync(file, "# stale hook\n");
  assert.match(installerRun(dir, ["--sync"]).stdout, /updated .*pre-commit/);
  assert.strictEqual(fs.readFileSync(file, "utf8"), original);

  for (const mode of ["--claude-only", "--codex-only"]) {
    assert.strictEqual(installerRun(dir, [...plain, mode]).status, 0);
    assert.ok(!fs.existsSync(file));
    assert.strictEqual(JSON.parse(read(dir, ".codex/workflow-manifest.json")).gitHook, undefined);
    assert.strictEqual(installerRun(dir, [...plain, "--dual"]).status, 0);
    assert.ok(fs.existsSync(file));
  }
});

test("sync preserves a foreign pre-commit hook and respects core.hooksPath", () => {
  const dir = tempProject();
  const file = preCommit(dir);
  const foreign = "#!/bin/sh\necho custom hook\n";
  fs.writeFileSync(file, foreign);
  assert.match(installerRun(dir, ["--sync"]).stdout, /pre-commit hook.*left unchanged/);
  assert.strictEqual(JSON.parse(read(dir, ".codex/workflow-manifest.json")).gitHook, undefined);
  assert.strictEqual(installerRun(dir, [...plain, "--codex-only"]).status, 0);
  assert.strictEqual(fs.readFileSync(file, "utf8"), foreign);

  assert.strictEqual(git(dir, "config", "core.hooksPath", "custom-hooks").status, 0);
  assert.match(installerRun(dir, ["--sync", "--dual"]).stdout, /core\.hooksPath is set.*left unchanged/);
  assert.strictEqual(fs.readFileSync(file, "utf8"), foreign);
  assert.ok(!fs.existsSync(path.join(dir, "custom-hooks")));
});

test("sync freezes upgrades during a fresh running or paused run and upgrades after finish", () => {
  const dir = tempProject();
  const plan = ".codex/plans/frozen.md";
  const status = ".codex/autopilot/status.json";
  fs.mkdirSync(path.join(dir, ".codex/autopilot"), { recursive: true });
  fs.writeFileSync(path.join(dir, plan), "# Frozen\n");
  editManifest(dir, (manifest) => (manifest.version = "4.0.0"));
  fs.writeFileSync(path.join(dir, ".codex/hooks/claude-commit-gate.js"), "// old gate\n");
  fs.appendFileSync(preCommit(dir), "# old hook\n");
  const frozen = [".codex/hooks/claude-commit-gate.js", ".codex/workflow-manifest.json", ".git/info/exclude", "CLAUDE.local.md", path.relative(dir, preCommit(dir))];
  const original = frozen.map((file) => read(dir, file));
  const updated = new Date().toISOString();
  for (const state of ["running", "paused"]) {
    const text = JSON.stringify({ slug: "frozen", plan, state, updated });
    fs.writeFileSync(path.join(dir, status), text);
    const result = installerRun(dir, ["--sync"]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout.trim(), "dual-agent-workflow sync: upgrade deferred until autopilot finish");
    assert.deepStrictEqual(frozen.map((file) => read(dir, file)), original);
    assert.strictEqual(read(dir, status), text);
  }
  fs.writeFileSync(path.join(dir, status), JSON.stringify({ slug: "frozen", plan, state: "done", updated }));
  const finished = spawnSync(process.execPath, [".codex/autopilot.js", "finish", plan], { cwd: dir, encoding: "utf8" });
  assert.strictEqual(finished.status, 0, finished.stdout + finished.stderr);
  assert.match(installerRun(dir, ["--sync"]).stdout, /updated/);
  assert.doesNotMatch(read(dir, ".codex/hooks/claude-commit-gate.js"), /old gate/);
  assert.doesNotMatch(fs.readFileSync(preCommit(dir), "utf8"), /old hook/);

  fs.writeFileSync(path.join(dir, status), JSON.stringify({ slug: "frozen", plan, state: "running", updated }));
  fs.writeFileSync(path.join(dir, ".codex/hooks/claude-commit-gate.js"), "// old gate\n");
  assert.strictEqual(installerRun(dir, plain).status, 0);
  assert.doesNotMatch(read(dir, ".codex/hooks/claude-commit-gate.js"), /old gate/);
});

test("sync upgrades with a terminal or stale run status", () => {
  const dir = tempProject();
  const status = ".codex/autopilot/status.json";
  const gate = ".codex/hooks/claude-commit-gate.js";
  fs.mkdirSync(path.join(dir, ".codex/autopilot"), { recursive: true });
  const recent = new Date().toISOString();
  const stale = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
  for (const [state, updated] of [["done", stale], ["done", recent], ["stuck", recent], ["failed", recent], ["paused", stale], ["running", stale]]) {
    const text = JSON.stringify({ state, updated });
    fs.writeFileSync(path.join(dir, status), text);
    fs.writeFileSync(path.join(dir, gate), "// old gate\n");
    const result = installerRun(dir, ["--sync"]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /updated .*claude-commit-gate\.js/, `${state} at ${updated}`);
    assert.doesNotMatch(read(dir, gate), /old gate/);
    assert.strictEqual(read(dir, status), text);
  }
});

test("sync replaces a stale autopilot, removes dropped scripts and updates the workflow section", () => {
  const dir = tempProject();
  editManifest(dir, (manifest) => {
    manifest.version = "4.0.0";
    manifest.files.push(".codex/old-script.js");
  });
  fs.writeFileSync(path.join(dir, ".codex", "autopilot.js"), "// STALE-MARKER\n");
  fs.writeFileSync(path.join(dir, ".codex", "hooks", "ui-capture.js"), "// STALE-MARKER\n");
  fs.writeFileSync(path.join(dir, ".codex", "old-script.js"), "// dropped\n");
  fs.writeFileSync(path.join(dir, ".codex", "user-script.js"), "// not ours\n");
  fs.writeFileSync(path.join(dir, "CLAUDE.local.md"), read(dir, "CLAUDE.local.md").replace("## Workflow", "## Workflow\nSTALE LINE"));

  const result = installerRun(dir, ["--sync"]);
  assert.strictEqual(result.status, 0);
  assert.match(result.stdout, /updated/);
  assert.doesNotMatch(read(dir, ".codex/autopilot.js"), /STALE-MARKER/);
  assert.match(read(dir, ".codex/hooks/ui-capture.js"), /fullPage: true/);
  assert.ok(!fs.existsSync(path.join(dir, ".codex", "old-script.js")));
  assert.ok(fs.existsSync(path.join(dir, ".codex", "user-script.js")));
  assert.doesNotMatch(read(dir, "CLAUDE.local.md"), /STALE LINE/);
});

test("notes written below the workflow section's end marker survive updates", () => {
  const dir = tempProject();
  const file = path.join(dir, "CLAUDE.local.md");
  fs.writeFileSync(file, `# My notes first\n\n${read(dir, "CLAUDE.local.md").replace("## Workflow", "## Workflow\nSTALE LINE")}\n## My own section\nkeep me\n\n### Deep note\nkeep me too\n`);
  editManifest(dir, (manifest) => (manifest.version = "4.0.0"));
  installerRun(dir, ["--sync"]);
  const text = read(dir, "CLAUDE.local.md");
  assert.doesNotMatch(text, /STALE LINE/);
  assert.match(text, /^# My notes first/);
  assert.match(text, /## My own section\nkeep me\n\n### Deep note\nkeep me too\n$/);
  assert.strictEqual(text.match(/^## Workflow$/gm).length, 1);
  assert.strictEqual(installerRun(dir, ["--sync"]).stdout, "");
});

test("a workflow section without its end marker is reported, never cut at a guess", () => {
  const dir = tempProject();
  const file = path.join(dir, "CLAUDE.local.md");
  const text = "## Workflow\nold text\n### Roles\nold roles\n\n## Mine\nkeep\n";
  fs.writeFileSync(file, text);
  const result = installerRun(dir, ["--sync"]);
  assert.match(result.stdout, /no <!-- dual-agent-workflow:end --> line/);
  assert.strictEqual(read(dir, "CLAUDE.local.md"), text);
});

test("sync is silent when current, ignores other projects, and never downgrades", () => {
  const dir = tempProject();
  assert.strictEqual(installerRun(dir, ["--sync"]).stdout, "");

  editManifest(dir, (manifest) => (manifest.version = "99.0.0"));
  fs.writeFileSync(path.join(dir, ".codex", "autopilot.js"), "// newer\n");
  assert.strictEqual(installerRun(dir, ["--sync"]).stdout, "");
  assert.strictEqual(read(dir, ".codex/autopilot.js"), "// newer\n");

  const other = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-other-"));
  spawnSync("git", ["init", "-q"], { cwd: other });
  assert.strictEqual(installerRun(other, ["--sync"]).stdout, "");
  assert.ok(!fs.existsSync(path.join(other, ".codex")));
});

test("a project without a manifest is left alone by sync", () => {
  const dir = tempProject();
  fs.rmSync(path.join(dir, ".codex", "workflow-manifest.json"));
  fs.writeFileSync(path.join(dir, ".codex", "autopilot.js"), "// legacy\n");
  assert.strictEqual(installerRun(dir, ["--sync"]).stdout, "");
  assert.strictEqual(read(dir, ".codex/autopilot.js"), "// legacy\n");
});

test("sync refuses a project set up before v4.0 and points at setup", () => {
  const dir = tempProject();
  editManifest(dir, (manifest) => (manifest.version = "3.1.0"));
  fs.writeFileSync(path.join(dir, ".codex", "autopilot.js"), "// STALE\n");
  const result = installerRun(dir, ["--sync"]);
  assert.match(result.stdout, /predates v4\.0\.0[\s\S]*setup --project-only/);
  assert.strictEqual(read(dir, ".codex/autopilot.js"), "// STALE\n");
});

test("setup leaves git status clean, including the manifest", () => {
  const dir = tempProject();
  assert.strictEqual(gitStatus(dir), "");
});

test("a plan template you edited after install is kept", () => {
  const dir = tempProject();
  fs.appendFileSync(path.join(dir, ".codex", "plans", "_template.md"), "# mine\n");
  editManifest(dir, (manifest) => (manifest.version = "4.0.0"));
  installerRun(dir, ["--sync"]);
  assert.match(read(dir, ".codex/plans/_template.md"), /# mine/);
  assert.ok(!fs.existsSync(path.join(dir, ".codex", "plans", "_template.previous.md")));
});

test("sync never touches plugin caches or Codex hooks outside the project", () => {
  const dir = tempProject();
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-codex-home-"));
  const hooks = path.join(codexHome, "plugins", "cache", "impeccable", "impeccable", "4.5.2", "hooks", "hooks.json");
  fs.mkdirSync(path.dirname(hooks), { recursive: true });
  const original = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: '[ ! -f ".agents/skills/impeccable/scripts/impeccable" ] || x hook' }] }] } });
  fs.writeFileSync(hooks, original);
  editManifest(dir, (manifest) => (manifest.version = "4.0.0"));
  installerRun(dir, ["--sync"], { CODEX_HOME: codexHome });
  assert.strictEqual(fs.readFileSync(hooks, "utf8"), original);
  assert.deepStrictEqual(fs.readdirSync(codexHome), ["plugins"]);
});

// ---- worktrees ----

test("sync sets up a linked git worktree from the main worktree's manifest", () => {
  const dir = tempProject();
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  const wt = path.join(path.dirname(dir), `${path.basename(dir)}-wt`);
  assert.strictEqual(git(dir, "worktree", "add", "-q", wt, "-b", "feature").status, 0);
  assert.ok(!fs.existsSync(path.join(wt, ".codex")), "a new worktree starts without the ignored workflow files");

  const result = installerRun(wt, ["--sync"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.ok(fs.existsSync(path.join(wt, ".codex", "autopilot.js")));
  assert.match(fs.readFileSync(path.join(wt, "CLAUDE.local.md"), "utf8"), /^## Workflow/m);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wt, ".codex", "workflow-manifest.json"), "utf8")).version, pluginVersion);
  assert.strictEqual(gitStatus(wt), "");
  assert.strictEqual(installerRun(wt, ["--sync"]).stdout, "");
});

test("sync keeps a single-agent mode, in the project and in its linked worktrees", () => {
  const dir = tempProject();
  assert.strictEqual(installerRun(dir, [...plain, "--codex-only"]).status, 0);
  editManifest(dir, (manifest) => {
    manifest.version = "1.0.0";
  });
  fs.writeFileSync(path.join(dir, ".codex", "autopilot.js"), "// STALE-MARKER\n");
  let result = installerRun(dir, ["--sync"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(JSON.parse(read(dir, ".codex/workflow-manifest.json")).mode, "codex");
  assert.match(read(dir, ".codex/workflow/CODEX.md"), /This project uses Codex alone/);

  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  const wt = path.join(path.dirname(dir), `${path.basename(dir)}-wt`);
  assert.strictEqual(git(dir, "worktree", "add", "-q", wt, "-b", "feature").status, 0);
  result = installerRun(wt, ["--sync"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wt, ".codex", "workflow-manifest.json"), "utf8")).mode, "codex");
  assert.ok(!fs.existsSync(path.join(wt, "CLAUDE.local.md")));
});

test("a worktree of a repo that doesn't use the workflow is left alone", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-plainwt-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  const wt = path.join(path.dirname(dir), `${path.basename(dir)}-wt`);
  git(dir, "worktree", "add", "-q", wt, "-b", "feature");
  assert.strictEqual(installerRun(wt, ["--sync"]).stdout, "");
  assert.ok(!fs.existsSync(path.join(wt, ".codex")));
});

// ---- safety ----

test("a planted manifest can only remove plugin script paths under .codex/", () => {
  const dir = tempProject();
  const victims = [".env", "src/app.js", ".codex/plans/my-plan.md", ".codex/verify.json", ".codex/hooks/../../.env.local", "C:evil.js", ".codex/plans/../../notes.js"];
  for (const file of [".env", ".env.local", "src/app.js", ".codex/plans/my-plan.md", ".codex/verify.json", "notes.js"]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "keep\n");
  }
  fs.writeFileSync(path.join(dir, ".codex", "old-helper.js"), "// dropped\n");
  editManifest(dir, (manifest) => manifest.files.push(...victims, ".git/config", ".codex/old-helper.js"));

  assert.strictEqual(installerRun(dir, ["--sync"]).status, 0);
  for (const file of [".env", ".env.local", "src/app.js", ".codex/plans/my-plan.md", ".codex/verify.json", "notes.js", ".git/config"]) {
    assert.ok(fs.existsSync(path.join(dir, file)), `${file} must survive`);
  }
  assert.ok(!fs.existsSync(path.join(dir, ".codex", "old-helper.js")));
});

test("a committed manifest isn't trusted: sync removes nothing", () => {
  const dir = tempProject();
  fs.writeFileSync(path.join(dir, "CLAUDE.md"), "# Team rules\n");
  fs.writeFileSync(path.join(dir, ".codex", "old-helper.js"), "// would be removed\n");
  editManifest(dir, (manifest) => {
    manifest.version = "1.0.0";
    manifest.files.push(".codex/old-helper.js");
  });
  commitAll(dir, "CLAUDE.md", ".codex/workflow-manifest.json");

  const result = installerRun(dir, ["--sync"]);
  assert.strictEqual(result.status, 0);
  assert.match(result.stdout, /committed to git, so it isn't trusted/);
  assert.ok(fs.existsSync(path.join(dir, ".codex", "old-helper.js")));
  assert.strictEqual(read(dir, "CLAUDE.md"), "# Team rules\n");
  assert.strictEqual(gitStatus(dir).split("\n").filter((line) => !line.endsWith("old-helper.js")).join(""), "");
});

test("new exclude entries join the existing workflow block instead of adding a second heading", () => {
  const dir = tempProject();
  const exclude = path.join(dir, ".git", "info", "exclude");
  const original = fs.readFileSync(exclude, "utf8");
  fs.writeFileSync(exclude, original.replace(".codex/tasks/\n", "") + "# mine\nlocal-notes/\n");
  installerRun(dir, ["--sync"]);
  const updated = fs.readFileSync(exclude, "utf8");
  assert.strictEqual(updated.match(/^# Claude \+ Codex workflow \(local only\)$/gm).length, 1);
  assert.match(updated, /\.codex\/tasks\/\n[\s\S]*# mine\nlocal-notes\/\n$/);
});

test("setup refuses to downgrade a project set up by a newer plugin", () => {
  const dir = tempProject();
  editManifest(dir, (manifest) => (manifest.version = "99.0.0"));
  fs.writeFileSync(path.join(dir, ".codex", "autopilot.js"), "// newer\n");
  const result = installerRun(dir, plain);
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /newer than this plugin/);
  assert.strictEqual(read(dir, ".codex/autopilot.js"), "// newer\n");
});

test("JSON files saved with a UTF-8 BOM (Windows PowerShell) still merge", () => {
  const dir = tempProject();
  const settings = path.join(dir, ".claude", "settings.local.json");
  fs.writeFileSync(settings, `﻿${JSON.stringify({ permissions: { allow: ["Bash(npm test)"] } }, null, 2)}`);
  const result = installerRun(dir, ["--sync"]);
  assert.doesNotMatch(result.stdout, /isn't valid JSON/);
  const merged = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.strictEqual(merged.permissions.allow[0], "Bash(npm test)");
  assert.ok(merged.hooks.PostToolUse.some((group) => group.matcher === "ExitPlanMode"));
});

test("graphify scope: user by default, global when asked", () => {
  const dir = tempProject();
  const run = (extra) =>
    spawnSync(process.execPath, [installer, "--tools-only", "--dry-run", "--skip-playwright", "--skip-skills", ...extra], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).stdout;
  const out = run([]);
  // graphify may already be installed on this machine; the scope line only shows when it isn't.
  if (/graphify install scope/.test(out)) {
    assert.match(out, /graphify install scope: user/);
    assert.match(run(["--graphify-scope=global"]), /graphify install scope: global/);
  }
});
