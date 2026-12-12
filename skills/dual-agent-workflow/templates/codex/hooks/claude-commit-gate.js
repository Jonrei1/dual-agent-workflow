"use strict";

const fs = require("node:fs");
const path = require("node:path");
const lib = require("./workflow-lib");
const root = path.resolve(__dirname, "..", "..");
const gitCommit = /^[ \t]*(?:[A-Z_]\w*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|()"'<>])*[ \t]+)*(?:git(?:\.exe)?|"git(?:\.exe)?"|'git(?:\.exe)?')[ \t]+(?:(?:-[Cc]|--(?:git-dir|work-tree|namespace))[ \t]+(?:"[^"]*"|'[^']*'|[^\s"';&|]+)[ \t]+|--[^\s;&|]+[ \t]+)*(?:commit|"commit"|'commit')(?=$|[\s;&|()<>])/i;
const quoted = String.raw`(?:"[^"\r\n$\x60\\!]+"|'[^'\r\n]+')`;
const pathArg = String.raw`(?:[\w./@+,\-]+|${quoted})`;
const standaloneCommit = new RegExp(String.raw`^[ \t]*git(?:\.exe)?[ \t]+commit[ \t]+--only(?:[ \t]+(?:-m|--message)[ \t]+${quoted})+[ \t]+--(?:[ \t]+${pathArg})+[ \t]*$`, "i");
const powershellQuotes = /[\u2018-\u201f]/;

function hasCommit(command) {
  const tokens = /@"\r?\n[\s\S]*?^"@|@'\r?\n[\s\S]*?^'@|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|(?:^|(?<=[ \t;&|()]))#[^\r\n]*|<<<|>\||<<(-?)[ \t]*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|\\?([^\s;&|<>()]+))|(\r?\n|&&|\|\||[;|(])/gm;
  const heredocs = [];
  if (gitCommit.test(command)) return true;
  for (let token; (token = tokens.exec(command));) {
    const [, stripTabs, single, double, bare, boundary] = token;
    if (stripTabs !== undefined) heredocs.push({ delimiter: single ?? double ?? bare, stripTabs });
    if (!boundary) continue;
    if (boundary.endsWith("\n") && heredocs.length) {
      // Skip the bodies in declaration order, then resume at the next command line.
      let next = tokens.lastIndex;
      for (const { delimiter, stripTabs } of heredocs) {
        const lines = /([^\r\n]*)(?:\r?\n|$)/gy;
        lines.lastIndex = next;
        next = command.length;
        for (let line; (line = lines.exec(command))?.[0];) {
          if ((stripTabs ? line[1].replace(/^\t+/, "") : line[1]) === delimiter) {
            next = lines.lastIndex;
            break;
          }
        }
      }
      heredocs.length = 0;
      tokens.lastIndex = next;
    }
    if (gitCommit.test(command.slice(tokens.lastIndex))) return true;
  }
  return false;
}

function denial(event) {
  const command = event.tool_input?.command || "";
  if ((!gitMode && !hasCommit(command)) || lib.workflowMode(root) !== "dual") return;
  const statusFile = path.join(root, ".codex", "autopilot", "status.json");
  const status = lib.readJsonFile(statusFile);
  if (!status && fs.existsSync(statusFile)) throw new Error("Task status could not be read. Retry after the status file is readable.");
  // Close ends backend execution, so final QA and audit may still be pending in a done run.
  // `autopilot.js finish` archives the status, after which commits need only approval.
  if (!lib.runStates.includes(status?.state)) return;
  if (!lib.planPattern.test(status.plan) || status.slug !== path.basename(status.plan, ".md")) throw new Error("Task status has an invalid plan.");

  const planArg = `'${status.plan.replace(/'/g, event.tool_name === "PowerShell" ? "''" : "'\\''")}'`;
  const auditCommand = `node .codex/autopilot.js audit ${planArg}`;
  const deny = (reason) => `${reason} Run ${auditCommand} before requesting commit approval.`;
  const branch = lib.currentBranch(root);
  if (!branch || (!status.stay && lib.isDefaultBranch(root, branch))) return deny(`Switch to a task branch before committing ${status.slug}.`);
  const audit = lib.readJsonFile(path.join(lib.taskVerifyDir(root, status.slug), "code-audit.json"));
  if (audit?.verdict !== "PASS") return deny("The task needs a passing final code audit.");
  const tree = lib.snapshot(root, { useWorktreeIndex: gitMode });
  if (audit.tree !== tree) return deny("The working tree changed since the passing audit.");
  const planText = fs.readFileSync(path.join(root, status.plan), "utf8");
  const auditor = lib.auditAuditor(lib.frontmatter(planText), lib.parsePhases(planText));
  if (!lib.auditMatches(audit, auditor, status.startTree, tree, lib.gateInputs(root, status.plan))) return deny("The passing audit is stale for the current task inputs.");
  if (gitMode) {
    if (!lib.commitMatchesAudit(root, tree)) return deny("The proposed commit contains changes that differ from the passing audit.");
    return;
  }
  const cwd = lib.gitOut(event.cwd || process.cwd(), ["rev-parse", "--show-toplevel"]);
  if (!standaloneCommit.test(command) || (event.tool_name === "PowerShell" && powershellQuotes.test(command))
      || !cwd || fs.realpathSync.native(cwd) !== fs.realpathSync.native(root)) {
    return deny('Use a standalone git commit --only -m "<message>" -- <explicit paths> in this worktree.');
  }
}

const gitMode = process.argv.includes("--git");
try {
  const event = gitMode ? {} : JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  const reason = denial(event);
  if (gitMode) {
    if (reason) {
      console.error(reason);
      process.exitCode = 1;
    }
  } else {
    console.log(JSON.stringify(reason ? { hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason,
    } } : {}));
  }
}
catch (error) {
  console.error(`Workflow commit check failed: ${error.message}`);
  process.exitCode = gitMode ? 1 : 2;
}
