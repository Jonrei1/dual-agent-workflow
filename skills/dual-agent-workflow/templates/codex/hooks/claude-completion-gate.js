"use strict";

// Stop hook (dual mode): while an autopilot run owns the worktree, Claude can't end a turn
// with unaudited code changes. With no run (none begun, or finished), ad-hoc edits pass.
// Snapshots catch edits made through shells as well as Claude's editing tools.
const fs = require("node:fs");
const path = require("node:path");
const lib = require("./workflow-lib");
const root = path.resolve(__dirname, "..", "..");

function main() {
  const event = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  if (lib.workflowMode(root) !== "dual") return {};
  if (event.hook_event_name === "SessionStart") {
    return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Dual-agent workflow active. Read CLAUDE.local.md Workflow. Planned app changes: route backend, functions and scraping to Codex through autopilot handoff (open Codex CLI first, headless fallback); Claude builds the frontend; audit PASS before completion. Small ad-hoc fixes need no plan. Never ask the user to hand off or paste work into Codex." } };
  }
  const state = lib.readJsonFile(path.join(root, ".codex", "autopilot", "status.json"));
  if (!state || !lib.runStates.includes(state.state) || !lib.planPattern.test(state.plan || "")) return {};
  if (lib.stoppedStates.includes(state.state)) return state.reason ? { systemMessage: `Task blocked, not complete: ${state.reason}` } : {};
  // Codex is still working; Claude's background wait reports when it ends.
  if (state.state === "running" || !lib.treeExists(root, state.startTree)) return {};
  const current = lib.snapshot(root);
  const code = lib.changedFiles(root, state.startTree, current).filter((name) => !/\.(?:json|ya?ml|toml|ini|lock)$/i.test(name));
  if (!code.length) return {};
  const planText = fs.readFileSync(path.join(root, state.plan), "utf8");
  const auditor = lib.auditAuditor(lib.frontmatter(planText), lib.parsePhases(planText));
  const audit = lib.readJsonFile(path.join(lib.taskVerifyDir(root, state.slug), "code-audit.json"));
  if (lib.auditMatches(audit, auditor, state.startTree, current, lib.gateInputs(root, state.plan))) return {};
  const reason = state.state === "paused"
    ? `Phase passed; run node .codex/autopilot.js handoff ${state.plan} --phase ${state.nextPhase} and start wait in this turn.`
    : `Complete final QA and run node .codex/autopilot.js audit ${state.plan}. Route Codex audit findings through Codex, then audit again. If blocked, record stop --reason and report the blocker instead of claiming success.`;
  return event.stop_hook_active ? { systemMessage: `Workflow remains incomplete: ${reason}` } : { decision: "block", reason };
}

try { console.log(JSON.stringify(main())); }
catch (error) {
  console.error(`Workflow completion check failed: ${error.message}`);
  process.exitCode = 2;
}
