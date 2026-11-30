"use strict";

const fs = require("node:fs");
const path = require("node:path");
const lib = require("./workflow-lib");
const root = path.resolve(__dirname, "..", "..");
// shortcut: matches literal Git commands, use a Git hook if enforcement must cover scripts and aliases.
const gitCommit = /\bgit(?:\.exe)?["']?\s+(?:(?:-[Cc]|--(?:git-dir|work-tree|namespace))\s+(?:"[^"]*"|'[^']*'|[^\s"';&|]+)\s+|--[^\s;&|]+\s+)*["']?commit(?=$|[\s"';&|()<>])/i;

function main() {
  const event = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  if (!gitCommit.test(event.tool_input?.command || "") || lib.workflowMode(root) !== "dual") return {};
  const statusFile = path.join(root, ".codex", "autopilot", "status.json");
  const status = lib.readJsonFile(statusFile);
  if (!status && fs.existsSync(statusFile)) throw new Error("Task status could not be read. Retry after the status file is readable.");
  // Close ends backend execution, so final QA and audit may still be pending in a done run.
  if (!["running", "paused", "stuck", "failed", "done"].includes(status?.state)) return {};
  if (!lib.planPattern.test(status.plan) || status.slug !== path.basename(status.plan, ".md")) throw new Error("Task status has an invalid plan.");

  const planArg = `'${status.plan.replace(/'/g, event.tool_name === "PowerShell" ? "''" : "'\\''")}'`;
  const auditCommand = `node .codex/autopilot.js audit ${planArg}`;
  const deny = (reason) => ({ hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `${reason} Run ${auditCommand} before requesting commit approval.`,
  } });
  const branch = lib.currentBranch(root);
  if (!branch || lib.isDefaultBranch(root, branch)) return deny(`Switch to a task branch before committing ${status.slug}.`);
  const audit = lib.readJsonFile(path.join(lib.taskVerifyDir(root, status.slug), "code-audit.json"));
  if (audit?.verdict !== "PASS") return deny("The task needs a passing final code audit.");
  if (audit.tree !== lib.snapshot(root)) return deny("The working tree changed since the passing audit.");
  return {};
}

try { console.log(JSON.stringify(main())); }
catch (error) {
  console.error(`Workflow commit check failed: ${error.message}`);
  process.exitCode = 2;
}
