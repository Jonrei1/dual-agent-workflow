"use strict";

require("./setup");
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

// Invariants only: versions agree, removed features stay gone, mode blocks balance, the rules
// stay short and the documented commands and exit codes match autopilot.js. Wording is free.
const repo = path.join(__dirname, "..");
const skill = path.join(repo, "skills", "dual-agent-workflow");
const templates = path.join(skill, "templates");

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
}

const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const { forMode } = require(path.join(templates, "codex", "hooks", "workflow-lib"));
const docs = [path.join(repo, "README.md"), path.join(skill, "SKILL.md"), path.join(repo, "commands", "setup.md")];
const shipped = [...files(templates), ...files(path.join(skill, "scripts")), ...docs, ...files(path.join(repo, ".claude-plugin")), path.join(repo, "package.json")];
// The README's upgrade notes deliberately name what was removed.
const upgradeSection = /^## Upgrading\n[\s\S]*?(?=^## |$(?![\s\S]))/m;
const rules = (mode) => [forMode(read(path.join(templates, "CLAUDE.workflow.md")), mode), forMode(read(path.join(templates, "AGENTS.codex.md")), mode)];

test("removed features and phantom skills are gone from code, templates and docs", () => {
  const gone = /redesign-existing-projects|superpowers|ui-ux-pro-max|codex --search|codex-failed|band\.json|handoff[^\n]*--print|paste the handoff|impeccable|--shared|autopilot\.js run|--new-terminal/i;
  for (const file of shipped) {
    let text = read(file);
    if (file === docs[0]) text = text.replace(upgradeSection, "");
    assert.ok(!gone.test(text), `${path.relative(repo, file)} mentions a removed feature: ${gone.exec(text)?.[0]}`);
  }
  assert.ok(!fs.existsSync(path.join(repo, "hooks", "band")), "the band is deleted");
  const plugin = JSON.parse(read(path.join(repo, ".claude-plugin", "plugin.json")));
  assert.ok(!plugin.hooks && !plugin.types, "plugin.json leaves the default hooks/hooks.json in charge");
});

test("versions and descriptions agree across the manifests", () => {
  const pkg = JSON.parse(read(path.join(repo, "package.json")));
  for (const file of ["package-lock.json", ".claude-plugin/plugin.json"]) assert.strictEqual(JSON.parse(read(path.join(repo, file))).version, pkg.version, file);
  const marketplace = JSON.parse(read(path.join(repo, ".claude-plugin", "marketplace.json")));
  assert.strictEqual(JSON.parse(read(path.join(repo, ".claude-plugin", "plugin.json"))).description, pkg.description);
  assert.strictEqual(marketplace.description, pkg.description);
  assert.ok(marketplace.plugins[0].description.endsWith(pkg.description));
  assert.ok(pkg.files.includes("skills"));
});

test("only: markers balance in every template", () => {
  for (const file of files(templates).filter((name) => name.endsWith(".md"))) {
    const text = read(file);
    const open = (text.match(/^<!-- only:[\w,]+ -->$/gm) || []).length;
    const close = (text.match(/^<!-- \/only -->$/gm) || []).length;
    assert.strictEqual(open, close, path.relative(repo, file));
    for (const mode of ["dual", "claude", "codex"]) assert.doesNotMatch(forMode(text, mode), /<!-- \/?only/, `${path.relative(repo, file)} (${mode})`);
  }
});

test("the rules stay short and carry nothing about the absent agent", () => {
  const limits = { dual: 105, claude: 85 };
  for (const [mode, max] of Object.entries(limits)) {
    const [claude] = rules(mode);
    assert.ok(claude.trimEnd().split("\n").length <= max, `${mode} CLAUDE rules exceed ${max} lines`);
    assert.ok(/```md\n([\s\S]*?)```/.exec(claude)[1].trimEnd().split("\n").length <= 25);
    assert.match(claude, /^<!-- dual-agent-workflow:end -->\n?$/m);
  }
  const [claudeOnly] = rules("claude");
  assert.doesNotMatch(claudeOnly, /handoff|autopilot\.js|Codex implements/);
  const [, codexOnly] = rules("codex");
  assert.doesNotMatch(codexOnly, /Claude|handoff/);
  assert.doesNotMatch(forMode(read(path.join(templates, "plans", "_template.md")), "codex"), /Claude|Contract/);
  assert.doesNotMatch(read(path.join(templates, "codex", "hooks.json")), /hook-guard/);
});

