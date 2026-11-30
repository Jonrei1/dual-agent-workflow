"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const repo = path.join(__dirname, "..");
const skill = path.join(repo, "skills", "dual-agent-workflow");
const templates = path.join(skill, "templates");

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
}

const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const { forMode } = require(path.join(templates, "codex", "hooks", "workflow-lib"));
const docs = [path.join(repo, "README.md"), path.join(skill, "SKILL.md"), path.join(repo, "commands", "setup.md")];
// README sections that deliberately talk about what was removed.
const upgradeSection = /^## Upgrading\n[\s\S]*?(?=^## |$(?![\s\S]))/m;

test("v4 templates and docs describe the single-driver protocol and no removed feature", () => {
  const removed = /autopilot\.js run|--new-terminal|\btriage\b|phase\.json|checks-fix|\*\*UI audit:\*\*|parallelWithChecks|ui\.paths|--playwright-codex|--update-sections|usageSummary|usage\.jsonl/i;
  for (const file of [...files(templates), ...docs, ...files(path.join(skill, "scripts"))]) {
    let text = read(file);
    if (file === docs[0]) text = text.replace(upgradeSection, "");
    assert.ok(!removed.test(text), `${path.relative(repo, file)} mentions a removed feature outside the upgrade notes`);
  }
});

test("Impeccable, the caveman skill copies and the shared layout are gone from code, templates and docs", () => {
  const gone = /impeccable|--shared|PRODUCT\.md|DESIGN\.md/i;
  const code = [...files(templates), ...files(path.join(skill, "scripts")), ...docs, path.join(repo, "package.json"), ...files(path.join(repo, ".claude-plugin"))];
  for (const file of code) {
    let text = read(file);
    if (file === docs[0]) text = text.replace(upgradeSection, "");
    // The installer keeps the hashes and notices that clean up what older versions installed.
    if (file === path.join(skill, "scripts", "install.js")) text = text.replace(/RETIRED[\s\S]*?\];/, "").replace(/^.*(?:caveman|shared layout|--shared).*$/gm, "");
    assert.ok(!gone.test(text), `${path.relative(repo, file)} still mentions a removed feature`);
  }
  assert.ok(!fs.existsSync(path.join(templates, "skills")), "the caveman template is gone");
});

