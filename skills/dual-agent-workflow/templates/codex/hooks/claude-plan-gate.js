/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Claude Code PostToolUse hook for ExitPlanMode, installed in .claude/settings.local.json.
// When the user approves a plan, it reminds Claude of the workflow's next steps: confirm the
// role for this plan, and as orchestrator save the plan locally, check it, hand it to Codex
// and watch the run in the background. It only adds context; it never blocks.

const fs = require("node:fs");
const path = require("node:path");
const lib = require("./workflow-lib");

let input = "";
try {
  input = fs.readFileSync(0, "utf8");
} catch {
  // no stdin
}
let event = {};
try {
  event = JSON.parse(input || "{}");
} catch {
  event = {};
}

const approved = !event.tool_response || !/reject|denied|not approved/i.test(JSON.stringify(event.tool_response).slice(0, 2000));
if (!approved) {
  process.stdout.write("{}\n");
  process.exit(0);
}

const context = `Plan approved. Follow CLAUDE.local.md, section Workflow.
Route THIS plan by task type without asking: backend, functions and scraping go to Codex; Claude builds all frontend itself after Codex finishes. Ask only if the type is unclear. For ui: yes list the frontend under ## Frontend (Claude). Save and check the plan, run review when required, run begin before any edits (also for UI-only plans), then handoff --phase N with run_in_background: true. No user handoff is needed.
When wait returns, review the reports and diff, build and audit the frontend (attest ui), run the QA pass (attest qa) and autopilot.js audit PLAN in the background. Route backend findings to Codex, fix frontend yourself, then commit with approval, run finish and write the task summary. Never claim completion without a current PASS code audit.`;

// A --claude-only project has no Codex: Claude builds the whole plan itself.
const claudeOnly = `Plan approved. Follow CLAUDE.local.md, section Workflow. This project has no Codex: implement THIS plan yourself, phase by phase.
Record the base HEAD first. Per phase: edit, run its gate and the project checks, then ask approval before each commit. For ui: yes, run the Playwright UI audit after building the frontend.
After the last phase: one /ponytail-review QA pass over the whole diff, graphify update ., then the task summary.`;

process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: lib.workflowMode(path.resolve(__dirname, "..", "..")) === "claude" ? claudeOnly : context } }) + "\n");
