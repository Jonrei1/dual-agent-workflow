"use strict";

require("./setup");
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const skill = path.join(__dirname, "..", "skills", "dual-agent-workflow");
const installer = path.join(skill, "scripts", "install.js");
const lib = require(path.join(skill, "templates", "codex", "hooks", "workflow-lib"));
const isWindows = process.platform === "win32";

function git(dir, ...args) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function gitRepo() {
  const dir = tempDir("ccw-workflow-");
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  return dir;
}

function install(dir, extra = [], env = {}) {
  const result = spawnSync(process.execPath, [installer, "--project-only", "--skip-graphify", "--root", dir, ...extra], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CODEX_HOME: path.join(dir, "..", `${path.basename(dir)}-codex-home`), ...env },
  });
  return result;
}

function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), "utf8");
}

// ---- installer: local only, no tracked edits ----

test("setup in a team repo changes no tracked file and leaves git status clean", () => {
  const dir = gitRepo();
  write(dir, "CLAUDE.md", "# Team rules\n");
  write(dir, "AGENTS.md", "# Team agents\n");
  write(dir, ".gitignore", "node_modules/\n");
  write(dir, ".codex/hooks.json", JSON.stringify({ hooks: { Stop: [] } }, null, 2));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "team files");

  const first = install(dir);
  assert.strictEqual(first.status, 0, first.stdout + first.stderr);
  assert.strictEqual(git(dir, "status", "--porcelain", "--untracked-files=all"), "", first.stdout);
  assert.strictEqual(read(dir, "CLAUDE.md"), "# Team rules\n");
  assert.strictEqual(read(dir, "AGENTS.md"), "# Team agents\n");
  assert.strictEqual(read(dir, ".gitignore"), "node_modules/\n");

  assert.match(read(dir, "CLAUDE.local.md"), /^## Workflow/m);
  assert.match(read(dir, ".codex/workflow/CODEX.md"), /## Codex execution/);
  assert.ok(fs.existsSync(path.join(dir, ".codex/plans/_template.md")));
  const exclude = read(dir, ".git/info/exclude");
  assert.match(exclude, /# Claude \+ Codex workflow \(local only\)/);
  assert.match(exclude, /^\.codex\/plans\/$/m);
  assert.match(exclude, /^\.codex\/config\.toml$/m);
  assert.match(exclude, /^CLAUDE\.local\.md$/m);
  assert.doesNotMatch(exclude, /^\.codex\/hooks\.json$/m, "a tracked hooks.json isn't excluded");

  assert.ok(!fs.existsSync(path.join(dir, "..", `${path.basename(dir)}-codex-home`, "hooks.json")));
  assert.ok(!fs.existsSync(path.join(dir, "..", `${path.basename(dir)}-codex-home`, "config.toml")));
  assert.strictEqual(read(dir, ".codex/config.toml"), read(skill, "templates/codex/config.toml"));

  const settings = JSON.parse(read(dir, ".claude/settings.local.json"));
  assert.strictEqual(settings.hooks.PostToolUse[0].matcher, "ExitPlanMode");
  assert.strictEqual(settings.hooks.PreToolUse[0].matcher, "Bash|PowerShell");
  assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /claude-commit-gate\.js/);

  // Re-running changes nothing.
  const files = ["CLAUDE.local.md", ".git/info/exclude", ".claude/settings.local.json", ".codex/workflow/CODEX.md"].map((rel) => read(dir, rel));
  const second = install(dir);
  assert.strictEqual(second.status, 0, second.stdout + second.stderr);
  assert.deepStrictEqual(["CLAUDE.local.md", ".git/info/exclude", ".claude/settings.local.json", ".codex/workflow/CODEX.md"].map((rel) => read(dir, rel)), files);
  assert.strictEqual(git(dir, "status", "--porcelain", "--untracked-files=all"), "");
});

test("setup in a fresh repo writes no Codex hooks file unless Codex works alone", () => {
  const dir = gitRepo();
  const result = install(dir);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(read(dir, ".git/info/exclude"), /^\.codex\/hooks\.json$/m);
  assert.ok(!fs.existsSync(path.join(dir, ".codex/hooks.json")), "with Claude, the handoff message points Codex at its rules");
  assert.strictEqual(git(dir, "status", "--porcelain", "--untracked-files=all"), "");
  assert.ok(!fs.existsSync(path.join(dir, ".gitignore")));
  assert.ok(!fs.existsSync(path.join(dir, "CLAUDE.md")));
});

// ---- single-agent modes ----

const manifestMode = (dir) => JSON.parse(read(dir, ".codex/workflow-manifest.json")).mode;

for (const mode of ["--dual", "--claude-only"]) test(`${mode} installs and excludes the Claude UI files; switching to Codex removes them`, () => {
  const dir = gitRepo();
  const files = [".claude/commands/execute-ui-plan.md", ".claude/rules/frontend-ai-slop.md"];
  const setup = (flag) => {
    const result = install(dir, [flag]);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  };
  setup("--codex-only");
  for (const file of files) assert.ok(!fs.existsSync(path.join(dir, file)), file);
  setup(mode);
  const manifest = JSON.parse(read(dir, ".codex/workflow-manifest.json"));
  const excluded = read(dir, ".git/info/exclude").split(/\r?\n/);
  for (const file of files) {
    assert.strictEqual(read(dir, file), fs.readFileSync(path.join(skill, "templates", file.slice(1)), "utf8"));
    assert.ok(manifest.files.includes(file), file);
    assert.ok(excluded.includes(file), file);
    assert.strictEqual(git(dir, "check-ignore", "--", file), file);
  }
  setup("--codex-only");
  const current = JSON.parse(read(dir, ".codex/workflow-manifest.json"));
  for (const file of files) {
    assert.ok(!fs.existsSync(path.join(dir, file)), file);
    assert.ok(!current.files.includes(file), file);
  }
});

for (const mode of ["--dual", "--claude-only"]) test(`${mode} keeps Claude UI ownership after a failed setup, retry, update and mode switch`, () => {
  const dir = gitRepo();
  const files = [".claude/commands/execute-ui-plan.md", ".claude/rules/frontend-ai-slop.md"];
  write(dir, ".claude/settings.local.json", "invalid json");
  const failed = install(dir, [mode]);
  assert.strictEqual(failed.status, 1, failed.stdout + failed.stderr);
  const partial = JSON.parse(read(dir, ".codex/workflow-manifest.json"));
  assert.ok(!partial.version, "a failed setup must not mark the upgrade complete");
  for (const file of files) {
    assert.ok(fs.existsSync(path.join(dir, file)), file);
    assert.ok(partial.files.includes(file), file);
  }

  write(dir, ".claude/settings.local.json", "{}");
  const retry = install(dir, [mode]);
  assert.strictEqual(retry.status, 0, retry.stdout + retry.stderr);
  const manifest = JSON.parse(read(dir, ".codex/workflow-manifest.json"));
  for (const file of files) {
    assert.ok(manifest.files.includes(file), file);
    write(dir, file, "old plugin version\n");
  }
  const updated = install(dir, ["--sync"]);
  assert.strictEqual(updated.status, 0, updated.stdout + updated.stderr);
  for (const file of files) assert.strictEqual(read(dir, file), fs.readFileSync(path.join(skill, "templates", file.slice(1)), "utf8"));

  const switched = install(dir, ["--codex-only"]);
  assert.strictEqual(switched.status, 0, switched.stdout + switched.stderr);
  for (const file of files) assert.ok(!fs.existsSync(path.join(dir, file)), file);
});

for (const [mode, sync] of [["--dual", false], ["--claude-only", false], ["--dual", true], ["--claude-only", true]]) test(`${mode} preserves unowned Claude UI files on setup and sync (sync: ${sync})`, () => {
  const dir = gitRepo();
  const files = [".claude/commands/execute-ui-plan.md", ".claude/rules/frontend-ai-slop.md"];
  if (sync) write(dir, ".codex/workflow-manifest.json", JSON.stringify({ mode: mode === "--dual" ? "dual" : "claude", guards: false, files: [] }));
  for (const file of files) write(dir, file, `my local ${file}\n`);
  for (let run = 0; run < 2; run++) {
    const result = install(dir, sync ? ["--sync"] : [mode]);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    const manifest = JSON.parse(read(dir, ".codex/workflow-manifest.json"));
    for (const file of files) {
      assert.strictEqual(read(dir, file), `my local ${file}\n`);
      assert.ok(!manifest.files.includes(file), "preserved files must not be adopted on the next run");
    }
  }
  const switched = install(dir, ["--codex-only"]);
  assert.strictEqual(switched.status, 0, switched.stdout + switched.stderr);
  for (const file of files) assert.strictEqual(read(dir, file), `my local ${file}\n`);
});

test("Claude UI cleanup ignores other manifest paths and preserves files through a directory link", () => {
  const dir = gitRepo();
  const outside = tempDir("ccw-ui-link-");
  write(outside, "execute-ui-plan.md", "external command\n");
  fs.mkdirSync(path.join(dir, ".claude"));
  fs.symlinkSync(outside, path.join(dir, ".claude/commands"), isWindows ? "junction" : "dir");
  const unrelated = [".claude/rules/custom.md", ".claude/commands/other.md", ".claude/rules/../custom.md"];
  for (const file of unrelated) write(dir, file, "user file\n");
  write(dir, ".codex/workflow-manifest.json", JSON.stringify({ files: [
    ".claude/commands/execute-ui-plan.md", ...unrelated,
  ] }));
  const result = install(dir, ["--codex-only"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /stale, but reached through a symlink; left in place/);
  assert.strictEqual(read(outside, "execute-ui-plan.md"), "external command\n");
  assert.ok(fs.lstatSync(path.join(dir, ".claude/commands")).isSymbolicLink());
  for (const file of unrelated) assert.strictEqual(read(dir, file), "user file\n");
});

test("--claude-only sets up Claude alone: no Codex rules or hooks, and Claude builds everything", () => {
  const dir = gitRepo();
  const result = install(dir, ["--claude-only"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(manifestMode(dir), "claude");
  const rules = read(dir, "CLAUDE.local.md");
  assert.match(rules, /Claude builds everything: backend, functions, scraping and every frontend/);
  assert.match(rules, /Read only the files a phase touches/);
  assert.match(rules, /caveman/);
  assert.doesNotMatch(rules, /handoff|autopilot\.js review|<!-- only|Codex implements/);
  assert.ok(!fs.existsSync(path.join(dir, ".codex/workflow/CODEX.md")));
  assert.ok(!fs.existsSync(path.join(dir, ".codex/hooks.json")));
  assert.ok(!fs.existsSync(path.join(dir, ".codex/config.toml")));
  assert.strictEqual(JSON.parse(read(dir, ".claude/settings.local.json")).hooks.PostToolUse[0].matcher, "ExitPlanMode");
  assert.doesNotMatch(read(dir, ".codex/plans/_template.md"), /<!-- only/);
  const gate = spawnSync(process.execPath, [path.join(dir, ".codex/hooks/claude-plan-gate.js")], { input: "{}", encoding: "utf8" });
  assert.match(JSON.parse(gate.stdout).hookSpecificOutput.additionalContext, /This project has no Codex/);
  assert.strictEqual(git(dir, "status", "--porcelain", "--untracked-files=all"), "");
});

test("--codex-only sets up Codex alone, keeps the mode on re-runs, and switching drops the other agent's rules", () => {
  const dir = gitRepo();
  let result = install(dir, ["--codex-only"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(manifestMode(dir), "codex");
  assert.strictEqual(read(dir, ".codex/config.toml"), read(skill, "templates/codex/config.toml"));
  assert.match(read(dir, ".git/info/exclude"), /^\.codex\/config\.toml$/m);
  assert.ok(!fs.existsSync(path.join(dir, "CLAUDE.local.md")));
  assert.ok(!fs.existsSync(path.join(dir, ".claude/settings.local.json")));
  const rules = read(dir, ".codex/workflow/CODEX.md");
  assert.match(rules, /^# Codex rules for the Codex-only workflow/);
  assert.match(rules, /This project uses Codex alone/);
  assert.match(rules, /wait for the user's explicit approval/);
  assert.doesNotMatch(rules, /Never run git commit|Claude builds every frontend|<!-- only/);
  const session = JSON.parse(read(dir, ".codex/hooks.json")).hooks.SessionStart[0].hooks[0].command;
  assert.match(spawnSync(session, { shell: true, encoding: "utf8" }).stdout, /"additionalContext":"[^"]*\.codex\/workflow\/CODEX\.md/);
  assert.doesNotMatch(read(dir, ".codex/plans/_template.md"), /Frontend \(Claude\)/);
  assert.match(result.stdout, /Then describe a task to Codex/);

  result = install(dir);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(manifestMode(dir), "codex", "a run without a mode flag keeps the project's mode");
  assert.ok(!fs.existsSync(path.join(dir, "CLAUDE.local.md")));

  result = install(dir, ["--claude-only"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(manifestMode(dir), "claude");
  assert.ok(!fs.existsSync(path.join(dir, ".codex/config.toml")));
  assert.ok(!fs.existsSync(path.join(dir, ".codex/workflow/CODEX.md")), "the Codex rules are removed");
  assert.match(read(dir, "CLAUDE.local.md"), /^## Workflow/m);
  assert.ok(!JSON.parse(read(dir, ".codex/hooks.json")).hooks.SessionStart, "the Codex rules hook is removed");
  assert.match(read(dir, ".codex/plans/_template.md"), /Frontend \(Claude\)/, "an unedited plan template follows the mode");
});

test("setup keeps a user-owned Codex config and suggests the approval settings", () => {
  const dir = gitRepo();
  const userConfig = 'approval_policy = "never"\n# approvals_reviewer = "user"\n[profiles.local]\napprovals_reviewer = "user"\n';
  write(dir, ".codex/config.toml", userConfig);
  const userHome = path.join(dir, "..", `${path.basename(dir)}-codex-home`, "config.toml");
  write(dir, path.relative(dir, userHome), "# user Codex home\n");
  const result = install(dir);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /existing file kept[\s\S]*approval_policy = "on-request"\r?\n  approvals_reviewer = "auto_review"/);
  assert.strictEqual(read(dir, ".codex/config.toml"), userConfig);
  assert.strictEqual(fs.readFileSync(userHome, "utf8"), "# user Codex home\n");
  assert.strictEqual(git(dir, "status", "--porcelain"), "");

  write(dir, ".codex/config.toml", read(skill, "templates/codex/config.toml"));
  const resync = install(dir, ["--sync"]);
  assert.strictEqual(resync.stdout, "");
  assert.strictEqual(JSON.parse(read(dir, ".codex/workflow-manifest.json")).managed[".codex/config.toml"], undefined);
  assert.strictEqual(install(dir, ["--claude-only"]).status, 0);
  assert.strictEqual(read(dir, ".codex/config.toml"), read(skill, "templates/codex/config.toml"));
});

test("a tracked Codex config is kept and excluded from the workflow ignore entries", () => {
  const dir = gitRepo();
  const config = ".codex/config.toml";
  const text = 'approvals_reviewer = "user"\n';
  write(dir, config, text);
  git(dir, "add", config);
  git(dir, "commit", "-qm", "team Codex config");
  const result = install(dir);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(read(dir, config), text);
  assert.doesNotMatch(result.stdout, /To enable automatic approval review/);
  assert.doesNotMatch(read(dir, ".git/info/exclude"), /^\.codex\/config\.toml$/m);
  assert.strictEqual(git(dir, "status", "--porcelain"), "");
});

test("project setup dry run leaves the Codex config, manifest and Git exclude unwritten", () => {
  const dir = gitRepo();
  const exclude = read(dir, ".git/info/exclude");
  const result = install(dir, ["--dry-run"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /\.codex\/config\.toml: dry run, not written/);
  assert.ok(!fs.existsSync(path.join(dir, ".codex")));
  assert.strictEqual(read(dir, ".git/info/exclude"), exclude);
});

test("--claude-only and --codex-only together are refused", () => {
  const dir = gitRepo();
  const result = install(dir, ["--claude-only", "--codex-only"]);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /Choose one/);
  assert.ok(!fs.existsSync(path.join(dir, ".codex")));
});

test("graphify guard hooks go to Claude's local settings, unless the shared settings already have them", () => {
  const dir = gitRepo();
  const bin = tempDir("ccw-graphify-");
  const script = path.join(bin, "graphify.js");
  fs.writeFileSync(script, "console.log('graphify test');\n");
  if (isWindows) fs.writeFileSync(path.join(bin, "graphify.cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
  else {
    fs.writeFileSync(path.join(bin, "graphify"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    fs.chmodSync(path.join(bin, "graphify"), 0o755);
  }
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const run = (extra = []) => spawnSync(process.execPath, [installer, "--project-only", "--root", dir, ...extra], { encoding: "utf8", env: { ...process.env, CODEX_HOME: path.join(dir, "..", `${path.basename(dir)}-codex-home`), ...env } });
  let result = run();
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const pre = JSON.parse(read(dir, ".claude/settings.local.json")).hooks.PreToolUse;
  assert.deepStrictEqual(pre.filter((group) => group.matcher !== "Bash|PowerShell").map((group) => [group.matcher, group.hooks[0].command]), [["Bash|Grep", "graphify hook-guard search"], ["Read|Glob", "graphify hook-guard read"]]);
  const before = read(dir, ".claude/settings.local.json");
  assert.strictEqual(run().status, 0);
  assert.strictEqual(read(dir, ".claude/settings.local.json"), before, "re-running adds nothing");

  const other = gitRepo();
  write(other, ".claude/settings.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Read|Glob", hooks: [{ type: "command", command: "C:/py/graphify.exe hook-guard read" }] }] } }));
  result = spawnSync(process.execPath, [installer, "--project-only", "--root", other], { encoding: "utf8", env: { ...process.env, ...env } });
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.deepStrictEqual(JSON.parse(read(other, ".claude/settings.local.json")).hooks.PreToolUse.map((group) => group.matcher), ["Bash|PowerShell"]);
});

test("a Codex-only plan may build the frontend inside its phases", () => {
  const dir = planRepo(goodPlan);
  write(dir, ".codex/workflow-manifest.json", JSON.stringify({ mode: "codex" }));
  const text = goodPlan.replace(/## Frontend \(Claude\)[\s\S]*?(?=## Phase 1)/, "").replace("**Scope:** src/api/index.js", "**Scope:** src/components/Badge.jsx").replace("**Covers:** A2\n**Done when:** the endpoint", "**Covers:** A1, A2\n**Done when:** the endpoint");
  assert.deepStrictEqual(lib.planChecklist(dir, "add-badge", text).filter((item) => !item.ok), []);
  fs.rmSync(path.join(dir, ".codex/workflow-manifest.json"));
  assert.ok(lib.planChecklist(dir, "add-badge", text).some((item) => !item.ok && /backend only/.test(item.item)), "with Claude, the same plan is rejected");
});

test("setup drops the graphify guard from the project's Codex hooks and leaves the user file alone", () => {
  const dir = gitRepo();
  const other = { matcher: "*", hooks: [{ type: "command", command: "echo unrelated" }] };
  const guard = { matcher: "Bash|Grep", hooks: [{ type: "command", command: "\"C:/py dir/graphify.exe\" hook-guard search" }] };
  const config = JSON.stringify({ hooks: { Stop: [other], PreToolUse: [guard] } });
  write(dir, ".codex/hooks.json", config);
  const userFile = path.join(dir, "..", `${path.basename(dir)}-codex-home`, "hooks.json");
  fs.mkdirSync(path.dirname(userFile), { recursive: true });
  fs.writeFileSync(userFile, config);
  const result = install(dir);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const hooks = JSON.parse(read(dir, ".codex/hooks.json")).hooks;
  assert.deepStrictEqual(hooks.Stop, [other]);
  assert.ok(!hooks.PreToolUse, "the project file loses the graphify guard Codex can't use");
  assert.strictEqual(fs.readFileSync(userFile, "utf8"), config, "the user file is never touched");
  const before = read(dir, ".codex/hooks.json");
  assert.strictEqual(install(dir).status, 0);
  assert.strictEqual(read(dir, ".codex/hooks.json"), before);
});

test("a tracked .codex/hooks.json is never edited", () => {
  const dir = gitRepo();
  const tracked = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash|Grep", hooks: [{ type: "command", command: "graphify hook-guard search" }] }] } });
  write(dir, ".codex/hooks.json", tracked);
  git(dir, "add", ".codex/hooks.json");
  git(dir, "commit", "-qm", "tracked hooks");
  const result = install(dir);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(read(dir, ".codex/hooks.json"), tracked);
  assert.strictEqual(git(dir, "status", "--porcelain", "--untracked-files=all"), "");
});

// ---- planning checklist ----

const goodPlan = `---
task: add-badge
risk: normal
review: none
ui: yes
---

# Add a badge

## Acceptance
- A1: badge renders on the profile page
- A2: badge count comes from the API

## UI audit
- Start: \`node --version\`
- URL: http://localhost:3999/profile
- Viewports: 375, 1280
- Browser: headless
- Checks:
  - the badge is visible next to the name

## Frontend (Claude)
- Builds: the profile page and its Badge component
**Covers:** A1

## Phase 1: API
**Scope:** src/api/badge.js
**Steps:**
1. Add the endpoint.
**Covers:** A2
**Done when:** GET /badge returns { count }.
**Hands off:** \`getBadge()\` in src/api/badge.js returning { count: number }.
**Gate (must pass):**
- \`node --version\`

## Phase 2: Wiring
**Scope:** src/api/index.js
**Steps:**
1. Export the endpoint.
**Covers:** A2
**Done when:** the endpoint is reachable.
**Hands off:** \`GET /badge\` returns { count: number }.
**Gate (must pass):**
- \`node --version\`
`;

function planRepo(text, pkg) {
  const dir = gitRepo();
  if (pkg) write(dir, "package.json", JSON.stringify(pkg));
  write(dir, ".codex/plans/add-badge.md", text);
  return dir;
}

test("a complete plan passes every checklist item", () => {
  const dir = planRepo(goodPlan);
  const failed = lib.planChecklist(dir, "add-badge", goodPlan).filter((item) => !item.ok);
  assert.deepStrictEqual(failed, []);
});

test("the checklist catches uncovered acceptance, missing handoff, missing scripts and UI gaps", () => {
  const text = goodPlan
    .replace("**Covers:** A1", "**Covers:** A3")
    .replace(/\*\*Hands off:\*\*.*\n/, "")
    .replace("- `node --version`\n\n## Phase 2", "- `npm run nope`\n\n## Phase 2")
    .replace(/## UI audit[\s\S]*?(?=## Frontend)/, "");
  const dir = planRepo(text, { scripts: { test: "node --test" } });
  const problems = lib.planProblems(dir, "add-badge", text).join("\n");
  assert.match(problems, /every acceptance item is covered by a phase: A1/);
  assert.match(problems, /every \*\*Covers:\*\* id exists under Acceptance: A3/);
  assert.match(problems, /Phase 1: \*\*Hands off:\*\*/);
  assert.match(problems, /no "nope" script in package\.json/);
  assert.match(problems, /ui: yes has a `## UI audit` section/);
});

test("gates must be runnable: unknown programs are reported", () => {
  const dir = gitRepo();
  assert.match(lib.gateProblem(dir, "definitely-not-a-real-tool-xyz --check"), /isn't on PATH/);
  assert.strictEqual(lib.gateProblem(dir, "node --version && git --version"), "");
});

// ---- Codex session discovery ----

// A thread as the Codex app-server's thread/read returns it.
function liveThread(id, cwd, extra = {}) {
  return { id, cwd, path: path.join(cwd, `${id}.jsonl`), source: "vscode", status: { type: "idle" }, threadSource: "user", ephemeral: false, parentThreadId: null, createdAt: 1000, updatedAt: 1000, ...extra };
}

test("pickCodexSession picks the newest of the user's own sessions in the repo", () => {
  const repo = tempDir("ccw-repo-");
  const threads = [
    liveThread("old-match", repo, { updatedAt: 1000 }),
    liveThread("new-match", isWindows ? `\\\\?\\${repo.toUpperCase()}` : repo, { updatedAt: 3000 }),
    liveThread("other-repo", path.join(repo, "..", "elsewhere"), { updatedAt: 9000 }),
    liveThread("headless", repo, { source: "exec", updatedAt: 9000 }),
    liveThread("subagent", repo, { parentThreadId: "new-match", updatedAt: 9000 }),
    liveThread("title", repo, { ephemeral: true, threadSource: "thread_title", updatedAt: 9000 }),
    liveThread("missing-rollout", repo, { source: "cli", path: null, updatedAt: 9000 }),
    liveThread("broken", repo, { source: "cli", status: { type: "systemError" }, updatedAt: 9000 }),
    liveThread("background", repo, { source: "appServer", updatedAt: 9000 }),
  ];
  const { session } = lib.pickCodexSession(threads, repo);
  assert.strictEqual(session.id, "new-match");
  assert.strictEqual(session.status, "idle");
  assert.strictEqual(lib.pickCodexSession(threads, path.join(repo, "..", "nowhere")).session, null);
  const terminal = lib.pickCodexSession([...threads, liveThread("visible-terminal", repo, { source: "cli", updatedAt: 2000 })], repo);
  assert.strictEqual(terminal.session.id, "visible-terminal", "an open CLI is preferred over a newer IDE session");
});

test("WebSocket frames round-trip at every length encoding", () => {
  for (const size of [5, 300, 70000]) {
    const text = "x".repeat(size);
    for (const mask of [true, false]) {
      const frame = lib.encodeFrame(text, { mask });
      const { frames, rest } = lib.decodeFrames(Buffer.concat([frame, frame.subarray(0, 1)]));
      assert.strictEqual(frames.length, 1);
      assert.strictEqual(frames[0].text, text);
      assert.strictEqual(rest.length, 1);
    }
  }
});

// ---- autopilot handoff and wait ----

function workflowRepo() {
  const dir = gitRepo();
  const result = install(dir);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  write(dir, ".codex/plans/add-badge.md", goodPlan);
  return dir;
}

function autopilot(dir, args, env = {}) {
  return spawnSync(process.execPath, [path.join(dir, ".codex", "autopilot.js"), ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } });
}

test("handoff refuses a plan that fails the checklist", () => {
  const dir = workflowRepo();
  write(dir, ".codex/plans/add-badge.md", goodPlan.replace("**Covers:** A1", ""));
  const result = autopilot(dir, ["handoff", ".codex/plans/add-badge.md"]);
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stdout, /Not handed off/);
});

// A codex stand-in (tests/fixtures/fake-codex.js) on PATH. Its app-server serves the threads
// in threadsFile; `queue` records its arguments in argsFile.
function fakeCodex({ threads, queueCode = 0, proxyCode = 0, review, execCode = 0, execute = false, audit, auditEdit } = {}) {
  const bin = tempDir("ccw-bin-");
  const config = { threadsFile: path.join(bin, "threads.json"), argsFile: path.join(bin, "args.txt"), queueCode, proxyCode, review, execCode, execute, audit, auditEdit };
  fs.writeFileSync(path.join(bin, "config.json"), JSON.stringify(config));
  if (threads) fs.writeFileSync(config.threadsFile, JSON.stringify(threads));
  const script = path.join(__dirname, "fixtures", "fake-codex.js");
  if (isWindows) fs.writeFileSync(path.join(bin, "codex.cmd"), `@"${process.execPath}" "${script}" "${path.join(bin, "config.json")}" %*\r\n`);
  else {
    fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "${path.join(bin, "config.json")}" "$@"\n`);
    fs.chmodSync(path.join(bin, "codex"), 0o755);
  }
  return { ...config, env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } };
}

const liveId = "11111111-2222-3333-4444-555555555555";

test("handoff sends the plan to the Codex session open in the repo, and names it", () => {
  const dir = workflowRepo();
  const codex = fakeCodex({ threads: [liveThread(liveId, dir), liveThread("title-thread", dir, { ephemeral: true, threadSource: "thread_title", updatedAt: 5000 })] });
  const result = autopilot(dir, ["handoff", ".codex/plans/add-badge.md"], codex.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(fs.readFileSync(codex.argsFile, "utf8"), new RegExp(`queue --thread ${liveId} --message "?Execute \\.codex/plans/add-badge\\.md`));
  assert.match(result.stdout, new RegExp(`Sent to Codex session ${liveId} \\(vscode, idle\\) in `));
  const handoff = JSON.parse(read(dir, ".codex/autopilot/handoff.json"));
  assert.strictEqual(handoff.via, "codex queue");
  assert.strictEqual(handoff.thread, liveId);
  assert.strictEqual(handoff.source, "vscode");
});

test("handoff skips a newer session whose loaded thread cannot be read", () => {
  const dir = workflowRepo();
  const hidden = "hidden-unreadable-thread";
  const codex = fakeCodex({ threads: [liveThread(liveId, dir), liveThread(hidden, dir, { source: "cli", updatedAt: 5000 })] });
  const preload = path.join(path.dirname(codex.argsFile), "unreadable.cjs");
  fs.writeFileSync(preload, `if (process.argv.includes("proxy")) {
  const lib = require(${JSON.stringify(path.join(skill, "templates", "codex", "hooks", "workflow-lib.js"))});
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...args) => {
    if (Buffer.isBuffer(chunk)) {
      const frame = lib.decodeFrames(chunk).frames[0];
      const response = frame && JSON.parse(frame.text);
      if (response?.result?.thread?.id === ${JSON.stringify(hidden)}) {
        chunk = lib.encodeFrame(JSON.stringify({ id: response.id, error: { code: -32600, message: "rollout unreadable" } }), { mask: false });
      }
    }
    return write(chunk, ...args);
  };
}
`);
  const result = autopilot(dir, ["handoff", ".codex/plans/add-badge.md", "--phase", "1"], {
    ...codex.env, NODE_OPTIONS: `--require "${preload.replace(/\\/g, "/")}"`,
  });
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(read(dir, ".codex/autopilot/handoff.json"), new RegExp(liveId));
  assert.match(fs.readFileSync(codex.argsFile, "utf8"), new RegExp(`queue --thread ${liveId}`));
});

test("handoff keeps its previous loaded session ahead of the configured or newest session", () => {
  const dir = workflowRepo();
  const configured = "22222222-2222-4222-8222-222222222222";
  const newest = liveThread("newest-visible", dir, { source: "cli", updatedAt: 5000 });
  const threads = [liveThread(liveId, dir), liveThread(configured, dir), newest];
  const codex = fakeCodex({ threads });
  write(dir, ".codex/verify.json", JSON.stringify({ handoff: { thread: configured } }));
  const args = ["handoff", ".codex/plans/add-badge.md", "--phase"];
  assert.strictEqual(autopilot(dir, [...args, "1", "--thread", liveId], codex.env).status, 0);
  const sticky = autopilot(dir, [...args, "2"], codex.env);
  assert.strictEqual(sticky.status, 0, sticky.stdout + sticky.stderr);
  assert.match(fs.readFileSync(codex.argsFile, "utf8"), new RegExp(`queue --thread ${liveId}`));

  threads[0].status = { type: "systemError" };
  fs.writeFileSync(codex.threadsFile, JSON.stringify(threads));
  const fallback = autopilot(dir, [...args, "2"], codex.env);
  assert.strictEqual(fallback.status, 0, fallback.stdout + fallback.stderr);
  assert.match(fs.readFileSync(codex.argsFile, "utf8"), new RegExp(`queue --thread ${configured}`));
});

test("handoff recovers an execution lock owned by a dead process", async () => {
  const dir = workflowRepo();
  const owner = spawn(process.execPath, ["-e", ""]);
  await new Promise((resolve, reject) => { owner.once("close", resolve); owner.once("error", reject); });
  const lock = ".codex/autopilot/execution.lock";
  write(dir, `${lock}/execution-owner-dead.json`, JSON.stringify({ pid: owner.pid, plan: ".codex/plans/old.md", command: "handoff" }));
  const codex = fakeCodex({ threads: [liveThread(liveId, dir)] });
  const result = autopilot(dir, ["handoff", ".codex/plans/add-badge.md", "--phase", "1"], codex.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Recovered the execution lock/);
  assert.ok(!fs.existsSync(path.join(dir, lock)));
});

test("handoff with no open session starts Codex headlessly and cannot pass failed alignment", () => {
  const dir = workflowRepo();
  write(dir, ".codex/plans/add-badge.md", goodPlan.replace("risk: normal", "risk: high"));
  const codex = fakeCodex();
  const claude = fakeClaude({ verdict: "NEEDS REWORK" });
  const env = { PATH: `${codex.env.PATH.split(path.delimiter)[0]}${path.delimiter}${claude.env.PATH}` };
  const result = autopilot(dir, ["handoff", ".codex/plans/add-badge.md", "--phase", "1"], env);
  assert.strictEqual(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /Running Codex headlessly/);
  assert.match(result.stdout, /still needs rework/);
  assert.doesNotMatch(result.stdout, /Paste this|Start Codex in a terminal/);
  assert.ok(JSON.parse(fs.readFileSync(codex.argsFile, "utf8")).includes("workspace-write"));
  assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/handoff.json")).via, "codex exec");
});

test("a queued phase allows a same-session retry after the startup window and can move sessions", () => {
  const dir = workflowRepo();
  const previousMessage = "The result of an earlier turn.";
  const codex = fakeCodex({ threads: [liveThread(liveId, dir, { turns: [{ items: [{ type: "agentMessage", text: previousMessage }] }] })] });
  const args = ["handoff", ".codex/plans/add-badge.md", "--phase", "1"];
  let result = autopilot(dir, args, codex.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(fs.readFileSync(codex.argsFile, "utf8"), /--resume/);
  assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/handoff.json")).lastMessageHash, lib.textHash(previousMessage));
  result = autopilot(dir, args, codex.env);
  assert.strictEqual(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /already queued/);

  const handoffFile = ".codex/autopilot/handoff.json";
  const statusFile = ".codex/autopilot/status.json";
  const at = new Date(Date.now() - 60_000).toISOString();
  write(dir, handoffFile, JSON.stringify({ ...JSON.parse(read(dir, handoffFile)), at }));
  const dispatched = JSON.stringify({ ...JSON.parse(read(dir, statusFile)), updated: at });
  write(dir, statusFile, dispatched);
  const expiredEnv = { ...codex.env, CCW_WAIT_START_MS: "1000" };
  const waited = autopilot(dir, ["wait", args[1], "--timeout", "5"], expiredEnv);
  assert.strictEqual(waited.status, 4, waited.stdout + waited.stderr);
  assert.match(waited.stdout, /NOT STARTED/);
  assert.strictEqual(read(dir, statusFile), dispatched);
  result = autopilot(dir, args, expiredEnv);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Re-queueing the handoff.*startup window elapsed/);
  assert.ok(Date.parse(JSON.parse(read(dir, handoffFile)).at) > Date.parse(at));

  const nextThread = "22222222-2222-4222-8222-222222222222";
  const next = fakeCodex({ threads: [liveThread(nextThread, dir)] });
  result = autopilot(dir, args, next.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`Handoff moved from Codex session ${liveId} to ${nextThread}`));
  assert.match(fs.readFileSync(next.argsFile, "utf8"), new RegExp(`queue --thread ${nextThread}`));
  assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/handoff.json")).thread, nextThread);
});

test("a failed queue into a loaded idle session stops and permits an explicit retry", () => {
  const dir = workflowRepo();
  const codex = fakeCodex({ threads: [liveThread(liveId, dir)], queueCode: 1, execute: true });
  const args = ["handoff", ".codex/plans/add-badge.md", "--phase", "1"];
  const result = autopilot(dir, args, codex.env);
  assert.strictEqual(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /still loaded and idle.*Run wait.*retry handoff with --continue/);
  assert.match(read(dir, ".codex/autopilot/status.json"), /"state": "failed"/);
  assert.match(fs.readFileSync(codex.argsFile, "utf8"), /^queue /);
  assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/handoff.json")).thread, liveId);
  const retry = fakeCodex({ threads: [liveThread(liveId, dir)] });
  assert.strictEqual(autopilot(dir, [...args, "--continue"], retry.env).status, 0);
  assert.match(fs.readFileSync(retry.argsFile, "utf8"), /^queue /);
});

test("a failed queue falls back to headless Codex when the session is no longer loaded", () => {
  const dir = workflowRepo();
  const codex = fakeCodex({ threads: [], queueCode: 1, execute: true });
  const claude = fakeClaude();
  const env = { PATH: `${codex.env.PATH.split(path.delimiter)[0]}${path.delimiter}${claude.env.PATH}` };
  const result = autopilot(dir, ["handoff", ".codex/plans/add-badge.md", "--phase", "1", "--thread", liveId], env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /is notLoaded after a failed queue; running Codex headlessly instead/);
  assert.ok(JSON.parse(fs.readFileSync(codex.argsFile, "utf8")).includes("workspace-write"));
  assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/handoff.json")).via, "codex exec");
});

test("a failed queue into a busy session counts as dispatched and never runs the phase twice", () => {
  const dir = workflowRepo();
  const codex = fakeCodex({ threads: [liveThread(liveId, dir, { status: { type: "active", activeFlags: [] } })], queueCode: 1 });
  const result = autopilot(dir, ["handoff", ".codex/plans/add-badge.md", "--phase", "1"], codex.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(fs.readFileSync(codex.argsFile, "utf8"), /^queue /);
  assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/handoff.json")).thread, liveId);
});

test("an unreachable app-server says so, then runs Codex headlessly", () => {
  const dir = workflowRepo();
  const codex = fakeCodex({ proxyCode: 1, execute: true });
  const claude = fakeClaude();
  const env = { PATH: `${codex.env.PATH.split(path.delimiter)[0]}${path.delimiter}${claude.env.PATH}` };
  const result = autopilot(dir, ["handoff", ".codex/plans/add-badge.md", "--phase", "1"], env);
  assert.match(result.stdout, /Could not reach the open Codex terminal/);
  assert.match(result.stdout, /Running Codex headlessly/);
  assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/handoff.json")).via, "codex exec");
});

test("wait returns when the run is done, with a summary, and 4 when it's stuck", () => {
  const dir = workflowRepo();
  const since = new Date(Date.now() - 1000).toISOString();
  const status = (state) =>
    write(dir, ".codex/autopilot/status.json", JSON.stringify({ slug: "add-badge", state, phase: state === "stuck" ? "2" : "", reason: state === "stuck" ? "phase 2 still needs rework" : "", updated: new Date().toISOString(), phases: { 1: { verdict: "PASS", alignment: "PASS", checks: "pass", ui: "not run" } } }));
  status("done");
  let result = autopilot(dir, ["wait", ".codex/plans/add-badge.md", "--since", since, "--timeout", "30"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Run add-badge: DONE/);
  assert.match(result.stdout, /Phase 1 \(API\): PASS/);
  assert.match(result.stdout, /build the frontend/);
  status("stuck");
  result = autopilot(dir, ["wait", ".codex/plans/add-badge.md", "--since", since, "--timeout", "30"]);
  assert.strictEqual(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /handoff \.codex\/plans\/add-badge\.md --phase 2 --continue/);
});

// ---- explicit alignment verification ----

// A headless-claude stand-in on PATH. It answers the alignment review with PASS and records
// each call (name, start, end) in times.jsonl.
function fakeClaude({ verdict = "PASS", structured = true, status = 0, must = [] } = {}) {
  const bin = tempDir("ccw-claude-");
  const times = path.join(bin, "times.jsonl");
  const fake = path.join(bin, "fake-claude.js");
  fs.writeFileSync(
    fake,
    `const fs = require("fs");
const prompt = fs.readFileSync(0, "utf8");
const name = /UI AUDIT/.test(prompt) ? "ui" : "alignment";
const start = Date.now();
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(times)}, JSON.stringify({ name, args: process.argv.slice(2), prompt, start, end: Date.now() }) + "\\n");
  const output = { result: name === "ui" ? "UI AUDIT: PASS" : "DONE: fallback\\nVERDICT: PASS", structured_output: ${structured} ? name === "ui" ? { checks: [{ item: "badge visible", viewport: "375", status: ${JSON.stringify(verdict)} === "NEEDS REWORK" ? "FAIL" : "PASS", evidence: "snapshot" }], risks: [], polish: ["tighten card spacing"], verdict: ${JSON.stringify(verdict)} } : { done: [{ item: "all", evidence: "src/label.js:1" }], partial: [], missing: [], outOfScope: [], handsOff: [], must: ${JSON.stringify(must)}, unneeded: [], risks: [], verdict: ${JSON.stringify(verdict)} } : undefined };
  process.stdout.write(JSON.stringify(output));
  process.exit(${status});
}, 100);
`,
  );
  // Shaped like npm's shim, which workflow-lib resolves to `node <script>` on Windows.
  if (isWindows) fs.writeFileSync(path.join(bin, "claude.cmd"), `@node "%dp0%\\fake-claude.js" %*\r\n`);
  else {
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
    fs.chmodSync(path.join(bin, "claude"), 0o755);
  }
  const calls = () => (fs.existsSync(times) ? fs.readFileSync(times, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { bin, calls, env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } };
}

// ---- baseline: failures that were there before the task ----

test("diagnostic lines ignore locations, counts and timings, but count repeats", () => {
  const before = lib.diagnosticLines("src/a.ts(10,5): error TS2307: Cannot find module 'exceljs'.\nFound 4 errors in 1 file. Done in 3.2s");
  assert.deepStrictEqual(lib.newFailureLines("src/a.ts(42,5): error TS2307: Cannot find module 'exceljs'.\nFound 5 errors in 1 file. Done in 9.9s", before), []);
  const twice = "src/a.ts(1,1): error TS2307: Cannot find module 'exceljs'.\nsrc/a.ts(9,1): error TS2307: Cannot find module 'exceljs'.";
  assert.deepStrictEqual(lib.newFailureLines(twice, before), ["src/a.ts(9,1): error TS2307: Cannot find module 'exceljs'."]);
  assert.deepStrictEqual(lib.newFailureLines("src/b.ts:3:7 error no-unused-vars", before), ["src/b.ts:3:7 error no-unused-vars"]);
});

const gatePlan = `---
task: fix-label
risk: normal
review: none
ui: no
---

# Fix the label

## Acceptance
- A1: the label reads right

## Phase 1: Label
**Scope:** src/label.js
**Steps:**
1. Fix the label.
**Covers:** A1
**Done when:** the label reads right.
**Gate (must pass):**
- \`node gate.js\`
`;

const oldError = "src/old.ts(1,23): error TS2307: Cannot find module 'exceljs'.";

function twoGatePlan(first, second) {
  return gatePlan.replace("node gate.js", first) + `
**Hands off:** src/label.js exports the updated label.

## Phase 2: Finish the label
**Scope:** src/label.js
**Steps:**
1. Finish the label.
**Covers:** A1
**Done when:** the label is complete.
**Gate (must pass):**
- \`${second}\`
`;
}

// A repo whose gate prints errors.txt and fails when it isn't empty.
function gateRepo(errors, plan = gatePlan) {
  const dir = gitRepo();
  const result = install(dir);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  write(dir, ".codex/plans/fix-label.md", plan);
  write(dir, ".codex/verify.json", JSON.stringify({ checks: [] }));
  write(dir, "gate.js", 'const fs = require("fs");\nconst text = fs.existsSync("errors.txt") ? fs.readFileSync("errors.txt", "utf8") : "";\nprocess.stdout.write(text);\nprocess.exit(text.trim() ? 1 : 0);\n');
  write(dir, "errors.txt", errors);
  return dir;
}

function step(dir, args, env = {}) {
  return autopilot(dir, [args[0], ".codex/plans/fix-label.md", ...args.slice(1)], env);
}

function completion(dir, event, session = "test-session") {
  const result = spawnSync(process.execPath, [path.join(dir, ".codex/hooks/claude-completion-gate.js")], {
    cwd: dir, encoding: "utf8", input: JSON.stringify({ session_id: session, ...event }),
  });
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("normal-risk backend execution requires final Claude QA and makes no Codex audit call", () => {
  const dir = gateRepo("");
  const runtime = fakeCloseTools(fakeClaude());
  const codex = fakeCodex({ execute: true });
  const env = { ...runtime.env, PATH: `${codex.env.PATH.split(path.delimiter)[0]}${path.delimiter}${runtime.env.PATH}` };
  completion(dir, { hook_event_name: "SessionStart" });
  let result = step(dir, ["handoff", "--phase", "1"], env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const closed = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.strictEqual(closed.state, "done");
  assert.match(completion(dir, { hook_event_name: "Stop" }).reason, /audit/);
  const codexArgs = fs.readFileSync(codex.argsFile, "utf8");
  assert.match(fs.readFileSync(codex.argsFile + ".prompt", "utf8"), /Fix in-scope defects[\s\S]*MUST findings from code-audit\.md\. Leave SHOULD findings alone/);
  result = step(dir, ["audit"], env);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /final-qa\.md/);
  write(dir, ".codex/verify/fix-label/final-qa.md", "QA: NEEDS REWORK\n");
  assert.match(step(dir, ["attest", "qa"], env).stderr, /QA: PASS/);
  assert.strictEqual(step(dir, ["audit"], env).status, 1);
  write(dir, ".codex/verify/fix-label/final-qa.md", "QA: PASS\n");
  assert.match(step(dir, ["audit"], env).stderr, /doesn't cover the current tree/, "an unattested PASS doesn't count");
  assert.strictEqual(step(dir, ["attest", "qa"], env).status, 0);
  result = step(dir, ["audit"], env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const audit = JSON.parse(read(dir, ".codex/verify/fix-label/code-audit.json"));
  assert.strictEqual(audit.auditor, "Claude");
  assert.strictEqual(audit.verdict, "PASS");
  assert.match(read(dir, ".codex/verify/fix-label/code-audit.md"), /CODE AUDIT: PASS/);
  assert.strictEqual(fs.readFileSync(codex.argsFile, "utf8"), codexArgs);
  assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/status.json")).auditAttempts || 0, 0);
  assert.deepStrictEqual(completion(dir, { hook_event_name: "Stop" }), {});
  assert.strictEqual(step(dir, ["phase", "1"], env).status, 0);
  const reopened = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.strictEqual(reopened.startTree, closed.startTree);
  assert.strictEqual(reopened.phases["1"], undefined);
  assert.match(step(dir, ["close"], env).stderr, /every phase must pass verification/i);
  assert.match(step(dir, ["audit"], env).stderr, /every backend phase must pass verification/i);
  assert.ok(!fs.existsSync(path.join(dir, ".codex/verify/fix-label/code-audit.json")));
  assert.strictEqual(step(dir, ["verify", "1"], env).status, 0);
  assert.match(step(dir, ["audit"], env).stderr, /final-qa\.md doesn't cover the current tree/, "rework voids the attested QA");
});

test("begin reuses a task branch from the remote default and leaves other branches alone", () => {
  const dir = gateRepo("");
  git(dir, "symbolic-ref", "HEAD", "refs/heads/trunk");
  git(dir, "add", "--", "gate.js");
  git(dir, "commit", "-qm", "initial");
  git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  git(dir, "branch", "task/fix-label");
  git(dir, "branch", "feature/existing");
  const begin = () => {
    const result = step(dir, ["begin"]);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    const status = JSON.parse(read(dir, ".codex/autopilot/status.json"));
    assert.strictEqual(status.branch, git(dir, "branch", "--show-current"));
    return status.branch;
  };
  assert.strictEqual(begin(), "task/fix-label");
  assert.strictEqual(step(dir, ["stop", "--reason", "switching task"]).status, 4);
  assert.strictEqual(step(dir, ["finish"]).status, 0);
  git(dir, "switch", "feature/existing");
  assert.strictEqual(begin(), "feature/existing");
});

test("begin --stay preserves the default branch and repeat begin keeps its options", () => {
  const dir = gateRepo("");
  git(dir, "symbolic-ref", "HEAD", "refs/heads/main");
  const status = () => JSON.parse(read(dir, ".codex/autopilot/status.json"));
  const result = step(dir, ["begin", "--stay"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(git(dir, "branch", "--show-current"), "main");
  const started = status();
  assert.strictEqual(started.branch, "main");
  assert.strictEqual(started.stay, true);
  assert.strictEqual(started.manualTests, false);
  const again = step(dir, ["begin", "--manual-tests"]);
  assert.strictEqual(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /original options \(stay: true, manualTests: false\)/);
  assert.strictEqual(status().startTree, started.startTree);
  assert.strictEqual(status().stay, true);
  assert.strictEqual(status().manualTests, false);
});

test("Claude's commit gate requires a current audit on a non-default branch", () => {
  const dir = gateRepo("");
  git(dir, "symbolic-ref", "HEAD", "refs/heads/main");
  git(dir, "add", "--", "gate.js");
  git(dir, "commit", "-qm", "initial");
  const hook = (command = 'git commit --only -m "verified" -- src/label.js') => {
    const result = spawnSync(process.execPath, [path.join(dir, ".codex/hooks/claude-commit-gate.js")], {
      cwd: dir, encoding: "utf8", input: JSON.stringify({ tool_name: "PowerShell", tool_input: { command } }),
    });
    assert.strictEqual(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).hookSpecificOutput;
  };
  assert.strictEqual(hook(), undefined);
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  const statusFile = ".codex/autopilot/status.json";
  const started = JSON.parse(read(dir, statusFile));
  assert.strictEqual(started.branch, "task/fix-label");
  assert.strictEqual(git(dir, "branch", "--show-current"), started.branch);
  assert.strictEqual(hook("git status"), undefined);
  for (const command of [
    'echo "git commit"', 'echo "a; git commit"', "echo 'line one\ngit commit'", "echo >|git commit",
    "cat <<'END'\ngit commit\nEND", "cat <<-END\n\tgit commit\n\tEND",
    "cat <<FIRST <<SECOND\ngit commit\nFIRST\ngit commit\nSECOND",
    'Write-Output @"\ngit commit\n"@',
  ]) assert.strictEqual(hook(command), undefined, command);
  for (const command of [
    '  GIT_OPTION="value with spaces" git commit -m change', 'echo x && git commit',
    'echo x || git commit', 'echo x; git commit', 'echo x | git commit', '(git commit)',
    "cat <<END\ngit commit\nEND\ngit commit",
  ]) assert.strictEqual(hook(command).permissionDecision, "deny", command);
  assert.match(hook().permissionDecisionReason, /needs a passing final code audit/);
  for (const state of ["paused", "stuck", "failed", "done"]) {
    write(dir, statusFile, JSON.stringify({ ...started, state }));
    const denied = hook("git.exe -c user.name=test commit -m change");
    assert.strictEqual(denied.permissionDecision, "deny");
    assert.match(denied.permissionDecisionReason, /node \.codex\/autopilot\.js audit '\.codex\/plans\/fix-label\.md'/);
  }
  write(dir, "src/label.js", "exports.label = 'staged';\n");
  git(dir, "add", "--", "src/label.js");
  write(dir, "src/label.js", "exports.label = 'audited';\n");
  const plan = ".codex/plans/fix-label.md";
  const auditFile = ".codex/verify/fix-label/code-audit.json";
  const audit = { verdict: "PASS", auditor: "Claude", base: started.startTree, tree: lib.snapshot(dir),
    planHash: lib.fileHash(path.join(dir, plan)), configHash: lib.fileHash(path.join(dir, ".codex/verify.json")) };
  write(dir, auditFile, JSON.stringify(audit));
  assert.strictEqual(hook(), undefined);
  assert.strictEqual(hook('git commit --only -m "verified" -m "Co-Authored-By: Reviewer <reviewer@example.com>" -- src/label.js'), undefined);
  assert.match(hook('git commit -m "uses staged content"').permissionDecisionReason, /standalone git commit --only/);
  assert.match(hook('git switch main && git commit --only -m "change" -- src/label.js').permissionDecisionReason, /standalone git commit --only/);
  assert.match(hook('git commit --only -m "$(echo change)" -- src/label.js').permissionDecisionReason, /standalone git commit --only/);
  const typographicQuotes = 'git commit --only -m "subject\u201d -- src/label.js ; Write-Output \u201ctail" -- src/label.js';
  assert.match(hook(typographicQuotes).permissionDecisionReason, /standalone git commit --only/);
  for (const file of [plan, ".codex/verify.json"]) {
    const original = read(dir, file);
    write(dir, file, `${original}\n`);
    assert.match(hook().permissionDecisionReason, /passing audit is stale/);
    write(dir, file, original);
  }
  write(dir, auditFile, JSON.stringify({ ...audit, base: audit.tree }));
  assert.match(hook().permissionDecisionReason, /passing audit is stale/);
  write(dir, auditFile, JSON.stringify(audit));
  git(dir, "switch", "main");
  assert.match(hook().permissionDecisionReason, /Switch to a task branch/);
  write(dir, statusFile, JSON.stringify({ ...started, branch: "main", stay: true }));
  assert.strictEqual(hook(), undefined);
  write(dir, auditFile, JSON.stringify({ ...audit, configHash: "outdated" }));
  assert.match(hook().permissionDecisionReason, /passing audit is stale/);
  write(dir, auditFile, JSON.stringify(audit));
  write(dir, "src/label.js", "exports.label = 'changed after audit';\n");
  assert.match(hook().permissionDecisionReason, /working tree changed/);
});

test("the installed Git hook accepts only audited changes during an active run in a linked worktree", () => {
  const dir = gateRepo("");
  git(dir, "symbolic-ref", "HEAD", "refs/heads/main");
  git(dir, "add", "--", "gate.js");
  git(dir, "commit", "-qm", "initial");
  const worktree = path.join(path.dirname(dir), `${path.basename(dir)} linked`);
  git(dir, "worktree", "add", "-qb", "task/fix-label", worktree);
  assert.strictEqual(install(worktree, ["--sync"]).status, 0);
  assert.strictEqual(install(dir, ["--codex-only"]).status, 0);

  const plan = ".codex/plans/fix-label.md";
  const status = ".codex/autopilot/status.json";
  const report = ".codex/verify/fix-label/code-audit.json";
  write(worktree, plan, gatePlan);
  const base = lib.snapshot(worktree);
  write(worktree, status, JSON.stringify({ state: "done", plan, slug: "fix-label", startTree: base }));
  const commit = (...args) => spawnSync("git", ["commit", "-qm", "verified", ...args], { cwd: worktree, encoding: "utf8" });
  const denied = (reason, ...args) => {
    const result = commit(...args);
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, reason);
  };
  write(worktree, "gate.js", "// staged, unaudited\n");
  git(worktree, "add", "gate.js");
  write(worktree, "gate.js", "// audited update\n");
  write(worktree, "second.js", "// audited addition\n");
  denied(/needs a passing final code audit/);
  const audit = { verdict: "PASS", auditor: "Claude", base, tree: lib.snapshot(worktree),
    planHash: lib.fileHash(path.join(worktree, plan)), configHash: lib.fileHash(path.join(worktree, ".codex/verify.json")) };
  write(worktree, report, JSON.stringify({ ...audit, verdict: "NEEDS REWORK" }));
  denied(/needs a passing final code audit/);
  write(worktree, report, JSON.stringify({ ...audit, tree: base }));
  denied(/working tree changed/);
  write(worktree, report, JSON.stringify({ ...audit, planHash: "outdated" }));
  denied(/passing audit is stale/);
  write(worktree, report, JSON.stringify(audit));
  denied(/proposed commit contains changes that differ/);
  git(worktree, "symbolic-ref", "HEAD", "refs/heads/master");
  denied(/Switch to a task branch/);
  git(worktree, "symbolic-ref", "HEAD", "refs/heads/task/fix-label");

  const first = commit("--only", "--", "gate.js");
  assert.strictEqual(first.status, 0, first.stderr);
  assert.strictEqual(git(worktree, "show", "HEAD:gate.js"), "// audited update");
  git(worktree, "add", "second.js");
  const second = commit();
  assert.strictEqual(second.status, 0, second.stderr);
  assert.strictEqual(lib.headTree(worktree), audit.tree);
});

test("sync adds the commit gate to an older install and skips a tracked copy", () => {
  const dir = gateRepo("");
  const script = ".codex/hooks/claude-commit-gate.js";
  const settings = ".claude/settings.local.json";
  const config = JSON.parse(read(dir, settings));
  delete config.hooks.PreToolUse;
  write(dir, settings, JSON.stringify(config));
  fs.unlinkSync(path.join(dir, script));
  assert.strictEqual(install(dir, ["--sync"]).status, 0);
  assert.ok(fs.existsSync(path.join(dir, script)));
  assert.strictEqual(JSON.parse(read(dir, settings)).hooks.PreToolUse[0].matcher, "Bash|PowerShell");
  git(dir, "add", "-f", "--", script);
  assert.strictEqual(install(dir, ["--sync"]).status, 0);
  assert.strictEqual(JSON.parse(read(dir, settings)).hooks.PreToolUse, undefined);
});

const highRiskGatePlan = gatePlan.replace("risk: normal", "risk: high");
const auditStatus = ".codex/autopilot/status.json";
const auditReports = ".codex/verify/fix-label";
const wrongLabel = { owner: "Codex", severity: "must", problem: "Wrong label for input X", evidence: "src/label.js:1", proposedFix: "Return right" };

function verifiedAuditRepo() {
  const dir = gateRepo("", highRiskGatePlan);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "exports.label = 'wrong';\n");
  const verified = step(dir, ["verify", "1"], fakeClaude().env);
  assert.strictEqual(verified.status, 0, verified.stdout + verified.stderr);
  return dir;
}

function auditRound(dir) {
  return JSON.parse(read(dir, auditStatus)).auditRound;
}

test("the verifier sends a long alignment prompt to Claude over stdin", () => {
  const dir = gateRepo("", highRiskGatePlan);
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  const value = "x".repeat(41000) + " end of the prompt";
  write(dir, "src/label.js", `exports.label = '${value}';\n`);
  const claude = fakeClaude();
  const result = step(dir, ["verify", "1"], claude.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const [call] = claude.calls();
  assert.ok(call.prompt.includes(value));
  assert.strictEqual(call.args[call.args.indexOf("-p") + 1], "--model");
});

test("the visible Codex audit covers committed work and a SHOULD report passes all gates until edits", () => {
  const dir = gateRepo("", highRiskGatePlan);
  // Model a checkpoint committed by an older installation without the Git hook.
  fs.unlinkSync(path.resolve(dir, git(dir, "rev-parse", "--git-path", "hooks"), "pre-commit"));
  completion(dir, { hook_event_name: "SessionStart" });
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "exports.label = 'right';\n");
  assert.strictEqual(step(dir, ["verify", "1"], fakeClaude().env).status, 0);
  git(dir, "add", "src/label.js");
  git(dir, "commit", "-qm", "backend checkpoint");
  write(dir, "src/second.js", "exports.other = 'also right';\n");
  git(dir, "add", "src/second.js");
  write(dir, "src/Page.jsx", "export default () => <p>right</p>;\n");
  write(dir, "src/components/page.ts", "export const label = 'right';\n");
  assert.match(step(dir, ["audit"]).stderr, /Frontend files changed/);
  write(dir, ".codex/verify/fix-label/final-ui-audit.md", "UI AUDIT: PASS\n");
  assert.match(step(dir, ["audit"]).stderr, /attest .* ui after the UI audit passes/);
  assert.strictEqual(step(dir, ["attest", "ui"]).status, 0);
  const finding = { owner: "Codex", severity: "should", problem: "Label could use another test", evidence: "src/label.js:1", proposedFix: "Add a label test" };
  const codex = fakeCodex({ threads: [liveThread(liveId, dir)], audit: { verdict: "NEEDS REWORK", findings: [finding] } });
  const result = step(dir, ["audit"], { ...codex.env, CCW_WAIT_POLL_MS: "10" });
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Code audit running visibly/);
  assert.match(fs.readFileSync(codex.argsFile, "utf8"), /--resume/);
  const diff = read(dir, ".codex/verify/fix-label/task.diff");
  assert.match(diff, /src\/label.js/);
  assert.doesNotMatch(diff, /src\/(?:Page\.jsx|components\/page\.ts)/);
  assert.match(read(dir, ".codex/verify/fix-label/code-audit-request.md"), /Frontend work belongs to Claude and is out of scope/);
  assert.match(read(dir, `${auditReports}/code-audit.md`), /SHOULD Codex: Label could use another test/);
  const report = JSON.parse(read(dir, `${auditReports}/code-audit.json`));
  assert.strictEqual(report.verdict, "PASS");
  assert.deepStrictEqual(report.findings, [finding]);
  write(dir, auditStatus, JSON.stringify({ ...JSON.parse(read(dir, auditStatus)), state: "done" }));
  const gate = path.join(dir, ".codex/hooks/claude-commit-gate.js");
  const claudeGate = () => spawnSync(process.execPath, [gate], {
    cwd: dir, encoding: "utf8", input: JSON.stringify({ tool_name: "Bash", tool_input: { command: 'git commit --only -m "verified" -- src/second.js' } }),
  });
  const gitGate = () => spawnSync(process.execPath, [gate, "--git"], { cwd: dir, encoding: "utf8" });
  assert.deepStrictEqual(completion(dir, { hook_event_name: "Stop" }), {});
  assert.deepStrictEqual(JSON.parse(claudeGate().stdout), {});
  const accepted = gitGate();
  assert.strictEqual(accepted.status, 0, accepted.stderr);
  write(dir, "src/label.js", "exports.label = 'wrong again';\n");
  assert.strictEqual(completion(dir, { hook_event_name: "Stop" }).decision, "block");
  assert.match(JSON.parse(claudeGate().stdout).hookSpecificOutput.permissionDecisionReason, /working tree changed/);
  const rejected = gitGate();
  assert.strictEqual(rejected.status, 1);
  assert.match(rejected.stderr, /working tree changed/);
  assert.ok(!completion(dir, { hook_event_name: "Stop", stop_hook_active: true }).decision, "no infinite Stop loop");
  const invalid = fakeCodex({ threads: [liveThread(liveId, dir)], audit: { verdict: "PASS" } });
  const retried = step(dir, ["audit"], invalid.env);
  assert.strictEqual(retried.status, 0, retried.stdout + retried.stderr);
  assert.match(retried.stdout, /invalid findings.*Retrying the read-only audit headlessly/);
});

test("a failed audit queue falls back to a read-only exec", () => {
  const dir = gateRepo("", highRiskGatePlan);
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "exports.label = 'right';\n");
  assert.strictEqual(step(dir, ["verify", "1"], fakeClaude().env).status, 0);
  const codex = fakeCodex({ threads: [liveThread(liveId, dir)], queueCode: 1 });
  const result = step(dir, ["audit"], { ...codex.env, CCW_WAIT_POLL_MS: "10" });
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Could not queue and resume.*Running headlessly/);
  assert.match(result.stdout, /Final code audit started/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(codex.argsFile, "utf8")).slice(0, 6), ["exec", "--sandbox", "read-only", "-c", "approval_policy=never", "--ephemeral"]);
  const final = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.strictEqual(final.step, "audited");
  assert.strictEqual(final.auditVerdict, "PASS");
});

test("MUST audit findings block a reviewer PASS and stop after two reworks", () => {
  const dir = verifiedAuditRepo();
  const codex = fakeCodex({ review: { verdict: "PASS", findings: [wrongLabel] } });
  for (let n = 0; n < 3; n++) assert.strictEqual(step(dir, ["audit"], codex.env).status, 3);
  assert.match(read(dir, `${auditReports}/code-audit.md`), /MUST Codex: Wrong label/);
  assert.strictEqual(step(dir, ["audit"], codex.env).status, 4);
  const statusFile = ".codex/autopilot/status.json";
  const stuck = JSON.parse(read(dir, statusFile));
  assert.strictEqual(stuck.state, "stuck");
  assert.strictEqual(stuck.auditAttempts, 3);
  const passing = fakeCodex();
  const retried = step(dir, ["audit", "--retry"], passing.env);
  assert.strictEqual(retried.status, 0, retried.stdout + retried.stderr);
  const resumed = JSON.parse(read(dir, statusFile));
  assert.strictEqual(resumed.state, "running");
  assert.strictEqual(resumed.reason, "");
  assert.strictEqual(resumed.auditAttempts, 1);
  assert.strictEqual(resumed.startTree, stuck.startTree);
  assert.deepStrictEqual(resumed.phases, stuck.phases);
  assert.strictEqual(resumed.auditVerdict, "PASS");
});

test("NEEDS REWORK without findings and a tree changing during audit leave no conclusive round", () => {
  const dir = verifiedAuditRepo();
  const empty = fakeCodex({ review: { verdict: "NEEDS REWORK", findings: [] } });
  const inconclusive = step(dir, ["audit"], empty.env);
  assert.strictEqual(inconclusive.status, 3, inconclusive.stdout + inconclusive.stderr);
  assert.strictEqual(auditRound(dir), undefined);
  const changesTree = fakeCodex({ auditEdit: { file: "src/label.js", text: "exports.label = 'changed during audit';\n" } });
  const changed = step(dir, ["audit"], changesTree.env);
  assert.strictEqual(changed.status, 3, changed.stdout + changed.stderr);
  assert.match(changed.stdout, /Working tree changed during audit/);
  assert.strictEqual(auditRound(dir), undefined);
});

test("a conclusive audit round survives phase rework and supplies only the later backend diff", () => {
  const dir = verifiedAuditRepo();
  const first = step(dir, ["audit"], fakeCodex({ review: { verdict: "NEEDS REWORK", findings: [wrongLabel] } }).env);
  assert.strictEqual(first.status, 3, first.stdout + first.stderr);
  const previous = auditRound(dir);
  assert.deepStrictEqual(previous, {
    base: JSON.parse(read(dir, auditStatus)).startTree,
    tree: lib.snapshot(dir),
    planHash: lib.fileHash(path.join(dir, ".codex/plans/fix-label.md")),
    configHash: lib.fileHash(path.join(dir, ".codex/verify.json")),
    findings: [wrongLabel],
  });
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  assert.ok(!fs.existsSync(path.join(dir, auditReports, "code-audit.json")));
  assert.deepStrictEqual(auditRound(dir), previous);
  write(dir, "src/fix.js", "exports.fix = () => 'right';\n");
  assert.strictEqual(step(dir, ["verify", "1"], fakeClaude().env).status, 0);
  write(dir, "src/Page.jsx", "export default () => <p>right</p>;\n");
  write(dir, `${auditReports}/final-ui-audit.md`, "UI AUDIT: PASS\n");
  assert.strictEqual(step(dir, ["attest", "ui"]).status, 0);

  const inconclusive = fakeCodex({ review: { verdict: "NEEDS REWORK", findings: [] } });
  const second = step(dir, ["audit"], inconclusive.env);
  assert.strictEqual(second.status, 3, second.stdout + second.stderr);
  assert.match(read(dir, `${auditReports}/code-audit.md`), /## Findings from the last conclusive round\r?\n\r?\n- MUST Codex: Wrong label for input X[\s\S]*CODE AUDIT: NEEDS REWORK/);
  assert.deepStrictEqual(JSON.parse(read(dir, `${auditReports}/code-audit.json`)).findings, []);
  const prompt = fs.readFileSync(inconclusive.argsFile + ".prompt", "utf8");
  assert.match(prompt, /earlier finding that is still open, with its severity/);
  assert.match(prompt, /"severity": "must"[\s\S]*Wrong label for input X/);
  assert.match(prompt, /new problems caused by the later changes/);
  assert.match(prompt, /unchanged callers and contracts and cite those files/);
  assert.match(prompt, /Frontend work belongs to Claude and is out of scope/);
  assert.match(prompt, /code-audit-since\.diff/);
  assert.doesNotMatch(prompt, /task\.diff/);
  const since = read(dir, `${auditReports}/code-audit-since.diff`);
  assert.match(since, /src\/fix\.js/);
  assert.doesNotMatch(since, /src\/(?:label\.js|Page\.jsx)/);
  assert.match(read(dir, `${auditReports}/task.diff`), /src\/label\.js/);
  assert.deepStrictEqual(auditRound(dir), previous);

  const third = step(dir, ["audit"], fakeCodex().env);
  assert.strictEqual(third.status, 0, third.stdout + third.stderr);
  assert.doesNotMatch(read(dir, `${auditReports}/code-audit.md`), /Wrong label for input X/);
  assert.strictEqual(auditRound(dir).tree, lib.snapshot(dir));
  assert.deepStrictEqual(auditRound(dir).findings, []);
  assert.strictEqual(step(dir, ["close"], fakeCloseTools(fakeClaude()).env).status, 0);
  assert.strictEqual(step(dir, ["finish"]).status, 0);
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(auditRound(dir), undefined);
});

for (const input of [".codex/plans/fix-label.md", ".codex/verify.json"]) {
  test(`changing ${input} requires begin again and restarts the full audit`, () => {
    const dir = verifiedAuditRepo();
    const codex = fakeCodex({ review: { verdict: "NEEDS REWORK", findings: [wrongLabel] } });
    const first = step(dir, ["audit"], codex.env);
    assert.strictEqual(first.status, 3, first.stdout + first.stderr);
    const previous = auditRound(dir);
    write(dir, input, read(dir, input) + "\n");
    const refused = step(dir, ["audit"], codex.env);
    assert.strictEqual(refused.status, 1);
    assert.match(refused.stderr, /changed since begin/);
    assert.deepStrictEqual(auditRound(dir), previous);
    const begun = step(dir, ["begin"]);
    assert.strictEqual(begun.status, 0, begun.stdout + begun.stderr);
    assert.match(begun.stdout, /kept its starting snapshot/);
    const full = fakeCodex();
    const result = step(dir, ["audit"], full.env);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    const prompt = fs.readFileSync(full.argsFile + ".prompt", "utf8");
    assert.match(prompt, /task\.diff/);
    assert.doesNotMatch(prompt, /code-audit-since\.diff|Earlier findings/);
    assert.match(read(dir, `${auditReports}/task.diff`), /src\/label\.js/);
    assert.strictEqual(auditRound(dir).base, previous.base);
  });
}

test("audit retry recovers an interrupted lock takeover and keeps live owners", async () => {
  const dir = gateRepo("", highRiskGatePlan);
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "exports.label = 'right';\n");
  assert.strictEqual(step(dir, ["verify", "1"], fakeClaude().env).status, 0);
  const statusFile = ".codex/autopilot/status.json";
  const active = { ...JSON.parse(read(dir, statusFile)), state: "done", step: "audit", auditAttempts: 3 };
  write(dir, statusFile, JSON.stringify(active));
  const lockFile = ".codex/autopilot/execution.lock";
  const lock = { pid: process.pid, plan: active.plan, command: "audit" };
  write(dir, lockFile, JSON.stringify(lock));
  const codex = fakeCodex();
  const busy = step(dir, ["audit", "--retry"], codex.env);
  assert.strictEqual(busy.status, 1);
  assert.match(busy.stderr, /already active/);
  assert.deepStrictEqual(JSON.parse(read(dir, lockFile)), lock);
  const stopped = spawn(process.execPath, ["-e", ""]);
  await new Promise((resolve, reject) => { stopped.once("close", resolve); stopped.once("error", reject); });
  write(dir, lockFile, JSON.stringify({ ...lock, pid: stopped.pid }));
  write(dir, `${lockFile}.recovery`, "");
  const retried = step(dir, ["audit", "--retry"], codex.env);
  assert.strictEqual(retried.status, 0, retried.stdout + retried.stderr);
  assert.match(retried.stdout, /Recovered the execution lock/);
  const resumed = JSON.parse(read(dir, statusFile));
  assert.strictEqual(resumed.state, "running");
  assert.strictEqual(resumed.startTree, active.startTree);
  assert.deepStrictEqual(resumed.phases, active.phases);
  assert.strictEqual(resumed.auditAttempts, 1);

  const ownerFile = `${lockFile}/execution-owner-live.json`;
  write(dir, ownerFile, JSON.stringify(lock));
  assert.match(step(dir, ["audit", "--retry"], codex.env).stderr, /already active/);
  assert.deepStrictEqual(JSON.parse(read(dir, ownerFile)), lock);
  write(dir, ownerFile, JSON.stringify({ ...lock, pid: stopped.pid }));
  const recoveredOwner = step(dir, ["audit"], codex.env);
  assert.strictEqual(recoveredOwner.status, 0, recoveredOwner.stdout + recoveredOwner.stderr);
  assert.match(recoveredOwner.stdout, /Recovered the execution lock/);

  fs.mkdirSync(path.join(dir, lockFile));
  const recoveredEmpty = step(dir, ["audit", "--retry"], codex.env);
  assert.strictEqual(recoveredEmpty.status, 0, recoveredEmpty.stdout + recoveredEmpty.stderr);
  assert.ok(!fs.existsSync(path.join(dir, lockFile)));
});

test("frontend-only plans require Playwright and Claude QA even with review: codex", () => {
  const dir = workflowRepo();
  write(dir, ".codex/plans/add-badge.md", goodPlan.slice(0, goodPlan.indexOf("## Phase 1")).replace("review: none", "review: codex").replace("**Covers:** A1", "**Covers:** A1, A2"));
  completion(dir, { hook_event_name: "SessionStart" });
  const plan = ".codex/plans/add-badge.md";
  assert.strictEqual(autopilot(dir, ["check", plan]).status, 0);
  assert.strictEqual(autopilot(dir, ["begin", plan]).status, 0);
  write(dir, "src/Page.jsx", "export default () => <p>Badge</p>;\n");
  const codex = fakeCodex();
  assert.strictEqual(autopilot(dir, ["audit", plan], codex.env).status, 1);
  write(dir, ".codex/verify/add-badge/final-ui-audit.md", "UI AUDIT: PASS\n");
  assert.strictEqual(autopilot(dir, ["attest", plan, "ui"]).status, 0);
  assert.strictEqual(autopilot(dir, ["audit", plan], codex.env).status, 1);
  write(dir, ".codex/verify/add-badge/final-qa.md", "QA: PASS\n");
  assert.strictEqual(autopilot(dir, ["attest", plan, "qa"]).status, 0);
  const result = autopilot(dir, ["audit", plan], codex.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.ok(!fs.existsSync(codex.argsFile));
  assert.deepStrictEqual(completion(dir, { hook_event_name: "Stop" }), {});
});

test("the completion gate allows ad-hoc edits, blocks an unaudited run, reports blockers and stops after finish", () => {
  const dir = gateRepo("");
  completion(dir, { hook_event_name: "SessionStart" });
  write(dir, "src/adhoc.js", "exports.fix = 1;\n");
  assert.deepStrictEqual(completion(dir, { hook_event_name: "Stop" }), {}, "no run: ad-hoc edits are allowed");
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.deepStrictEqual(completion(dir, { hook_event_name: "Stop" }), {}, "a running phase isn't complete yet");
  const statusFile = ".codex/autopilot/status.json";
  write(dir, statusFile, JSON.stringify({ ...JSON.parse(read(dir, statusFile)), state: "done" }));
  write(dir, "src/label.js", "exports.label = 'unaudited';\n");
  assert.match(completion(dir, { hook_event_name: "Stop" }).reason, /audit/);
  write(dir, statusFile, JSON.stringify({ ...JSON.parse(read(dir, statusFile)), state: "stuck", reason: "missing credentials" }));
  assert.match(completion(dir, { hook_event_name: "Stop" }).systemMessage, /missing credentials/);
  assert.strictEqual(step(dir, ["finish"]).status, 0);
  assert.ok(fs.existsSync(path.join(dir, ".codex/autopilot/fix-label.status.json")));
  assert.deepStrictEqual(completion(dir, { hook_event_name: "Stop" }), {}, "finish switches the gate off");
});

test("session discovery accepts a CLI opened in a repository subfolder, not another worktree", () => {
  const dir = gitRepo();
  fs.mkdirSync(path.join(dir, "backend"));
  const match = lib.pickCodexSession([liveThread(liveId, path.join(dir, "backend"), { source: "cli" })], dir);
  assert.strictEqual(match.session.id, liveId);
  const other = gitRepo();
  assert.strictEqual(lib.pickCodexSession([liveThread(liveId, other)], dir).session, null);
  assert.strictEqual(lib.pickCodexSession([liveThread(liveId, path.join(process.cwd(), "missing-session-directory"))], process.cwd()).session, null);
});

test("dispatch locks, invalid audit responses and changed inputs fail closed", () => {
  const dir = gateRepo("", highRiskGatePlan);
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  write(dir, ".codex/autopilot/execution.lock", "busy");
  const codex = fakeCodex();
  let result = step(dir, ["handoff", "--phase", "1"], codex.env);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /already active/);
  assert.ok(!fs.existsSync(codex.argsFile));
  fs.unlinkSync(path.join(dir, ".codex/autopilot/execution.lock"));
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "exports.label = 'right';\n");
  assert.strictEqual(step(dir, ["verify", "1"], fakeClaude().env).status, 0);
  const { severity, ...missingSeverity } = wrongLabel;
  const broken = fakeCodex({ review: { verdict: "PASS", findings: [missingSeverity] } });
  result = step(dir, ["audit"], broken.env);
  assert.strictEqual(result.status, 1);
  assert.strictEqual((result.stdout.match(/Retrying the read-only audit headlessly/g) || []).length, 1);
  assert.match(result.stderr, /failed after a headless retry/);
  assert.ok(!fs.existsSync(path.join(dir, ".codex/verify/fix-label/code-audit.json")));
  assert.strictEqual(auditRound(dir), undefined);
  write(dir, ".codex/verify.json", '{"checks": [], "baseline": false}');
  result = step(dir, ["audit"], codex.env);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /changed since begin/);
});

test("completion hooks are installed idempotently and single-agent modes make no Codex call", () => {
  const dir = gateRepo("");
  const settings = () => JSON.parse(read(dir, ".claude/settings.local.json"));
  assert.ok(settings().hooks.SessionStart.some((group) => group.hooks.some((hook) => /completion-gate/.test(hook.command))));
  assert.ok(settings().hooks.Stop.some((group) => group.hooks.some((hook) => /completion-gate/.test(hook.command))));
  const before = read(dir, ".claude/settings.local.json");
  assert.strictEqual(install(dir).status, 0);
  assert.strictEqual(read(dir, ".claude/settings.local.json"), before);
  assert.strictEqual(install(dir, ["--claude-only"]).status, 0);
  assert.ok(!(settings().hooks.Stop || []).some((group) => group.hooks.some((hook) => /completion-gate/.test(hook.command))));
  assert.deepStrictEqual(completion(dir, { hook_event_name: "Stop" }), {});
  assert.strictEqual(install(dir, ["--codex-only"]).status, 0);
  assert.deepStrictEqual(completion(dir, { hook_event_name: "Stop" }), {});
  assert.strictEqual(install(dir, ["--dual"]).status, 0);
  assert.strictEqual(JSON.parse(read(dir, ".codex/workflow-manifest.json")).mode, "dual");
  assert.match(completion(dir, { hook_event_name: "SessionStart" }).hookSpecificOutput.additionalContext, /route backend/);
  assert.strictEqual(install(dir, ["--dual", "--claude-only"]).status, 1);
});

test("begin records a baseline, and a gate failing only with those errors doesn't block", () => {
  const dir = gateRepo(`${oldError}\nFound 1 error.\n`);
  const claude = fakeClaude();
  let result = step(dir, ["begin"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /baseline: "node gate\.js" already fails before the task/);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "module.exports = 'right';\n");
  // The same error, moved to another line, is still the pre-existing one.
  write(dir, "errors.txt", `${oldError.replace("(1,23)", "(7,23)")}\nFound 1 error.\n`);
  result = step(dir, ["verify", "1"], claude.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /fails only with errors that were there before the task started; not blocking/);
  assert.match(result.stdout, /VERDICT: PASS/);
  const status = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.deepStrictEqual(status.phases["1"].preexisting, ["node gate.js"]);
});

test("begin --manual-tests skips the baseline and commands while alignment and audit still run", () => {
  const dir = gateRepo("", highRiskGatePlan);
  const marker = ".codex/autopilot/gate-ran";
  write(dir, "gate.js", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); process.exit(1);\n`);
  write(dir, ".codex/verify.json", JSON.stringify({ checks: ["node gate.js --check"] }));
  const baseline = lib.baselinePath(dir, "fix-label");
  write(dir, path.relative(dir, baseline), "{}");
  const status = () => JSON.parse(read(dir, ".codex/autopilot/status.json"));
  const begun = step(dir, ["begin", "--manual-tests"]);
  assert.strictEqual(begun.status, 0, begun.stdout + begun.stderr);
  assert.match(begun.stdout, /baseline: off \(manual tests\)/);
  assert.strictEqual(status().manualTests, true);
  assert.strictEqual(status().stay, false);
  assert.ok(!fs.existsSync(baseline));
  const again = step(dir, ["begin"]);
  assert.strictEqual(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /original options \(stay: false, manualTests: true\)/);
  assert.strictEqual(status().manualTests, true);

  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "module.exports = 'right';\n");
  const claude = fakeClaude();
  const verified = step(dir, ["verify", "1"], claude.env);
  assert.strictEqual(verified.status, 0, verified.stdout + verified.stderr);
  assert.match(verified.stdout, /gate\/check: skipped \(manual tests; the user runs them\)/);
  assert.match(verified.stdout, /VERDICT: PASS/);
  assert.strictEqual(status().phases["1"].checks, "manual");
  assert.match(claude.calls()[0].prompt, /Gate\/check result: Tests were not run by autopilot\. The user runs them manually\./);

  const codex = fakeCodex({ threads: [liveThread(liveId, dir)], audit: { verdict: "PASS", findings: [] } });
  const audited = step(dir, ["audit"], { ...codex.env, CCW_WAIT_POLL_MS: "10" });
  assert.strictEqual(audited.status, 0, audited.stdout + audited.stderr);
  assert.match(audited.stdout, /gate\/check: skipped \(manual tests; the user runs them\)/);
  assert.match(audited.stdout, /CODE AUDIT: PASS/);
  const prompt = read(dir, ".codex/verify/fix-label/code-audit-request.md");
  assert.match(prompt, /Tests were not run by autopilot\. The user runs them manually\./);
  assert.doesNotMatch(prompt, /Checks already ran/);
  assert.strictEqual(status().checked, undefined);
  assert.ok(!fs.existsSync(path.join(dir, marker)));
});

for (const cmd of ["npm run test", "npm run-script test"]) test(`baseline normalizes a failing ${cmd} check so verify reports it as preexisting`, () => {
  const dir = gateRepo("");
  write(dir, "package.json", JSON.stringify({ name: "baseline-test", version: "1.0.0", scripts: { test: "node check.js" } }));
  write(dir, "check.js", `process.stdout.write(${JSON.stringify(oldError)}); process.exit(1);\n`);
  write(dir, ".codex/verify.json", JSON.stringify({ checks: [cmd] }));
  const begun = step(dir, ["begin"]);
  assert.strictEqual(begun.status, 0, begun.stdout + begun.stderr);
  const baseline = lib.readBaseline(dir, "fix-label");
  assert.strictEqual(baseline.commands["npm test"].ok, false);
  assert.ok(!Object.hasOwn(baseline.commands, cmd));
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "module.exports = 'right';\n");
  const result = step(dir, ["verify", "1"], fakeClaude().env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /npm test fails only with errors that were there before the task started; not blocking/);
  assert.match(result.stdout, /VERDICT: PASS/);
  assert.deepStrictEqual(JSON.parse(read(dir, ".codex/autopilot/status.json")).phases["1"].preexisting, ["npm test"]);
});

function localFailingCheck(dir) {
  const count = ".codex/autopilot/tool-count.txt";
  const name = "ccw-check";
  write(dir, "package.json", JSON.stringify({ scripts: { test: name } }));
  write(dir, ".codex/verify.json", "{}");
  write(dir, "errors.txt", oldError);
  write(dir, "check.js", `const fs = require("fs");\nfs.appendFileSync(${JSON.stringify(count)}, "x");\nprocess.stdout.write(fs.readFileSync("errors.txt", "utf8")); process.exitCode = 1;\n`);
  const bin = `node_modules/.bin/${name}`;
  write(dir, bin, '#!/bin/sh\nexec node "$(dirname "$0")/../../check.js" "$@"\n');
  fs.chmodSync(path.join(dir, bin), 0o755);
  if (isWindows) write(dir, `${bin}.cmd`, '@node "%~dp0..\\..\\check.js" %*\r\n');
  return () => read(dir, count);
}

test("a failing runner gate and project check share one baseline across phases", () => {
  const dir = gateRepo("", twoGatePlan("npx ccw-check", "npm test"));
  const runs = localFailingCheck(dir);
  const first = step(dir, ["phase", "1"]);
  assert.strictEqual(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /baseline: running 1 gate\/check command/);
  assert.strictEqual(runs(), "x");
  for (const phase of ["1", "2"]) {
    if (phase === "2") assert.strictEqual(step(dir, ["phase", phase]).status, 0);
    write(dir, "src/label.js", `module.exports = ${phase};\n`);
    const result = step(dir, ["verify", phase], fakeClaude().env);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /npm test fails only with errors that were there before the task started/);
    assert.doesNotMatch(result.stdout, /gate\/check: npx ccw-check/);
  }
  assert.strictEqual(runs(), "xxx");
});

test("different phase gates keep their own baseline when there are no project checks", () => {
  const dir = gateRepo("", twoGatePlan("npx ccw-check", "npm test"));
  const runs = localFailingCheck(dir);
  write(dir, ".codex/verify.json", '{"checks":[]}');
  const first = step(dir, ["phase", "1"]);
  assert.strictEqual(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /baseline: running 2 gate\/check commands?/);
  assert.strictEqual(runs(), "xx");
  const baseline = lib.readBaseline(dir, "fix-label").commands;
  assert.strictEqual(baseline["npx ccw-check"].ok, false);
  assert.strictEqual(baseline["npm test"].ok, false);
  assert.notDeepStrictEqual(baseline["npx ccw-check"].lines, baseline["npm test"].lines);

  const claude = fakeClaude();
  for (const [phase, gate] of [["1", "npx ccw-check"], ["2", "npm test"]]) {
    if (phase === "2") assert.strictEqual(step(dir, ["phase", phase]).status, 0);
    write(dir, "src/label.js", `module.exports = ${phase};\n`);
    const result = step(dir, ["verify", phase], claude.env);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`${gate} fails only with errors that were there before the task started`));
  }
  write(dir, "errors.txt", `${oldError}\nNew tool diagnostic\n`);
  const result = step(dir, ["verify", "2"], claude.env);
  assert.strictEqual(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout, /New since the task started:\nNew tool diagnostic/);
});

test("a runner gate keeps its baseline credit when the matching script changes", () => {
  const dir = gateRepo("", gatePlan.replace("node gate.js", "npx ccw-check"));
  const runs = localFailingCheck(dir);
  const begun = step(dir, ["begin"]);
  assert.strictEqual(begun.status, 0, begun.stdout + begun.stderr);
  assert.strictEqual(runs(), "x");
  const baseline = lib.readBaseline(dir, "fix-label").commands;
  assert.strictEqual(baseline["npm test"].ok, false);
  assert.deepStrictEqual(baseline["npx ccw-check"], baseline["npm test"]);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "package.json", JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  const result = step(dir, ["verify", "1"], fakeClaude().env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /npx ccw-check fails only with errors that were there before the task started/);
  assert.match(result.stdout, /gate\/check: npm test/);
  assert.strictEqual(runs(), "xx");
});

test("a gate with a new failure exits 2 and lists what's new; the 3rd failure stops the run", () => {
  const dir = gateRepo(`${oldError}\n`);
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "errors.txt", `${oldError}\nsrc/label.js(2,1): error TS2322: Type 'number' is not assignable to type 'string'.\n`);
  let result = step(dir, ["verify", "1"]);
  assert.strictEqual(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout, /GATE FAILED \(try 1 of 3\)/);
  assert.match(result.stdout, /New since the task started:\nsrc\/label\.js\(2,1\): error TS2322/);
  assert.match(result.stdout, /autopilot\.js stop \.codex\/plans\/fix-label\.md --reason/);
  assert.strictEqual(step(dir, ["verify", "1"]).status, 2);
  result = step(dir, ["verify", "1"]);
  assert.strictEqual(result.status, 4, result.stdout + result.stderr);
  const status = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.strictEqual(status.state, "stuck");
  assert.match(status.reason, /still fails after 3 tries/);
});

test("stop marks the run stuck with Codex's reason, and wait reports it", () => {
  const dir = gateRepo("");
  const since = new Date(Date.now() - 1000).toISOString();
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  let result = step(dir, ["stop", "--reason", "needs the exceljs package installed"]);
  assert.strictEqual(result.status, 4, result.stdout + result.stderr);
  const status = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.strictEqual(status.state, "stuck");
  assert.match(status.reason, /needs the exceljs package installed \(at phase 1, step implement\)/);
  result = step(dir, ["wait", "--since", since, "--timeout", "30"]);
  assert.strictEqual(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /STUCK -- needs the exceljs package installed/);
});

// A run that began and is still "running", handed off to Codex session `thread`.
function runningRepo(thread) {
  const dir = gateRepo("");
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  const at = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  write(dir, ".codex/autopilot/handoff.json", JSON.stringify({ slug: "fix-label", plan: ".codex/plans/fix-label.md", via: "codex queue", thread, at }));
  return dir;
}

const fastWait = { CCW_WAIT_POLL_MS: "100", CCW_WAIT_CHECK_MS: "200", CCW_WAIT_QUIET_MS: "1", CCW_WAIT_GRACE_MS: "1" };

test("wait gives a queued turn time to start and preserves the status at the startup deadline", () => {
  const dir = runningRepo(liveId);
  const statusFile = ".codex/autopilot/status.json";
  const handoffFile = ".codex/autopilot/handoff.json";
  const status = read(dir, statusFile);
  const before = "An earlier turn finished.";
  const messages = (text) => [{ items: [{ type: "agentMessage", text }] }];
  const codex = fakeCodex({ threads: [liveThread(liveId, dir, { turns: messages(before) })] });
  const handoff = JSON.parse(read(dir, handoffFile));
  write(dir, handoffFile, JSON.stringify({ ...handoff, at: JSON.parse(status).updated, lastMessageHash: lib.textHash(before) }));

  const env = { ...codex.env, ...fastWait, CCW_WAIT_START_MS: "1800" };
  const short = step(dir, ["wait", "--timeout", "0.6"], env);
  assert.strictEqual(short.status, 6, short.stdout + short.stderr);
  assert.strictEqual(read(dir, statusFile), status);
  fs.writeFileSync(codex.threadsFile, "[]");
  const expired = step(dir, ["wait", "--timeout", "5"], env);
  assert.strictEqual(expired.status, 4, expired.stdout + expired.stderr);
  assert.match(expired.stdout, /NOT STARTED/);
  assert.strictEqual(read(dir, statusFile), status);

  fs.writeFileSync(codex.threadsFile, JSON.stringify([liveThread(liveId, dir, { turns: messages("The new turn stopped.") })]));
  const stopped = step(dir, ["wait", "--timeout", "5"], { ...env, CCW_WAIT_START_MS: "600000" });
  assert.strictEqual(stopped.status, 4, stopped.stdout + stopped.stderr);
  assert.match(stopped.stdout, /STUCK -- Codex stopped without finishing/);
  assert.match(stopped.stdout, /The new turn stopped/);
});

test("wait reports a system error before a queued turn starts", () => {
  const dir = runningRepo(liveId);
  const handoffFile = ".codex/autopilot/handoff.json";
  const handoff = JSON.parse(read(dir, handoffFile));
  write(dir, handoffFile, JSON.stringify({ ...handoff, at: JSON.parse(read(dir, ".codex/autopilot/status.json")).updated }));
  const codex = fakeCodex({ threads: [liveThread(liveId, dir, { status: { type: "systemError" } })] });
  const result = step(dir, ["wait", "--timeout", "2"], { ...codex.env, ...fastWait, CCW_WAIT_GRACE_MS: "600000" });
  assert.strictEqual(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /Codex reported a system error/);
});

for (const action of ["stop", "interrupt"]) test(`${action} stops a running check and clears the verifier`, async () => {
  const dir = gateRepo("");
  const root = ".codex/autopilot";
  const marks = `${root}/check-heartbeat.txt`;
  write(dir, ".codex/verify.json", JSON.stringify({ checks: [], baseline: false }));
  write(dir, "gate.js", `const fs = require("node:fs");
const pulse = () => fs.appendFileSync(${JSON.stringify(marks)}, "x");
pulse();
setInterval(pulse, 25);
setTimeout(() => process.exit(1), 15000);
`);
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  const plan = ".codex/plans/fix-label.md";
  const at = new Date(Date.now() - 1000).toISOString();
  write(dir, `${root}/handoff.json`, JSON.stringify({ slug: "fix-label", plan, via: "codex queue", thread: liveId, at }));
  const worker = spawn(process.execPath, [".codex/autopilot.js", "verify", plan, "1"], { cwd: dir, stdio: "ignore" });
  const finished = new Promise((resolve, reject) => { worker.once("close", resolve); worker.once("error", reject); });
  try {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(path.join(dir, marks))) {
      assert.ok(Date.now() < deadline, "the check must start before it can be stopped");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.strictEqual(JSON.parse(read(dir, `${root}/status.json`)).verifyPid, worker.pid);
    let result;
    if (action === "stop") {
      result = step(dir, ["stop", "--reason", "operator stopped the check"]);
    } else {
      const codex = fakeCodex({ threads: [liveThread(liveId, dir, { status: { type: "active", activeFlags: ["waitingOnApproval"] } })] });
      const env = { ...process.env, ...codex.env, ...fastWait, CCW_WAIT_GRACE_MS: "600000", CCW_WAIT_CHECK_MS: "600000" };
      const waiter = spawn(process.execPath, [".codex/autopilot.js", "wait", plan, "--timeout", "4"], { cwd: dir, env });
      let stdout = "";
      const observed = new Promise((resolve) => waiter.stdout.on("data", (chunk) => {
        stdout += chunk;
        if (stdout.includes("waiting for your approval")) resolve(true);
      }));
      waiter.stderr.on("data", (chunk) => { stdout += chunk; });
      const waited = new Promise((resolve, reject) => { waiter.once("close", resolve); waiter.once("error", reject); });
      assert.strictEqual(await Promise.race([observed, waited]), true, stdout);
      fs.writeFileSync(codex.threadsFile, JSON.stringify([liveThread(liveId, dir, { turns: [{ status: "interrupted", completedAt: Math.floor(Date.now() / 1000) }] })]));
      result = { status: await waited, stdout, stderr: "" };
    }
    assert.strictEqual(result.status, 4, result.stdout + result.stderr);
    const status = JSON.parse(read(dir, `${root}/status.json`));
    assert.strictEqual(status.state, "stuck");
    assert.match(status.reason, action === "stop" ? /operator stopped the check/ : /interrupted in Codex \(last step: implement, phase 1\)/);
    assert.strictEqual(status.verifyPid, undefined);
    assert.strictEqual(status.heartbeat, undefined);
    await finished;
    const last = read(dir, marks);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.strictEqual(read(dir, marks), last, "the check process stopped emitting heartbeats");
    for (const lock of ["execution.lock", "verify-claim.lock"]) assert.ok(!fs.existsSync(path.join(dir, root, lock)), lock);
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) step(dir, ["stop", "--reason", "clean up the test verifier"]);
  }
});

test("wait notices Codex stopped without finishing and passes on its last message", () => {
  const dir = runningRepo(liveId);
  const lastMessage = "Execution stopped at the TypeScript gate: master-product-export.service.ts is missing exceljs.";
  const codex = fakeCodex({
    threads: [liveThread(liveId, dir, { turns: [{ status: "completed", items: [{ type: "userMessage", content: [] }, { type: "agentMessage", text: lastMessage }] }] })],
  });
  const result = step(dir, ["wait", "--timeout", "60"], { ...codex.env, ...fastWait });
  assert.strictEqual(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /STUCK -- Codex stopped without finishing the run \(last step: implement, phase 1\)/);
  assert.match(result.stdout, /Codex's last message:\n\s+Execution stopped at the TypeScript gate/);
  assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/status.json")).state, "stuck");
});

test("wait notices the Codex session was closed mid-run", () => {
  const dir = runningRepo(liveId);
  const result = step(dir, ["wait", "--timeout", "60"], { ...fakeCodex({ threads: [] }).env, ...fastWait });
  assert.strictEqual(result.status, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /the Codex session was closed before the run finished/);
});

test("wait keeps waiting while Codex is working", () => {
  const dir = runningRepo(liveId);
  const status = read(dir, ".codex/autopilot/status.json");
  const handoffFile = ".codex/autopilot/handoff.json";
  const handoff = JSON.parse(read(dir, handoffFile));
  write(dir, handoffFile, JSON.stringify({ ...handoff, at: JSON.parse(status).updated }));
  const codex = fakeCodex({ threads: [liveThread(liveId, dir, {
    status: { type: "active", activeFlags: ["waitingOnApproval"] },
    turns: [{ status: "interrupted", completedAt: Math.floor(Date.now() / 1000) - 60 }],
  })] });
  const result = step(dir, ["wait", "--timeout", "2"], { ...codex.env, ...fastWait, CCW_WAIT_START_MS: "1" });
  assert.strictEqual(result.status, 6, result.stdout + result.stderr);
  assert.match(result.stdout, /Codex is waiting for your approval in its panel/);
  assert.strictEqual(read(dir, ".codex/autopilot/status.json"), status);
});

test("verify carries baseline check failures into one alignment review", () => {
  const dir = gateRepo("");
  write(dir, "check.js", `process.stdout.write(${JSON.stringify(oldError)}); process.exit(1);\n`);
  write(dir, ".codex/verify.json", JSON.stringify({ checks: ["node check.js"] }));
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "module.exports = 'right';\n");
  const claude = fakeClaude();
  const result = step(dir, ["verify", "1"], claude.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const state = JSON.parse(read(dir, ".codex/verify/fix-label/state.json"));
  assert.deepStrictEqual(JSON.parse(read(dir, ".codex/autopilot/status.json")).phases["1"].preexisting, ["node check.js"]);
  assert.strictEqual(state.lastVerdict, "PASS");
  assert.strictEqual(claude.calls().length, 1);
});

test("a new project check failure exits 2 without any Claude call, then stops on the third failure", () => {
  const dir = gateRepo("");
  const errors = ".codex/autopilot/check-errors.txt";
  write(dir, "check.js", `const text = require("fs").readFileSync(${JSON.stringify(errors)}, "utf8"); process.stdout.write(text); process.exit(text ? 1 : 0);`);
  write(dir, errors, "");
  write(dir, ".codex/verify.json", JSON.stringify({ checks: ["node check.js"] }));
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, errors, "new check failure");
  const claude = fakeClaude();
  const result = step(dir, ["verify", "1"], claude.env);
  assert.strictEqual(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout, /New since the task started:\nnew check failure/);
  assert.strictEqual(step(dir, ["verify", "1"], claude.env).status, 2);
  const last = step(dir, ["verify", "1"], claude.env);
  assert.strictEqual(last.status, 4);
  assert.match(last.stdout, /gate\/check: node check\.js/);
  assert.strictEqual(claude.calls().length, 0);

  const failedTree = JSON.parse(read(dir, ".codex/autopilot/status.json")).checked.tree;
  write(dir, errors, "");
  const recovered = step(dir, ["verify", "1"], claude.env);
  assert.strictEqual(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.match(recovered.stdout, /gate\/check: node check\.js/);
  const { checked } = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.strictEqual(checked.tree, failedTree);
  assert.strictEqual(checked.ok, true);
});

test("status publication retries a blocked rename and falls back to writing the status", () => {
  const dir = gateRepo("");
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  const root = ".codex/autopilot";
  const preload = `${root}/block-status-rename.cjs`;
  const attempts = `${root}/rename-attempts.txt`;
  write(dir, preload, `const fs = require("node:fs");
const path = require("node:path");
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (path.basename(to) !== "status.json") return rename(from, to);
  fs.appendFileSync(${JSON.stringify(attempts)}, "x");
  throw Object.assign(new Error("status is open in another process"), { code: "EPERM" });
};
`);
  const requirePath = path.join(dir, preload).replace(/\\/g, "/");
  const result = step(dir, ["phase", "1"], { NODE_OPTIONS: `--require "${requirePath}"` });
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.ok(read(dir, attempts).length > 2, "both status updates retried the rename");
  const status = JSON.parse(read(dir, `${root}/status.json`));
  assert.strictEqual(status.phase, "1");
  assert.strictEqual(status.step, "implement");
  assert.ok(!fs.readdirSync(path.join(dir, root)).some((file) => file.endsWith(".tmp")));
});

test("concurrent verifies wait for one gate result and ignore a dead verifier", async () => {
  const dir = gateRepo("");
  const root = ".codex/autopilot";
  const count = `${root}/gate-count.txt`;
  const release = `${root}/release-gate`;
  const statusFile = `${root}/status.json`;
  write(dir, ".codex/verify.json", JSON.stringify({ checks: [], baseline: false }));
  write(dir, "gate.js", `const fs = require("fs");
fs.appendFileSync(${JSON.stringify(count)}, "x");
const deadline = Date.now() + 15000;
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(release)})) clearInterval(timer);
  else if (Date.now() >= deadline) process.exit(1);
}, 20);
`);
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  const dead = spawn(process.execPath, ["-e", ""]);
  await new Promise((resolve) => dead.once("close", resolve));
  write(dir, statusFile, JSON.stringify({ ...JSON.parse(read(dir, statusFile)), verifyPid: dead.pid, heartbeat: new Date().toISOString() }));
  write(dir, `${root}/verify-claim.lock/execution-owner-dead.json`, JSON.stringify({ pid: dead.pid, command: "verify-claim" }));
  write(dir, count, "");

  const claude = fakeClaude();
  const env = { ...process.env, ...claude.env, CCW_WAIT_POLL_MS: "25", CCW_WAIT_CHECK_MS: "500" };
  const verify = () => {
    const child = spawn(process.execPath, [".codex/autopilot.js", "verify", ".codex/plans/fix-label.md", "1"], { cwd: dir, env });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { output += data; });
    return { pid: child.pid, output: () => output, result: new Promise((resolve) => child.once("close", resolve)) };
  };
  const until = async (ready) => {
    const deadline = Date.now() + 5000;
    while (!ready()) {
      assert.ok(Date.now() < deadline, "verification did not reach the expected step");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const first = verify();
  let second;
  try {
    await until(() => read(dir, count) === "x");
    const firstStatus = JSON.parse(read(dir, statusFile));
    assert.strictEqual(firstStatus.verifyPid, first.pid);
    second = verify();
    await until(() => second.output().includes(`waiting for process ${first.pid}`));
    await until(() => JSON.parse(read(dir, statusFile)).heartbeat !== firstStatus.heartbeat);
    assert.strictEqual(read(dir, count), "x");
  } finally {
    write(dir, release, "");
  }
  for (const run of [first, second]) assert.strictEqual(await run.result, 0, run.output());
  assert.match(first.output(), /Recovered the execution lock \(verify-claim\.lock\)/);
  assert.match(second.output(), /gate\/check: reused result for tree/);
  assert.strictEqual(read(dir, count), "x");
  assert.strictEqual(claude.calls().length, 1);
  assert.strictEqual(JSON.parse(read(dir, statusFile)).verifyPid, undefined);
});

test("green verification deduplicates checks and makes one structured alignment call", () => {
  const dir = gateRepo("");
  const count = ".codex/autopilot/gate-count.txt";
  write(dir, "gate.js", `require("fs").appendFileSync(${JSON.stringify(count)}, "x");`);
  write(dir, ".codex/verify.json", JSON.stringify({ checks: ["node gate.js", "node gate.js"] }));
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  write(dir, count, "");
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "module.exports = 'right';\n");
  const claude = fakeClaude();
  const result = step(dir, ["verify", "1"], claude.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(read(dir, count), "x");
  const calls = claude.calls();
  assert.strictEqual(calls.length, 1);
  assert.ok(calls[0].args.includes("--json-schema"));
  assert.strictEqual(calls[0].args[calls[0].args.indexOf("--max-turns") + 1], "20");
  const settings = calls[0].args.indexOf("--settings");
  assert.ok(settings >= 0 && settings < calls[0].args.indexOf("--allowedTools"));
  assert.deepStrictEqual(JSON.parse(calls[0].args[settings + 1]), { disableAllHooks: true });
  assert.match(calls[0].prompt, /Read source files only to confirm a suspected defect/);
  assert.match(calls[0].prompt, /Diff under review:[\s\S]*module.exports/);
  assert.match(read(dir, ".codex/verify/fix-label/alignment.md"), /all: src\/label.js:1/);
  for (const file of ["phase-1.alignment.md", "phase-1.checks.log", "phase-1.diff"]) {
    assert.ok(fs.existsSync(path.join(dir, ".codex/verify/fix-label", file)), file);
  }

  write(dir, ".codex/verify/fix-label/final-qa.md", "QA: PASS\n");
  assert.strictEqual(step(dir, ["attest", "qa"]).status, 0);
  for (let audit = 0; audit < 2; audit += 1) {
    const checked = step(dir, ["audit"]);
    assert.strictEqual(checked.status, 0, checked.stdout + checked.stderr);
    assert.match(checked.stdout, /gate\/check: reused result for tree [0-9a-f]{7}/);
    assert.strictEqual(read(dir, count), "x");
    fs.unlinkSync(path.join(dir, ".codex/verify/fix-label/code-audit.json"));
  }
  write(dir, "src/label.js", "module.exports = 'better';\n");
  assert.strictEqual(step(dir, ["verify", "1"], claude.env).status, 0);
  assert.strictEqual(read(dir, count), "xx");
});

test("the final audit runs checks when a full phase run missed an earlier gate", () => {
  const dir = gateRepo("", twoGatePlan("node gate.js", "node second.js"));
  const count = ".codex/autopilot/gate-count.txt";
  for (const [file, mark] of [["gate.js", "a"], ["second.js", "b"]]) {
    write(dir, file, `require("fs").appendFileSync(${JSON.stringify(count)}, "${mark}");`);
  }
  for (const phase of ["1", "2"]) {
    assert.strictEqual(step(dir, ["phase", phase]).status, 0);
    write(dir, "src/label.js", `module.exports = ${phase};\n`);
    const result = step(dir, ["verify", phase], fakeClaude().env);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  }
  const { checked } = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.strictEqual(checked.full, true);
  assert.deepStrictEqual(checked.commands, ["node second.js"]);
  write(dir, count, "");
  write(dir, ".codex/verify/fix-label/final-qa.md", "QA: PASS\n");
  assert.strictEqual(step(dir, ["attest", "qa"]).status, 0);
  const result = step(dir, ["audit"]);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /gate\/check: node gate\.js/);
  assert.match(result.stdout, /gate\/check: node second\.js/);
  assert.strictEqual([...read(dir, count)].sort().join(""), "ab");
});

test("phase verification runs affected tests and final audit runs and reuses the full suite", () => {
  const dir = gateRepo("", gatePlan.replace("`node gate.js`", "`npm test`"));
  const count = ".codex/autopilot/test-count.txt";
  const getRuns = () => read(dir, count).trim().split("\n").sort();
  // The fixture starts an independent Node test runner from within this test.
  const env = { NODE_TEST_CONTEXT: undefined };
  write(dir, "package.json", JSON.stringify({ scripts: { test: 'node --test "tests/*.test.js"' } }));
  write(dir, "src/label.js", "module.exports = 'old';\n");
  for (const name of ["label", "other", "third"]) {
    write(dir, `tests/${name}.test.js`, `require("fs").appendFileSync(${JSON.stringify(count)}, ${JSON.stringify(`${name}\n`)});\n`
      + (name === "label" ? 'require("../src/label"); require("node:assert").fail("recorded baseline failure");\n' : ""));
  }
  assert.strictEqual(step(dir, ["begin"], env).status, 0);
  assert.deepStrictEqual(getRuns(), ["label", "other", "third"]);
  write(dir, count, "");
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "module.exports = 'new';\n");

  const claude = fakeClaude();
  const verified = step(dir, ["verify", "1"], { ...claude.env, ...env });
  assert.strictEqual(verified.status, 0, verified.stdout + verified.stderr);
  assert.match(verified.stdout, /node --test tests\/label\.test\.js \(affected tests: tests\/label\.test\.js\)/);
  const statusFile = ".codex/autopilot/status.json";
  const phaseStatus = JSON.parse(read(dir, statusFile));
  assert.strictEqual(phaseStatus.checked.full, false);
  assert.deepStrictEqual(phaseStatus.phases["1"].preexisting, ["npm test"]);
  assert.deepStrictEqual(getRuns(), ["label"]);

  write(dir, ".codex/verify/fix-label/final-qa.md", "QA: PASS\n");
  assert.strictEqual(step(dir, ["attest", "qa"]).status, 0);
  write(dir, count, "");
  const audit = step(dir, ["audit"], env);
  assert.strictEqual(audit.status, 0, audit.stdout + audit.stderr);
  assert.match(audit.stdout, /gate\/check: npm test/);
  assert.strictEqual(JSON.parse(read(dir, statusFile)).checked.full, true);
  assert.deepStrictEqual(getRuns(), ["label", "other", "third"]);

  fs.unlinkSync(path.join(dir, ".codex/verify/fix-label/code-audit.json"));
  const repeated = step(dir, ["audit"], env);
  assert.strictEqual(repeated.status, 0, repeated.stdout + repeated.stderr);
  assert.match(repeated.stdout, /gate\/check: reused result for tree [0-9a-f]{7}/);
  assert.deepStrictEqual(getRuns(), ["label", "other", "third"]);
});

test("structured alignment verdict takes precedence over text and falls back for old clients", () => {
  const dir = gateRepo("");
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  const result = step(dir, ["verify", "1"], fakeClaude({ verdict: "NEEDS REWORK" }).env);
  assert.strictEqual(result.status, 3, result.stdout + result.stderr);
  assert.strictEqual(JSON.parse(read(dir, ".codex/verify/fix-label/state.json")).lastVerdict, "NEEDS REWORK");
  assert.strictEqual(step(dir, ["verify", "1"], fakeClaude({ structured: false }).env).status, 0);
});

test("removed run command returns usage", () => {
  const dir = workflowRepo();
  const result = autopilot(dir, ["run", ".codex/plans/add-badge.md"]);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /usage:/);
});

test("single-phase handoff begins automatically, pauses on PASS and wait names next phase", () => {
  const dir = workflowRepo();
  write(dir, "base.txt", "base\n");
  git(dir, "add", "--", "base.txt");
  git(dir, "commit", "-qm", "base");
  write(dir, "unrelated.txt", "user work\n");
  git(dir, "add", "--", "unrelated.txt");
  write(dir, ".codex/verify.json", JSON.stringify({ checks: [], baseline: false }));
  const handed = autopilot(dir, ["handoff", ".codex/plans/add-badge.md", "--phase", "1"], fakeCodex({ threads: [liveThread(liveId, dir)] }).env);
  assert.strictEqual(handed.status, 0, handed.stdout + handed.stderr);
  assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/handoff.json")).phase, "1");
  const since = new Date(Date.now() - 1000).toISOString();
  assert.strictEqual(autopilot(dir, ["phase", ".codex/plans/add-badge.md", "1"]).status, 0);
  write(dir, "phase.txt", "phase one\n");
  const claude = fakeClaude();
  const result = autopilot(dir, ["verify", ".codex/plans/add-badge.md", "1"], claude.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /PAUSED/);
  // Codex reads verify output: it must not be told to run the next handoff itself.
  assert.doesNotMatch(result.stdout, /Claude|without asking/);
  const waited = autopilot(dir, ["wait", ".codex/plans/add-badge.md", "--since", since, "--timeout", "2"]);
  assert.strictEqual(waited.status, 0, waited.stdout + waited.stderr);
  assert.match(waited.stdout, /without asking/);
  assert.match(waited.stdout, /handoff .* --phase 2/);
  // The phase stays uncommitted and unrelated staged work is preserved.
  assert.match(git(dir, "status", "--porcelain"), /\?\? phase\.txt/);
  assert.strictEqual(git(dir, "diff", "--cached", "--name-only"), "unrelated.txt");
  assert.strictEqual(autopilot(dir, ["phase", ".codex/plans/add-badge.md", "2"]).status, 0);
  const state = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.strictEqual(lib.changedFiles(dir, state.phaseBase, lib.snapshot(dir)).length, 0);
  const codex = fakeCodex({ threads: [liveThread(liveId, dir)] });
  const resumed = autopilot(dir, ["handoff", ".codex/plans/add-badge.md", "--phase", "2", "--continue"], codex.env);
  assert.strictEqual(resumed.status, 0, resumed.stdout + resumed.stderr);
  const message = JSON.parse(read(dir, ".codex/autopilot/handoff.json")).message;
  assert.match(message, /section Single-phase handoff\. Resume only phase 2/);
  assert.match(message, /Fix the MUST findings[\s\S]*leave SHOULD findings alone/);
  assert.doesNotMatch(message, /["';&|<>()`$]/);
});


test("review is read-only and ephemeral, prints and saves structured findings without editing the plan", () => {
  const dir = workflowRepo();
  const original = read(dir, ".codex/plans/add-badge.md");
  const codex = fakeCodex({ review: { findings: [{ phase: "2", problem: "missing UI spec", evidence: "src/ui/Badge.jsx", proposedFix: "add a spec gate" }], verdict: "CHANGES NEEDED" } });
  const result = autopilot(dir, ["review", ".codex/plans/add-badge.md"], codex.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Phase 2: missing UI spec/);
  assert.match(result.stdout, /Evidence: src\/ui\/Badge.jsx/);
  assert.match(result.stdout, /Proposed fix: add a spec gate/);
  assert.match(result.stdout, /PLAN REVIEW: CHANGES NEEDED/);
  const args = JSON.parse(fs.readFileSync(codex.argsFile, "utf8"));
  assert.strictEqual(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.ok(args.includes("--ephemeral") && args.includes("--output-schema"));
  assert.strictEqual(read(dir, ".codex/plans/add-badge.md"), original);
  assert.strictEqual(JSON.parse(read(dir, ".codex/verify/add-badge/plan-review.json")).verdict, "CHANGES NEEDED");
  assert.ok(!fs.existsSync(path.join(dir, ".codex/plans/.add-badge.orig.md")));
});

// Isolate graphify and the globally installed Playwright package for close-time tests.
function fakeCloseTools(claude) {
  const bin = claude.bin;
  const globalRoot = path.join(bin, "global");
  write(globalRoot, "@playwright/mcp/package.json", JSON.stringify({ version: "test", bin: { "playwright-mcp": "cli.js" } }));
  write(globalRoot, "@playwright/mcp/cli.js", "");
  const browser = path.join(bin, "chromium");
  fs.writeFileSync(browser, "");
  write(globalRoot, "@playwright/mcp/node_modules/playwright/package.json", JSON.stringify({ main: "index.js" }));
  write(globalRoot, "@playwright/mcp/node_modules/playwright/index.js", `module.exports = { chromium: { executablePath: () => ${JSON.stringify(browser)} } };`);
  const graphCalls = path.join(bin, "graph-calls.txt");
  for (const [name, code] of [["npm", `console.log(${JSON.stringify(globalRoot)});`], ["graphify", `require("fs").appendFileSync(${JSON.stringify(graphCalls)}, process.argv.slice(2).join(" ") + "\\n");`]]) {
    const file = path.join(bin, `${name}.js`);
    fs.writeFileSync(file, code);
    if (isWindows) fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${file}" %*\r\n`);
    else {
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${file}" "$@"\n`);
      fs.chmodSync(path.join(bin, name), 0o755);
    }
  }
  return { graphCalls, env: claude.env };
}

test("non-UI begin to close makes one alignment call and no summary call", () => {
  const dir = gateRepo("");
  const claude = fakeClaude();
  const runtime = fakeCloseTools(claude);
  assert.strictEqual(step(dir, ["begin"], runtime.env).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"], runtime.env).status, 0);
  assert.strictEqual(step(dir, ["verify", "1"], runtime.env).status, 0);
  const result = step(dir, ["close"], runtime.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.deepStrictEqual(claude.calls().map((call) => call.name), ["alignment"]);
  assert.strictEqual(fs.readFileSync(runtime.graphCalls, "utf8"), "update .\n");
  assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/status.json")).state, "done");
  assert.ok(!fs.existsSync(path.join(dir, ".codex/tasks")));
});


test("Codex-only: phases pass on gates, and one read-only codex exec reviews the whole task on the last phase", () => {
  const dir = gateRepo("");
  editManifestMode(dir, "codex");
  write(dir, ".codex/plans/fix-label.md", gatePlan.replace("**Done when:** the label reads right.", "**Done when:** the label reads right.\n**Hands off:** src/label.js exports the label.") + `
## Phase 2: Caption
**Scope:** src/caption.js
**Steps:**
1. Add the caption.
**Covers:** A1
**Done when:** the caption exists.
**Gate (must pass):**
- \`node gate.js\`
`);
  const claude = fakeClaude();
  const alignment = { done: [{ item: "A1", evidence: "src/label.js:1" }], partial: [], missing: [], outOfScope: [], handsOff: [], must: [], unneeded: [], risks: [], verdict: "PASS" };
  const codex = fakeCodex({ review: alignment });
  const env = { PATH: `${codex.env.PATH.split(path.delimiter)[0]}${path.delimiter}${claude.env.PATH}` };
  assert.strictEqual(step(dir, ["begin"], env).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"], env).status, 0);
  write(dir, "src/label.js", "module.exports = 'right';\n");
  let result = step(dir, ["verify", "1"], env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /alignment review runs once, on the last phase/);
  assert.ok(!fs.existsSync(codex.argsFile), "no model call before the last phase");
  assert.strictEqual(step(dir, ["phase", "2"], env).status, 0);
  write(dir, "src/caption.js", "module.exports = 'caption';\n");
  result = step(dir, ["verify", "2"], env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const args = JSON.parse(fs.readFileSync(codex.argsFile, "utf8"));
  assert.strictEqual(args[0], "exec");
  assert.strictEqual(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.deepStrictEqual(claude.calls(), [], "no Claude call in a Codex-only project");
  const diff = read(dir, ".codex/verify/fix-label/phase-2.diff");
  assert.match(diff, /src\/label\.js/, "the review covers the whole task");
  assert.match(diff, /src\/caption\.js/);
  const status = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.strictEqual(status.phases["1"].alignment, "deferred");
  assert.strictEqual(status.phases["2"].verdict, "PASS");
});

function editManifestMode(dir, mode) {
  const file = path.join(dir, ".codex", "workflow-manifest.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), mode }));
}

// ---- headed or headless browser ----

test("the audit browser comes from the plan, then verify.json, then headless", () => {
  const withoutBrowser = goodPlan.replace("- Browser: headless\n", "");
  const dir = planRepo(withoutBrowser);
  assert.deepStrictEqual(lib.planProblems(dir, "add-badge", withoutBrowser), []);
  assert.strictEqual(lib.uiSettings(dir, withoutBrowser).browser, "headless");
  assert.strictEqual(lib.uiSettings(dir, goodPlan.replace("- Browser: headless", "- Browser: headed")).browser, "headed");
  write(dir, ".codex/verify.json", JSON.stringify({ ui: { headed: true } }));
  assert.strictEqual(lib.uiSettings(dir, withoutBrowser).browser, "headed");
  assert.strictEqual(lib.uiSettings(dir, goodPlan).browser, "headless", "the plan wins over verify.json");
});

// ---- per-task state, run owner and the gate-tamper guard ----

test("verify state and reports live under the task's folder, never in a shared global file", () => {
  const dir = gateRepo("");
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  assert.strictEqual(step(dir, ["verify", "1"], fakeClaude().env).status, 0);
  for (const file of ["state.json", "last.log", "alignment.md", "phase.diff", "phase-1.alignment.md"]) {
    assert.ok(fs.existsSync(path.join(dir, ".codex/verify/fix-label", file)), file);
  }
  for (const file of ["state.json", "last.log", "alignment.md", "phase.diff"]) {
    assert.ok(!fs.existsSync(path.join(dir, ".codex/verify", file)), `${file} must not be global`);
  }
});

test("begin records who started the run, and a second begin names the owner and suggests a worktree", () => {
  const dir = gateRepo("");
  write(dir, ".codex/plans/other.md", gatePlan.replace("task: fix-label", "task: other"));
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  const status = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.match(status.owner, /^test@example\.com \(.+@.+\)$/);
  const second = autopilot(dir, ["begin", ".codex/plans/other.md"]);
  assert.strictEqual(second.status, 1, second.stdout + second.stderr);
  assert.match(second.stderr, /another run \(\.codex\/plans\/fix-label\.md, started by test@example\.com/);
  assert.match(second.stderr, /git worktree add/);
});

test("begin takes over a left-behind run whose work is committed, and a refused close keeps the run's state", () => {
  const dir = gateRepo("");
  // Model a left-behind run from an older installation without the Git hook.
  fs.unlinkSync(path.resolve(dir, git(dir, "rev-parse", "--git-path", "hooks"), "pre-commit"));
  write(dir, ".codex/plans/other.md", gatePlan.replace("task: fix-label", "task: other"));
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  const statusFile = ".codex/autopilot/status.json";
  const stale = { ...JSON.parse(read(dir, statusFile)), state: "paused", updated: new Date(Date.now() - 10 * 60 * 1000).toISOString() };
  write(dir, statusFile, JSON.stringify(stale));
  assert.match(step(dir, ["close"]).stderr, /every phase must pass/);
  assert.strictEqual(JSON.parse(read(dir, statusFile)).state, "paused");
  write(dir, "src/label.js", "exports.label = 'uncommitted';\n");
  assert.match(autopilot(dir, ["begin", ".codex/plans/other.md"]).stderr, /another run/);
  git(dir, "add", "-A", "--", ".", ":!.codex");
  git(dir, "commit", "-qm", "finished work");
  const taken = autopilot(dir, ["begin", ".codex/plans/other.md"]);
  assert.strictEqual(taken.status, 0, taken.stdout + taken.stderr);
  assert.strictEqual(JSON.parse(read(dir, statusFile)).slug, "other");
});

test("changing verify.json or the plan after begin stops the run instead of loosening the gates", () => {
  for (const [file, change] of [
    [".codex/verify.json", (text) => text.replace('"checks":[]', '"checks":[],"baseline":false')],
    [".codex/plans/fix-label.md", (text) => text.replace("node gate.js", "node --version")],
  ]) {
    const dir = gateRepo("");
    assert.strictEqual(step(dir, ["begin"]).status, 0);
    assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
    write(dir, file, change(read(dir, file)));
    const claude = fakeClaude();
    const result = step(dir, ["verify", "1"], claude.env);
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /changed after the run began/);
    assert.strictEqual(claude.calls().length, 0);
    assert.strictEqual(JSON.parse(read(dir, ".codex/autopilot/status.json")).state, "failed");
    // A deliberate change is accepted by beginning again.
    assert.strictEqual(step(dir, ["begin"]).status, 0);
    assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  }
});

test("alignment is asked for a senior-dev and QA review, and a MUST FIX finding fails the phase", () => {
  const dir = gateRepo("");
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  const claude = fakeClaude({ must: [{ item: "src/label.js:1", evidence: "an empty label crashes render()" }] });
  const result = step(dir, ["verify", "1"], claude.env);
  assert.strictEqual(result.status, 3, result.stdout + result.stderr);
  assert.match(claude.calls()[0].prompt, /MUST FIX[\s\S]*COULD BE CUT[\s\S]*new dependency/);
  assert.match(read(dir, ".codex/verify/fix-label/alignment.md"), /## MUST FIX\r?\n\r?\n- src\/label\.js:1: an empty label crashes render\(\)/);
});

// ---- frontend is Claude's ----

test("a phase Scope that names frontend files is rejected, whatever the plan's ui setting", () => {
  const dir = gitRepo();
  for (const scope of ["src/ui/Badge.jsx", "src/components/Button.tsx", "app/styles/site.css", "views/profile.html", "pages/index.vue", "frontend/app.js"]) {
    const text = gatePlan.replace("**Scope:** src/label.js", `**Scope:** ${scope}`);
    const problems = lib.planProblems(dir, "fix-label", text).join("\n");
    assert.match(problems, /Phase 1: \*\*Scope:\*\* is backend only/, scope);
  }
  for (const scope of ["src/label.js", "src/api/badge.js, src/db/schema.sql", "server/routes/users.ts", "src/auth/ui-session.js"]) {
    const text = gatePlan.replace("**Scope:** src/label.js", `**Scope:** ${scope}`);
    assert.doesNotMatch(lib.planProblems(dir, "fix-label", text).join("\n"), /backend only/, scope);
  }
});

test("a ui: yes plan needs a Frontend (Claude) section with Covers, and a Hands off on the last phase", () => {
  const dir = planRepo(goodPlan);
  const missing = goodPlan.replace(/## Frontend \(Claude\)[\s\S]*?(?=## Phase 1)/, "").replace(/(\*\*Covers:\*\* A2\n\*\*Done when:\*\* the endpoint is reachable\.\n)/, "$1**Covers:** A1\n");
  const problems = lib.planProblems(dir, "add-badge", missing).join("\n");
  assert.match(problems, /ui: yes has a `## Frontend \(Claude\)` section/);
  const noCovers = goodPlan.replace("**Covers:** A1\n\n## Phase 1", "\n## Phase 1");
  assert.match(lib.planProblems(dir, "add-badge", noCovers).join("\n"), /Frontend \(Claude\)` has `\*\*Covers:\*\*` acceptance ids/);
  const noApi = goodPlan.replace(/\*\*Hands off:\*\* `GET \/badge`[^\n]*\n/, "");
  assert.match(lib.planProblems(dir, "add-badge", noApi).join("\n"), /Phase 2: \*\*Hands off:\*\* \(the API contract Claude builds the frontend against\)/);
  // The frontend section's ids count toward coverage; a ui: no plan doesn't need the section.
  assert.deepStrictEqual(lib.planProblems(dir, "add-badge", goodPlan), []);
  assert.deepStrictEqual(lib.frontendSpec(goodPlan).covers, ["A1"]);
});

test("the alignment review treats any frontend change in a Codex phase as out of scope", () => {
  const dir = gateRepo("");
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "exports.label = 'right';\n");
  const claude = fakeClaude();
  assert.strictEqual(step(dir, ["verify", "1"], claude.env).status, 0);
  assert.match(claude.calls()[0].prompt, /ANY change to frontend files \(pages, components, views, styles,\s+templates\) beyond type-only fixes[\s\S]*\*\*Contract:\*\*/);
});

test("a Codex phase may touch frontend files only when the phase lists them under Contract", () => {
  const dir = gateRepo("");
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"]).status, 0);
  write(dir, "src/label.js", "exports.label = 'right';\n");
  write(dir, "src/components/Label.tsx", "export type Label = string;\n");
  const claude = fakeClaude();
  const blocked = step(dir, ["verify", "1"], claude.env);
  assert.strictEqual(blocked.status, 2, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout + blocked.stderr, /frontend ownership[\s\S]*src\/components\/Label\.tsx/);
  assert.strictEqual(claude.calls().length, 0, "no alignment call on a failed gate");
  write(dir, ".codex/plans/fix-label.md", gatePlan.replace("**Scope:** src/label.js", "**Scope:** src/label.js\n**Contract:** `src/components/Label.tsx`"));
  assert.match(step(dir, ["begin"]).stdout, /Baseline kept/);
  const allowed = step(dir, ["verify", "1"], claude.env);
  assert.strictEqual(allowed.status, 0, allowed.stdout + allowed.stderr);
});

test("begin on the same task keeps its baseline, so edits made in between stay reviewed", () => {
  const dir = gateRepo("");
  assert.strictEqual(step(dir, ["begin"]).status, 0);
  const first = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  write(dir, "src/label.js", "exports.label = 'between begins';\n");
  const again = step(dir, ["begin"]);
  assert.strictEqual(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /Baseline kept/);
  const second = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.strictEqual(second.startTree, first.startTree);
  assert.ok(lib.changedFiles(dir, second.startTree, lib.snapshot(dir)).includes("src/label.js"));
});

test("API routes under pages/api are backend, other pages are frontend", () => {
  assert.strictEqual(lib.frontendPattern.test("pages/api/users.ts"), false);
  assert.strictEqual(lib.frontendPattern.test("src/pages/api/users.ts"), false);
  assert.strictEqual(lib.frontendPattern.test("pages/index.ts"), true);
  assert.strictEqual(lib.frontendPattern.test("src/Page.jsx"), true);
});

test("closing a ui: yes plan makes no headless Claude call and no browser step: Claude builds and audits the frontend", () => {
  const dir = gateRepo("");
  write(dir, ".codex/plans/fix-label.md", gatePlan.replace("ui: no", "ui: yes").replace("**Done when:** the label reads right.", "**Done when:** the label reads right.\n**Hands off:** `label()` returns the text.") + `
## UI audit
- Start: \`node ui-app.js\`
- URL: http://127.0.0.1:3999
- Browser: headed
- Checks:
  - the label shows

## Frontend (Claude)
- Builds: the label component
**Covers:** A1
`);
  const claude = fakeClaude();
  const runtime = fakeCloseTools(claude);
  assert.strictEqual(step(dir, ["begin"], runtime.env).status, 0);
  assert.strictEqual(step(dir, ["phase", "1"], runtime.env).status, 0);
  assert.strictEqual(step(dir, ["verify", "1"], runtime.env).status, 0);
  const result = step(dir, ["close"], runtime.env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.deepStrictEqual(claude.calls().map((call) => call.name), ["alignment"]);
  assert.ok(!fs.existsSync(path.join(dir, ".codex/verify/fix-label/final-ui")));
  assert.ok(!fs.existsSync(path.join(dir, ".codex/verify/fix-label/final-ui-audit.md")));
  assert.strictEqual(fs.readFileSync(runtime.graphCalls, "utf8"), "update .\n");
  const waited = step(dir, ["wait", "--since", new Date(Date.now() - 10 * 60 * 1000).toISOString(), "--timeout", "5"]);
  assert.strictEqual(waited.status, 0, waited.stdout + waited.stderr);
  assert.match(waited.stdout, /then build the frontend \(## Frontend \(Claude\)\) and audit it with Playwright/);
});

// ---- end to end: one whole task against the fake agents ----

for (const risk of ["normal", "high"]) test(`end to end: ${risk} risk alignment across two backend phases, leaving the frontend to Claude`, () => {
  const deferred = risk === "normal";
  const dir = gitRepo();
  write(dir, "app.txt", "tracked\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  assert.strictEqual(install(dir).status, 0);
  write(dir, ".codex/verify.json", JSON.stringify({ checks: [] }));

  const phase = (n, title, covers, extra) => `## Phase ${n}: ${title}
**Scope:** src/p${n}.js
**Steps:**
1. Build it.
**Covers:** ${covers}
**Done when:** it works.
${extra}**Gate (must pass):**
- \`node --version\`
`;
  write(dir, ".codex/plans/e2e-task.md", `---
task: e2e-task
risk: ${risk}
review: none
ui: yes
---

# End to end

## Acceptance
- A1: the API answers
- A2: the page shows it

## UI audit
- Start: \`node ui-app.js\`
- URL: http://127.0.0.1:3999
- Viewports: 375, 1280
- Browser: headed
- Checks:
  - the page shows the count

## Frontend (Claude)
- Builds: the count page
**Covers:** A2

${phase(1, "API", "A1", "**Hands off:** the endpoint exists.\n")}
${phase(2, "Contract", "A1", "**Hands off:** \`getCount()\` in src/p1.js returns a number.\n")}`);

  const claude = fakeClaude();
  const runtime = fakeCloseTools(claude);
  const codex = fakeCodex({ threads: [liveThread(liveId, dir)] });
  const env = { ...runtime.env, PATH: `${codex.env.PATH.split(path.delimiter)[0]}${path.delimiter}${runtime.env.PATH}` };
  const plan = ".codex/plans/e2e-task.md";
  const run = (...args) => autopilot(dir, [args[0], plan, ...args.slice(1)], env);
  const ok = (result) => assert.strictEqual(result.status, 0, result.stdout + result.stderr);

  ok(run("check"));
  ok(run("handoff"));
  assert.match(fs.readFileSync(codex.argsFile, "utf8"), new RegExp(`queue --thread ${liveId} --message "?Execute \\.codex/plans/e2e-task\\.md`));

  ok(run("begin"));
  ok(run("phase", "1"));
  write(dir, "src/p1.js", "exports.getCount = () => 1;\n");
  ok(run("verify", "1"));
  assert.deepStrictEqual(claude.calls().map((call) => call.name), deferred ? [] : ["alignment"]);
  ok(run("phase", "2"));
  write(dir, "src/p2.js", "exports.contract = true;\n");
  ok(run("verify", "2"));
  ok(run("close"));
  const waited = run("wait", "--timeout", "30");
  ok(waited);
  assert.match(waited.stdout, /Run e2e-task: DONE/);
  assert.ok(waited.stdout.includes(`Phase 1 (API): PASS (alignment ${deferred ? "deferred" : "PASS"}, checks pass)`));
  assert.match(waited.stdout, /Phase 2 \(Contract\): PASS/);
  assert.match(waited.stdout, /build the frontend/);

  // Only app files changed; every workflow file stays local and tracked files are untouched.
  const status = git(dir, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean);
  assert.deepStrictEqual(status.sort(), ["?? src/p1.js", "?? src/p2.js"]);
  assert.strictEqual(spawnSync("git", ["diff", "--quiet"], { cwd: dir }).status, 0);

  // Per-task reports, nothing global, and no UI step from the scripts.
  const reports = path.join(dir, ".codex", "verify", "e2e-task");
  for (const file of ["phase-2.alignment.md", "phase-1.checks.log", "state.json"]) assert.ok(fs.existsSync(path.join(reports, file)), file);
  assert.strictEqual(fs.existsSync(path.join(reports, "phase-1.alignment.md")), !deferred);
  assert.ok(!fs.existsSync(path.join(reports, "final-ui-audit.md")), "Claude writes the UI audit, not a script");
  assert.ok(!fs.existsSync(path.join(dir, ".codex", "verify", "alignment.md")));
  assert.ok(!fs.existsSync(path.join(dir, ".codex", "verify", "state.json")));

  // Senior-dev/QA lens, frontend out of scope for Codex, no headless UI call, run owner.
  const calls = claude.calls();
  assert.deepStrictEqual(calls.map((call) => call.name), deferred ? ["alignment"] : ["alignment", "alignment"]);
  assert.match(calls.at(-1).prompt, /MUST FIX/);
  const diff = read(dir, ".codex/verify/e2e-task/phase-2.diff");
  assert.strictEqual(calls.at(-1).prompt.includes("the diff covers the whole task"), deferred);
  assert.strictEqual(diff.includes("src/p1.js"), deferred);
  assert.match(diff, /src\/p2\.js/);
  const final = JSON.parse(read(dir, ".codex/autopilot/status.json"));
  assert.strictEqual(final.state, "done");
  assert.match(final.owner, /test@example\.com/);
  assert.strictEqual(fs.readFileSync(runtime.graphCalls, "utf8"), "update .\n");
});

test("runCommandsAsync runs test commands one at a time", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "serial-"));
  const log = path.join(dir, "log.txt").split(path.sep).join("/");
  const cmd = (name) => `node -e "const fs=require('fs');fs.appendFileSync('${log}','start ${name};');setTimeout(()=>fs.appendFileSync('${log}','end ${name};'),300)" && echo test`;
  await lib.runCommandsAsync(dir, [cmd("a"), cmd("b")], { parallel: true });
  assert.deepStrictEqual(fs.readFileSync(log, "utf8"), "start a;end a;start b;end b;");
});

test("frontend edits require a fresh Playwright UI audit even when the plan says ui: no", () => {
  const dir = gateRepo("");
  const runtime = fakeCloseTools(fakeClaude());
  const codex = fakeCodex({ execute: true });
  const env = { ...runtime.env, PATH: `${codex.env.PATH.split(path.delimiter)[0]}${path.delimiter}${runtime.env.PATH}` };
  write(dir, "src/old.css", "p { color: red; }\n");
  git(dir, "add", "--", "src/old.css");
  git(dir, "commit", "-qm", "existing style");
  completion(dir, { hook_event_name: "SessionStart" });
  assert.strictEqual(step(dir, ["handoff", "--phase", "1"], env).status, 0);
  write(dir, "src/Page.jsx", "export default () => <p>Label</p>;\n");
  write(dir, ".codex/verify/fix-label/final-qa.md", "QA: PASS\n");
  assert.match(step(dir, ["audit"], env).stderr, /Frontend files changed \(src\/Page\.jsx\)/);
  write(dir, ".codex/verify/fix-label/final-ui-audit.md", "UI AUDIT: PASS\n");
  assert.strictEqual(step(dir, ["attest", "ui"], env).status, 0);
  write(dir, "src/Page.jsx", "export default () => <p>Label 2</p>;\n");
  assert.match(step(dir, ["audit"], env).stderr, /UI changed after the UI audit \(src\/Page\.jsx\)/);
  assert.strictEqual(step(dir, ["attest", "ui"], env).status, 0);
  fs.rmSync(path.join(dir, "src/old.css"));
  assert.match(step(dir, ["audit"], env).stderr, /UI changed after the UI audit \(src\/old\.css\)/, "a deleted frontend file is a UI change");
  assert.strictEqual(step(dir, ["attest", "ui"], env).status, 0);
  assert.strictEqual(step(dir, ["attest", "qa"], env).status, 0);
  const result = step(dir, ["audit"], env);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
});