test("the rules wire in ponytail, taste-skill, the headed or headless question and Claude-owned frontend", () => {
  const claude = forMode(read(path.join(templates, "CLAUDE.workflow.md")), "dual");
  assert.ok(claude.trimEnd().split("\n").length <= 105);
  assert.ok(/```md\n([\s\S]*?)```/.exec(claude)[1].trimEnd().split("\n").length <= 25);
  for (const term of ["AskUserQuestion", "review", "handoff", "wait", "final-ui-audit.md", ".codex/tasks/", "git commit"]) assert.ok(claude.includes(term), term);
  for (const term of ["final-qa.md", "QA: PASS", "Codex review/audit: yes | no", "### Frontend", "Claude builds every frontend, from the start", "## Frontend (Claude)", "backend only", "Don't write app files while the run is active", "/ponytail-review", "redesign-existing-projects", "design-taste-frontend", "headed", "headless", "mcp__playwright-headed__*", "- Browser:", "worktree", "/execute-ui-plan", "frontend-ai-slop.md", "ui-ux-pro-max", "systematic-debugging"]) assert.ok(claude.includes(term), term);
  assert.match(claude, /^<!-- dual-agent-workflow:end -->\n?$/m);
  const codex = forMode(read(path.join(templates, "AGENTS.codex.md")), "dual");
  for (const text of [claude, codex]) assert.ok(text.includes('graphify query "<specific question>" --budget 800'));
  assert.match(claude, /backend and API, standalone functions and logic, and web scraping/);
  assert.match(claude, /Route every new plan that changes app code by task type, without asking/);
  assert.match(codex, /standalone functions and logic, and web scraping/);
  assert.match(codex, /saved fixtures/);
  assert.match(claude, /autopilot\.js review [^\n]*run_in_background: true/);
  assert.match(codex, /Never create or edit frontend files/);
  assert.match(codex, /Claude builds every frontend/);
  assert.match(codex, /ponytail/);
  assert.match(codex, /MUST FIX/);
  assert.match(read(path.join(templates, "plans", "_template.md")), /- Browser: <headless \| headed>/);
  const gate = read(path.join(templates, "codex", "hooks", "claude-plan-gate.js"));
  assert.ok(/const context = `([\s\S]*?)`;/.exec(gate)[1].split("\n").length <= 5);
  assert.match(gate, /headed or headless/);
  assert.match(gate, /Claude builds all frontend itself/);
  assert.match(gate, /without asking: backend, functions and scraping go to Codex/);
  const template = read(path.join(templates, "plans", "_template.md"));
  assert.match(template, /## Frontend \(Claude\)/);
  assert.doesNotMatch(template, /Polish focus|polishes the visuals/);
  assert.match(read(path.join(templates, "codex", "hooks", "claude-verify.js")), /ANY change to frontend files/);
});

test("single-agent rules are short, carry nothing about the absent agent and spend tokens carefully", () => {
  const claude = forMode(read(path.join(templates, "CLAUDE.workflow.md")), "claude");
  assert.ok(claude.trimEnd().split("\n").length <= 85);
  assert.ok(/```md\n([\s\S]*?)```/.exec(claude)[1].trimEnd().split("\n").length <= 25);
  assert.doesNotMatch(claude, /handoff|autopilot\.js (review|wait)|Codex implements|<!-- only/);
  for (const term of ["graphify query \"<specific question>\" --budget 800", "codex --search exec", "caveman", "/ponytail-review", "Before every git commit", "Approving a commit also approves the next phase", "git commit --only", "final-ui-audit.md", "mcp__playwright-headed__*"]) assert.ok(claude.includes(term), term);
  const codex = forMode(read(path.join(templates, "AGENTS.codex.md")), "codex");
  assert.doesNotMatch(codex, /Claude|handoff|<!-- only|Never run git commit/);
  for (const term of ["This project uses Codex alone", "wait for explicit approval", "without asking to continue", "once,\n     on the last phase", "$caveman:caveman", "$ponytail:ponytail", "graphify query \"<specific question>\" --budget 800", "git commit --only", "final-ui-audit.md", "taste-skill"]) assert.ok(codex.includes(term), term);
  const template = forMode(read(path.join(templates, "plans", "_template.md")), "codex");
  assert.doesNotMatch(template, /Claude|<!-- only/);
  assert.match(read(path.join(templates, "codex", "hooks.json")), /SessionStart[\s\S]*\.codex\/workflow\/CODEX\.md/);
  assert.doesNotMatch(read(path.join(templates, "codex", "hooks.json")), /hook-guard/);
});

test("dual mode continues verified phases without commits and asks approval after the final audit", () => {
  const claude = forMode(read(path.join(templates, "CLAUDE.workflow.md")), "dual");
  const codex = forMode(read(path.join(templates, "AGENTS.codex.md")), "dual");
  assert.match(claude, /handoff .*--phase N/);
  assert.match(claude, /open Codex CLI is discovered and resumed automatically/);
  assert.match(claude, /Paused \(0\): review the verified phase and leave it uncommitted\. Run handoff --phase for the next id and start wait in the same turn without asking\./);
  assert.match(codex, /Claude reviews and starts the next handoff without committing/);
  for (const rules of [claude, codex]) {
    assert.match(rules, /After the final audit passes.*one commit per phase on the task branch/);
    assert.match(rules, /The user merges the task branch/);
  }
  assert.match(claude, /Before every git commit \(phase, frontend, QA fix or retry\)/);
  assert.match(claude, /ask with AskUserQuestion and wait for explicit approval/);
  assert.match(claude, /Prior approval never covers another commit/);
  assert.match(claude, /Never commit failed or unfinished phases/);
  assert.match(claude, /git commit --only/);
  assert.match(claude, /pre-existing user changes, stop and explain/);
  assert.match(claude, /never bypass hooks or treat silence as approval/i);
  assert.match(claude, /skip empty commits/);
  assert.match(claude, /one full \/ponytail-review from the task baseline through the working tree/);
  assert.match(claude, /base HEAD and all commit SHAs/);
  assert.doesNotMatch(claude, /Never run git commit|\/ponytail-review uncommitted/);
  assert.match(read(path.join(templates, "AGENTS.codex.md")), /Never run git commit, git add, git stash or git push/);
  assert.match(forMode(read(path.join(templates, "plans", "_template.md")), "dual"), /Suggested commit \(Claude proposes after PASS; requires approval\)/);
});

test("docs state the call counts, the single-agent modes and every plugin", () => {
  for (const file of docs.slice(0, 2)) {
    const text = read(file);
    assert.match(text, /one per phase for high-risk plans|phases \+ reworks/);
    assert.match(text, /one .*alignment call|1 \+ reworks/i);
    assert.match(text, /--claude-only/);
    assert.match(text, /--codex-only/);
    assert.match(text, /caveman/);
    assert.doesNotMatch(text, /1 \+ UI reworks/);
    assert.match(text, /no UI calls|no headless UI calls|Claude runs the UI audit in your interactive session/);
    assert.match(text, /ponytail/);
    assert.match(text, /taste-skill/);
  }
  assert.match(read(docs[2]), /ponytail/);
  assert.match(read(docs[2]), /--claude-only\|--codex-only/);
  assert.match(read(docs[0]), /Several developers, one repo/);
  assert.match(read(docs[0]), /playwright-headed/);
});

test("versions and manifests agree on v4.3", () => {
  for (const file of ["package.json", "package-lock.json", ".claude-plugin/plugin.json"]) assert.strictEqual(JSON.parse(read(path.join(repo, file))).version, "4.3.0");
  const marketplace = JSON.parse(read(path.join(repo, ".claude-plugin", "marketplace.json")));
  assert.match(marketplace.plugins[0].description, /ponytail/);
  assert.match(marketplace.plugins[0].description, /--codex-only/);
  assert.match(JSON.parse(read(path.join(repo, "package.json"))).repository, /dual-agent-workflow/);
  assert.ok(JSON.parse(read(path.join(repo, "package.json"))).files.includes("skills"));
});

test("the UI command follows the project's mode: Codex rework and autopilot audit only with Codex and a begun plan", () => {
  const command = fs.readFileSync(path.join(templates, "claude", "commands", "execute-ui-plan.md"), "utf8");
  assert.match(command, /in a Claude-only project fix it yourself/);
  assert.match(command, /in a Claude \+ Codex project with a plan that ran\s+`begin`/);
  assert.match(command, /otherwise QA \(\/ponytail-review/);
});