test("the rules name the commands autopilot.js has, and its exit codes", () => {
  const autopilot = read(path.join(templates, "codex", "autopilot.js"));
  const commands = JSON.parse(/const commands = (\[[^\]]+\]);/.exec(autopilot)[1]);
  const codes = Object.values(Function(`return ${/const exitCodes = (\{[^}]+\});/.exec(autopilot)[1]}`)()).sort();
  for (const mode of ["dual", "claude", "codex"]) {
    for (const text of rules(mode)) {
      for (const [, name] of text.matchAll(/autopilot\.js (\w+)/g)) assert.ok(commands.includes(name), `${mode}: autopilot.js ${name}`);
      const listed = /Exit codes: ([^\n]+(?:\n[^\n]+)?)/.exec(text);
      if (listed) for (const [, code] of listed[1].matchAll(/(\d) /g)) assert.ok(codes.includes(Number(code)) || code === "0", `${mode}: exit ${code}`);
    }
  }
  for (const text of [...rules("dual"), read(docs[1])]) assert.doesNotMatch(text, /\b5 (?:paste|explicit)/);
});

test("Claude's rules wire in the evidence the audit requires", () => {
  const [claude, codex] = rules("dual");
  for (const term of ["attest <plan> ui", "attest <plan> qa", "QA: PASS", "final-ui-audit.md", "finish <plan>", "**Contract:**"]) assert.ok(claude.includes(term), term);
  assert.match(codex, /\*\*Contract:\*\*/);
  assert.match(claude, /After the audit passes, use one AskUserQuestion.*each commit's files and proposed message.*exactly those commits in that order/);
  assert.match(claude, /Stop the approved sequence at the first commit failure.*After all approved commits succeed.*autopilot\.js finish/);
  assert.match(codex, /Never run git commit/);
  assert.match(codex, /Git pre-commit hook enforces the audit requirement/);
  assert.match(rules("claude")[0], /Before every git commit .*Prior approval never covers another commit/);
  assert.match(read(path.join(templates, "codex", "hooks", "claude-verify.js")), /\*\*Contract:\*\*/);
});

test("workflow rules require per-screen captures and Haiku reviews", () => {
  for (const mode of ["claude", "dual"]) {
    const [claude] = rules(mode);
    for (const term of ["component state", "## UI audit", "ui-capture.js", "one Agent per screen", "`haiku`", "screenshots, JSON reports", "only the failed screens", "final-ui-audit.md"]) {
      assert.ok(claude.includes(term), `${mode}: ${term}`);
    }
  }
  const [, codex] = rules("dual");
  assert.match(codex, /affected tests and other project checks/);
  assert.match(codex, /final audit runs the full suite/);
  const checklist = read(path.join(templates, "claude", "rules", "frontend-ai-slop.md")).split("## Screen audit checklist")[1];
  for (const term of [
    "overlap", "clipped", "12 px", "scrollbars", "contrast", "glow", "solid line bars", "gradients",
    "Cards inside cards", "emoji", "filler copy", "failed requests", "accent stripes", "accentBorders", "emojiIcons",
    "nestedCards", "eyebrows", "record an exception with its reason", "Never PASS a screen with an unaddressed finding",
  ]) {
    assert.ok(checklist.toLowerCase().includes(term.toLowerCase()), term);
  }
});

test("begin options document the choices, manual QA evidence and commit branch", () => {
  const [claude, codex] = rules("dual");
  assert.match(claude, /Before begin, use AskUserQuestion.*--manual-tests.*default branch.*same question.*--stay/);
  assert.match(claude, /--manual-tests.*record what the user ran and its result in final-qa\.md.*Never claim automated tests passed/);
  for (const section of ["Finish", "Commits"]) {
    assert.match(claude.split(`### ${section}\n`)[1].split("\n### ")[0], /task branch, or the current branch when the run used --stay/);
  }
  for (const text of [codex, read(docs[0])]) assert.match(text, /--stay[\s\S]*--manual-tests/);
  assert.doesNotMatch(rules("claude")[0], /--stay|--manual-tests/);
});

test("rules keep the token and rework savings: small UI reviews, MUST-only audits, long waits", () => {
  for (const mode of ["claude", "dual"]) {
    const [claude] = rules(mode);
    assert.match(claude, /Review 1 or 2 captured screens yourself\. For 3 or more, launch one Agent per screen/);
    assert.match(claude, /stop the app and delete temporary build folders/);
  }
  const [claude, codex] = rules("dual");
  assert.match(claude, /MUST findings go back to Codex.*SHOULD findings don't block/);
  assert.match(claude, /any open SHOULD findings\. The approval covers/);
  assert.match(codex, /fix the MUST findings in code-audit\.md and leave SHOULD findings alone/);
  for (const mode of ["dual", "codex"]) assert.match(rules(mode)[1], /`yield_time_ms` 55000[\s\S]*Never check sooner/);
  const command = read(path.join(templates, "claude", "commands", "execute-ui-plan.md"));
  assert.match(command, /Make visuals look better\./);
  assert.match(command, /ui-capture\.js/);
});
