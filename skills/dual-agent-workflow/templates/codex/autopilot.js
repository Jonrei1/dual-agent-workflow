/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Autopilot: run an approved plan end to end, handed to Codex automatically.
//
// Claude records the task baseline, then runs handoff in the background. It starts
// the open Codex terminal automatically; no session means headless fallback.
// Interactive Codex calls phase/verify/close; the host owns those in headless fallback. Claude builds frontend,
// then audit records Claude's final QA or sends the backend diff to Codex for read-only review.
//
//   node .codex/autopilot.js check   .codex/plans/<slug>.md      planning checklist (exit 1 if not runnable)
//   node .codex/autopilot.js handoff .codex/plans/<slug>.md      use the open Codex CLI, or headless fallback [--phase N] [--continue]
//                                                                 [--thread <id>]
//   node .codex/autopilot.js wait    .codex/plans/<slug>.md      block until the run is done, stuck or failed
//   node .codex/autopilot.js begin   .codex/plans/<slug>.md      start snapshot [--stay] [--manual-tests]
//   node .codex/autopilot.js review  .codex/plans/<slug>.md      read-only Codex plan review before handoff
//   node .codex/autopilot.js attest  .codex/plans/<slug>.md qa|ui  bind a PASS in final-qa.md / final-ui-audit.md to the current tree
//   node .codex/autopilot.js audit   .codex/plans/<slug>.md      final audit [--retry]
//   node .codex/autopilot.js phase   .codex/plans/<slug>.md <N>  snapshot the phase's starting tree
//   node .codex/autopilot.js verify  .codex/plans/<slug>.md <N>  gate, then claude-verify.js --run
//   node .codex/autopilot.js stop    .codex/plans/<slug>.md      Codex can't go on: --reason "<why>" (state stuck)
//   node .codex/autopilot.js close   .codex/plans/<slug>.md      graphify update, then done
//   node .codex/autopilot.js finish  .codex/plans/<slug>.md      archive the run after its commits; the gates switch off
//
// Exit codes: 0 ok / PASS, 1 failed, 2 gate failed (fix and verify again),
// 3 NEEDS REWORK (read .codex/verify/<slug>/alignment.md, fix, verify again), 4 stuck (stop),
// 6 wait timed out.
//
// `begin` records a baseline: every gate and check run on the untouched starting tree. A gate
// or check that later fails only with errors from that baseline doesn't block the run. Running
// `begin` again for the same task keeps that baseline and accepts the current plan and verify.json.
// `wait` watches the Codex session the plan went to: if Codex's turn ends (or the session
// closes) while the run is still going, it marks the run stuck instead of waiting forever.
//
// This helper never commits, stages or pushes. Claude verifies one phase at a time and
// asks approval for commits after the final audit. Snapshots track diffs (workflow-lib.js).
// Progress: .codex/autopilot/status.json and .codex/autopilot/<slug>.log.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile, spawnSync } = require("node:child_process");
const { promisify } = require("node:util");
const lib = require("./hooks/workflow-lib");

const execFileAsync = promisify(execFile);

const valueFlags = new Set(["--thread", "--phase", "--since", "--timeout", "--wait", "--reason"]);
const args = process.argv.slice(2);
const flags = new Set();
const flagValues = {};
const positional = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (!arg.startsWith("--")) {
    positional.push(arg);
    continue;
  }
  const [name, inline] = arg.split(/=(.*)/s);
  flags.add(name);
  if (inline !== undefined) flagValues[name] = inline;
  else if (valueFlags.has(name) && args[i + 1] !== undefined) flagValues[name] = args[++i];
}
const flagValue = (name) => flagValues[name] || "";
const commands = ["check", "review", "attest", "audit", "handoff", "wait", "begin", "phase", "verify", "stop", "close", "finish"];
const command = commands.includes(positional[0]) ? positional.shift() : "";
const [planArg, phaseArg] = positional;
const repoRoot = path.resolve(__dirname, "..");
const runDir = path.join(repoRoot, ".codex", "autopilot");
const statusPath = path.join(runDir, "status.json");
const handoffPath = path.join(runDir, "handoff.json");
const verifyScript = path.join(repoRoot, ".codex", "hooks", "claude-verify.js");
const callTimeoutMs = 30 * 60 * 1000;
const activeTimeoutMs = 6 * 60 * 60 * 1000;
const maxReworks = 2;
const maxGateFailures = 3;
const exitCodes = { failed: 1, gate: 2, rework: 3, stuck: 4, timeout: 6 };

// A deliberate stop: state is "stuck" (needs a human decision) or "failed" (broken step).
class Stop extends Error {
  constructor(state, reason) {
    super(reason);
    this.state = state;
  }
}

// A wrong call (bad phase, step out of order). It doesn't change the run's state.
class Usage extends Error { }

let slug = "";
let planRel = "";
let logPath = "";
let status = {};

function readFile(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

const readJson = lib.readJsonFile;

function tail(text, max) {
  return text.length > max ? `...${text.slice(-max)}` : text;
}

function log(line) {
  const stamped = `[${new Date().toISOString()}] ${line}`;
  console.log(stamped);
  if (logPath) fs.appendFileSync(logPath, stamped + "\n");
}

function setStatus(fields) {
  const next = { ...status, ...fields, updated: new Date().toISOString() };
  const text = JSON.stringify(next, null, 2) + "\n";
  const pending = `${statusPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(pending, text);
    for (let attempt = 1; ; attempt += 1) {
      try {
        fs.renameSync(pending, statusPath);
        break;
      } catch (error) {
        if (!["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
        if (attempt === 20) {
          fs.writeFileSync(statusPath, text);
          break;
        }
        // Windows can briefly deny replacing a file that another process is reading.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    status = next;
  } finally {
    fs.rmSync(pending, { force: true });
  }
}

function run(command, commandArgs, options = {}) {
  return spawnSync(command, commandArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    timeout: callTimeoutMs,
    ...options,
  });
}

function runCodex(commandArgs, options = {}) {
  return lib.runCodex(repoRoot, commandArgs, { timeout: callTimeoutMs, ...options });
}

function snapshot() {
  return lib.snapshot(repoRoot);
}

function saveOutput(name, result) {
  const file = path.join(runDir, `${slug}.${name}.out.log`);
  fs.writeFileSync(file, `${result.stdout || ""}\n${result.stderr || ""}`);
  return path.relative(repoRoot, file);
}

// This task's reports: .codex/verify/<slug>/ (verify state, log, alignment, diffs).
function taskFile(name) {
  return path.join(lib.taskVerifyDir(repoRoot, slug), name);
}

function taskFileRel(name) {
  return path.relative(repoRoot, taskFile(name)).split(path.sep).join("/");
}

// Who runs this: the git identity plus the OS user and machine, so a second developer who
// hits the run lock can see whose run it is.
function currentOwner() {
  const email = lib.gitOut(repoRoot, ["config", "user.email"]);
  let username = process.env.USERNAME || process.env.USER || "unknown";
  try { username = os.userInfo().username; } catch { /* Restricted Windows accounts may have no passwd entry. */ }
  return `${email || "unknown git user"} (${username}@${os.hostname()})`;
}

function readPlan() {
  const text = readFile(path.join(repoRoot, planRel));
  return { text, meta: lib.frontmatter(text), phases: lib.parsePhases(text) };
}

function assertPlanValid(plan) {
  const problems = lib.planProblems(repoRoot, slug, plan.text);
  if (problems.length) throw new Stop("failed", `${planRel} isn't runnable:\n  - ${problems.join("\n  - ")}`);
}

// A gate passes when it exits 0, or when it fails only with errors that were already there
// before the task started (the baseline `begin` recorded). Result: { ok, preexisting } or
// { ok: false, gate, summary }.
async function runGates(phase, { full, signal }) {
  if (status.manualTests) {
    log("gate/check: skipped (manual tests; the user runs them)");
    return { ok: true, preexisting: [], manual: true };
  }
  const commands = lib.checkCommands(repoRoot, phase.gates);
  const tree = snapshot();
  const inputs = gateInputs();
  const { checked } = status;
  if (checked?.ok && (checked.full || !full) && checked.tree === tree && commands.every((cmd) => checked.commands.includes(cmd))
      && Object.entries(inputs).every(([name, hash]) => checked.inputs?.[name] === hash)) {
    log(`gate/check: reused result for tree ${tree.slice(0, 7)}`);
    const previous = taskFile(`phase-${checked.phase}.checks.log`);
    if (checked.phase !== phase.id && fs.existsSync(previous)) fs.copyFileSync(previous, taskFile(`phase-${phase.id}.checks.log`));
    return checked;
  }

  const checks = full ? { commands, notes: [] } : lib.affectedChecks(repoRoot, commands, lib.changedFiles(repoRoot, status.startTree, tree, lib.workflowPaths));
  const narrowed = new Map(checks.notes.filter((note) => note.command).map((note) => [note.command, note]));
  for (const note of checks.notes) if (!note.command) log(`gate/check: skipped ${note.original} (no affected test files)`);
  const baseline = lib.readBaseline(repoRoot, slug);
  for (const cmd of checks.commands) {
    const note = narrowed.get(cmd);
    log(`gate/check: ${cmd}${note ? ` (affected tests: ${note.files.join(", ")})` : ""}`);
  }
  const results = await lib.runCommandsAsync(repoRoot, checks.commands, { timeout: callTimeoutMs, signal });
  if (signal?.aborted || (status.verifyPid === process.pid && (!refreshVerifyOwner() || status.state !== "running"))) throw new Usage("This verification is no longer active.");
  const reportDir = lib.taskVerifyDir(repoRoot, slug);
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, `phase-${phase.id}.checks.log`), results.map((r) => `$ ${r.cmd} (${r.status})\n${r.output}`).join("\n\n"));
  const record = { tree, commands, inputs, full: full || checks.notes.length === 0, phase: phase.id, ...gateResult(results, baseline, narrowed) };
  setStatus({ checked: record });
  return record;
}

function gateResult(results, baseline, narrowed) {
  const preexisting = [];
  for (const result of results) {
    if (result.ok) continue;
    const original = narrowed.get(result.cmd)?.original || result.cmd;
    const failure = lib.classifyFailure(baseline, original, result.output);
    if (failure.preexisting) {
      log(`gate: ${result.cmd} fails only with errors that were there before the task started; not blocking`);
      preexisting.push(original);
      continue;
    }
    const output = tail(result.output, 3000);
    // A killed run's partial output (e.g. pytest progress dots) is not a diagnosis.
    if (result.status === "timed out") {
      return { ok: false, preexisting, gate: result.cmd, summary: `Status: timed out after ${Math.round(callTimeoutMs / 60000)} min (killed; output is partial, likely a hung test)\n\nPartial output:\n${output}` };
    }
    const newPart = failure.known && failure.newLines.length ?`New since the task started:\n${failure.newLines.slice(0, 60).join("\n")}\n\nFull output:\n` : "";
    return { ok: false, preexisting, gate: result.cmd, summary: `Status: ${result.status}\n${newPart}${output}` };
  }
  return { ok: true, preexisting };
}

const manualTestNote = "Tests were not run by autopilot. The user runs them manually.";

function gateNoteFor(phase, preexisting = []) {
  if (status.manualTests) return manualTestNote;
  const note = `gates and project checks passed (run by autopilot): ${phase.gates.join(" && ")}`;
  return preexisting.length
    ? `${note}. Except: ${preexisting.map((gate) => `\`${gate}\``).join(", ")} still fail, but only with errors that were already in the repo before the task started (not caused by this phase; don't flag them)`
    : note;
}

// Normal-risk plans review the whole task on the last phase. High-risk plans review each phase.
async function verify(phase, phaseBase, preexisting, signal) {
  const plan = readPlan();
  const once = plan.meta.risk !== "high";
  if (once && plan.phases.at(-1).id !== phase.id) {
    const gateStatus = status.manualTests ? "uses manual tests" : "passes on gates and checks";
    log(`verify: phase ${phase.id} ${gateStatus}; the alignment review runs once, on the last phase`);
    setStatus({ phases: { ...(status.phases || {}), [phase.id]: { verdict: "PASS", alignment: "deferred", checks: status.manualTests ? "manual" : "pass", preexisting } } });
    return true;
  }
  const base = once && lib.treeExists(repoRoot, status.startTree) ? status.startTree : phaseBase;
  const alignmentStep = status.manualTests ? "alignment with manual tests" : "alignment after green gates and checks";
  log(`verify: phase ${phase.id} (${alignmentStep}${base === phaseBase ? "" : ", over the whole task"})`);
  const gateNote = gateNoteFor(phase, preexisting);
  try {
    await execFileAsync(process.execPath, [verifyScript, "--run", "--base", base, "--plan", planRel, "--phase", phase.id, "--gate", gateNote], {
      cwd: repoRoot, windowsHide: true, timeout: 2 * callTimeoutMs, maxBuffer: 256 * 1024 * 1024, signal,
    });
  } catch (error) {
    if (signal?.aborted) throw new Usage("This verification is no longer active.");
    throw new Stop("failed", `verification didn't run: ${typeof error.code === "number" ? `exit ${error.code}` : error.message}`);
  }
  if (!refreshVerifyOwner() || status.state !== "running") throw new Usage("This verification is no longer active.");
  const state = readJson(taskFile("state.json")) || {};
  const verdict = state.lastVerdict || "none";
  if (verdict === "NOT RUN") throw new Stop("failed", `the alignment review didn't start; see ${taskFileRel("last.log")}`);
  const checks = status.manualTests ? "manual" : state.lastChecks;
  log(`verdict: ${verdict} (alignment ${state.lastAlignment || "?"}, checks ${checks || "?"}; see ${taskFileRel("alignment.md")})`);
  const phases = { ...(status.phases || {}) };
  phases[phase.id] = { verdict, alignment: state.lastAlignment, checks, preexisting, reports: `${state.lastReports || ""}/phase-${phase.id}.*` };
  setStatus({ phases });
  return verdict === "PASS";
}

function needsPlanReview(plan) {
  return plan.meta.review === "codex" || plan.meta.risk === "high";
}

const reviewSchema = {
  type: "object", properties: {
    findings: { type: "array", items: { type: "object", properties: Object.fromEntries(["phase", "problem", "evidence", "proposedFix"].map((key) => [key, { type: "string" }])), required: ["phase", "problem", "evidence", "proposedFix"], additionalProperties: false } },
    verdict: { type: "string", enum: ["APPROVE", "CHANGES NEEDED"] },
  }, required: ["findings", "verdict"], additionalProperties: false,
};

function cmdReview() {
  const plan = readPlan();
  assertPlanValid(plan);
  const prompt = `Review this plan against the codebase. Do not edit the plan or any source file.
Check files that do not exist, missed dependents (use graphify query when available), missing
test gates, unclear acceptance criteria, Hands off interfaces the next phase cannot rely on,
and risky ordering. For each finding, name its phase, problem, file or graph evidence and
proposed fix. Propose an intermediate phase when a prerequisite is missing; do not renumber
phases. Return the findings and APPROVE or CHANGES NEEDED using the supplied schema.
Never commit, stage, stash or push.

Plan: ${planRel}
${plan.text}`;
  log("codex: read-only plan review");
  const result = lib.runCodexJson(repoRoot, { prompt, schema: reviewSchema, dir: runDir, name: `${slug}.review`, timeout: callTimeoutMs });
  const output = saveOutput("codex.review", { stdout: result.text });
  if (result.error || result.status !== 0) throw new Usage(`plan review failed: ${result.error?.message || `exit ${result.status}`}; see ${output}`);
  const reviewed = result.structured;
  if (!["APPROVE", "CHANGES NEEDED"].includes(reviewed?.verdict) || !Array.isArray(reviewed.findings) || reviewed.findings.some((item) => !item || ["phase", "problem", "evidence", "proposedFix"].some((key) => typeof item[key] !== "string"))) {
    throw new Usage(`plan review returned invalid findings; see ${path.relative(repoRoot, result.outFile)}`);
  }
  const reportDir = lib.taskVerifyDir(repoRoot, slug);
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, "plan-review.json"), JSON.stringify(reviewed, null, 2) + "\n");
  for (const finding of reviewed.findings) console.log(`\nPhase ${finding.phase}: ${finding.problem}\nEvidence: ${finding.evidence}\nProposed fix: ${finding.proposedFix}`);
  console.log(`\nPLAN REVIEW: ${reviewed.verdict}`);
}

const auditSchema = {
  type: "object", properties: {
    verdict: { type: "string", enum: ["PASS", "NEEDS REWORK"] },
    findings: { type: "array", items: { type: "object", properties: {
      owner: { type: "string", enum: ["Codex"] },
      severity: { type: "string", enum: ["must", "should"] },
      problem: { type: "string" }, evidence: { type: "string" }, proposedFix: { type: "string" },
    }, required: ["owner", "severity", "problem", "evidence", "proposedFix"], additionalProperties: false } },
  }, required: ["verdict", "findings"], additionalProperties: false,
};

async function runVisibleCodeAudit(prompt) {
  const pinned = flagValue("--thread") || lib.verifyConfig(repoRoot).handoff?.thread;
  const found = pinned ? { session: { id: pinned } } : await lib.findCodexSession(repoRoot);
  if (found.error) throw new Error(`Cannot reach the open Codex terminal for audit: ${found.error}.`);
  if (!found.session) {
    log("No Codex session is open in this repo; running the read-only audit headlessly.");
    return null;
  }
  const token = require("node:crypto").randomUUID();
  const request = taskFile("code-audit-request.md");
  fs.writeFileSync(request, `${prompt}\nReturn your final answer as AUDIT ${token} followed by one JSON object matching this schema, without Markdown fences:\n${JSON.stringify(auditSchema)}\nDo not run autopilot audit recursively. Do not write any file, including reports.\n`);
  const message = `Perform the read-only code audit described in ${taskFileRel("code-audit-request.md")}. Return the requested AUDIT token and JSON in this terminal. Do not edit any file.`;
  const queued = runCodex(["queue", "--thread", found.session.id, "--message", message, "--resume"], { timeout: 60 * 1000 });
  saveOutput("audit-queue", queued);
  if (queued.error) throw new Error(`Could not queue the visible audit: ${queued.error.message}.`);
  if (lib.queueFailed(queued)) {
    log("Could not queue and resume the audit in the open Codex session. Running headlessly.");
    return null;
  }
  log(`Code audit running visibly in Codex session ${describeSession(found.session)}.`);
  const deadline = Date.now() + callTimeoutMs;
  while (Date.now() < deadline) {
    const state = await lib.codexThreadState(found.session.id);
    const marker = `AUDIT ${token}`;
    if (state.lastMessage?.includes(marker)) {
      const answer = state.lastMessage.slice(state.lastMessage.indexOf(marker) + marker.length).trim();
      let structured;
      try { structured = JSON.parse(answer); } catch { /* Invalid answers fail closed below. */ }
      return { status: 0, text: state.lastMessage, structured };
    }
    if (["notLoaded", "missing", "systemError"].includes(state.status)) throw new Error(`Codex audit terminal became ${state.status}.`);
    if (state.error) throw new Error(`Codex audit connection failed: ${state.error}`);
    await new Promise((resolve) => setTimeout(resolve, waitTiming.pollMs));
  }
  throw new Error("Codex audit timed out.");
}

async function runCodeAudit(prompt) {
  const headless = async () => lib.runCodexJson(repoRoot, {
    prompt, schema: auditSchema, dir: lib.taskVerifyDir(repoRoot, slug), name: "code-audit", timeout: callTimeoutMs,
  });
  let attempt = () => runVisibleCodeAudit(prompt);
  for (let remaining = 1; remaining >= 0; remaining--) {
    try {
      const result = (await attempt()) ?? await headless();
      saveOutput(remaining ? "code-audit" : "code-audit-retry", { stdout: result.text });
      const reviewed = result.structured;
      if (!result.error && result.status === 0 && ["PASS", "NEEDS REWORK"].includes(reviewed?.verdict) && Array.isArray(reviewed.findings)
        && reviewed.findings.every((item) => item?.owner === "Codex" && ["must", "should"].includes(item.severity)
          && ["problem", "evidence", "proposedFix"].every((key) => typeof item[key] === "string" && item[key].trim()))) return reviewed;
      throw new Error(result.error?.message || (result.status === 0 ? "Codex returned invalid findings." : `Codex exited with status ${result.status}.`));
    } catch (error) {
      if (!remaining) throw new Stop("failed", `Codex code audit failed after a headless retry: ${error.message} See the code-audit output logs.`);
      log(`${error.message} Retrying the read-only audit headlessly.`);
      attempt = headless;
    }
  }
}

async function cmdAudit() {
  if (lib.workflowMode(repoRoot) !== "dual") throw new Usage("audit is required only in dual-agent mode; single-agent verification is unchanged.");
  const plan = readPlan();
  assertPlanValid(plan);
  if (status.slug !== slug || !lib.treeExists(repoRoot, status.startTree)) throw new Usage("Run begin before any task edits so the audit includes all phases.");
  const inputs = gateInputs();
  if (Object.entries(inputs).some(([key, hash]) => status.inputs?.[key] !== hash)) throw new Usage("Plan or verify.json changed since begin; resolve the task baseline before auditing.");
  if (plan.phases.some((phase) => status.phases?.[phase.id]?.verdict !== "PASS")) throw new Usage("Every backend phase must pass verification before the final audit.");
  const auditor = lib.auditAuditor(plan.meta, plan.phases);
  const useCodex = auditor === "Codex";
  const current = snapshot();
  // Any UI change needs the Playwright audit, whatever the plan's ui value says.
  const uiFiles = lib.changedFiles(repoRoot, status.startTree, current).filter((file) => lib.frontendPattern.test(file));
  if (plan.meta.ui === "yes" || uiFiles.length) {
    const changed = uiFiles.length ? `Frontend files changed (${uiFiles.slice(0, 5).join(", ")}${uiFiles.length > 5 ? ", ..." : ""}): ` : "";
    if (!evidence.ui.pass.test(readFile(taskFile(evidence.ui.file)))) throw new Usage(`${changed}Complete the Playwright UI audit (CLAUDE.local.md Frontend; URL and start command from verify.json ui when the plan has no ## UI audit), write UI AUDIT: PASS in final-ui-audit.md, then run attest ${planRel} ui.`);
    const attested = status.attest?.ui;
    if (!lib.treeExists(repoRoot, attested)) throw new Usage(`${changed}Run node .codex/autopilot.js attest ${planRel} ui after the UI audit passes.`);
    // Deleted files count too: the diff between trees lists them.
    const since = lib.changedFiles(repoRoot, attested, current, lib.workflowPaths).filter((file) => lib.frontendPattern.test(file));
    if (since.length) throw new Usage(`UI changed after the UI audit (${since.slice(0, 5).join(", ")}); audit it again, then run attest ${planRel} ui.`);
  }
  if (!useCodex) {
    if (!evidence.qa.pass.test(readFile(taskFile(evidence.qa.file)))) throw new Usage(`Complete final QA, write QA: PASS in final-qa.md, then run attest ${planRel} qa.`);
    if (status.attest?.qa !== current) throw new Usage(`final-qa.md doesn't cover the current tree. Finish QA on the current code, then run attest ${planRel} qa.`);
  }
  if (flags.has("--retry")) {
    const auditStopped = status.step === "audit" || (["stuck", "failed"].includes(status.state)
      && (status.step === "audited" || /^Code audit still needs rework/.test(status.reason || "")));
    setStatus({ auditAttempts: 0, ...(auditStopped ? { state: "running", reason: "" } : {}) });
  }
  const head =lib.gitOut(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  const index = lib.gitOut(repoRoot, ["diff", "--cached", "--binary"]);
  const previous = readJson(taskFile("code-audit.json"));
  if (lib.auditMatches(previous, auditor, status.startTree, current, inputs)) {
    console.log("CODE AUDIT: PASS (current snapshot already reviewed)");
    return 0;
  }
  if (useCodex && (status.auditAttempts || 0) >= maxReworks + 1) throw new Stop("stuck", "Code audit still needs rework after two retries; see code-audit.md.");

  setStatus({ step: "audit", auditVerdict: null, auditStartedAt: new Date().toISOString() });
  log("Final code audit started.");
  try {
    return await finishAudit(plan, useCodex, auditor, { current, head, index, inputs });
  } catch (error) {
    setStatus({ step: "audited", auditVerdict: "FAILED" });
    throw error;
  }
}

// Claude's final QA and UI audit: the report and the PASS line `attest` requires.
const evidence = {
  qa: { file: "final-qa.md", pass: /^QA: PASS[ \t]*\r?$/m },
  ui: { file: "final-ui-audit.md", pass: /^UI AUDIT:\s*PASS\s*$/m },
};

// Binds a PASS report to the tree it reviewed, so later edits make it stale.
function cmdAttest() {
  const kind = evidence[phaseArg];
  if (!kind) throw new Usage(`attest takes qa or ui, not ${phaseArg}`);
  if (status.slug !== slug || !lib.treeExists(repoRoot, status.startTree)) throw new Usage(`no active run for ${planRel}; run begin first`);
  if (!kind.pass.test(readFile(taskFile(kind.file)))) throw new Usage(`${taskFileRel(kind.file)} has no ${phaseArg === "qa" ? "QA: PASS" : "UI AUDIT: PASS"} line; nothing to attest.`);
  const tree = snapshot();
  setStatus({ attest: { ...(status.attest || {}), [phaseArg]: tree } });
  log(`attest: ${kind.file} PASS covers tree ${tree.slice(0, 7)}`);
  console.log(`${kind.file} attested for the current tree. Any later edit${phaseArg === "ui" ? " to a frontend file" : ""} needs a new pass and attest.`);
}

function writeAuditDiff(file, from, to) {
  const trees = [from, to];
  const files = run("git", ["diff", "--no-renames", "--name-only", "-z", ...trees, "--", ".", ...lib.workflowPaths]);
  if (files.status !== 0) throw new Stop("failed", `Could not list audit files: ${files.error?.message || files.stderr}`);
  const backend = files.stdout.split("\0").filter((file) => file && !lib.frontendPattern.test(file));
  const diff = backend.length ? run("git", ["diff", "--no-renames", ...trees, "--", ...backend.map((file) => `:(literal)${file}`)]) : { status: 0, stdout: "" };
  if (diff.status !== 0) throw new Stop("failed", `Could not build the backend audit diff: ${diff.error?.message || diff.stderr}`);
  fs.writeFileSync(taskFile(file), diff.stdout);
}

async function finishAudit(plan, useCodex, auditor, { current, head, index, inputs }) {
  const gate = await runGates({ id: "final", gates: plan.phases.flatMap((phase) => phase.gates) }, { full: true });
  if (!gate.ok) throw new Stop("failed", `Final checks failed: ${gate.gate}\n${gate.summary}`);
  fs.mkdirSync(lib.taskVerifyDir(repoRoot, slug), { recursive: true });
  fs.rmSync(taskFile("code-audit.json"), { force: true });
  const audited = { base: status.startTree, tree: current, planHash: inputs["the plan"], configHash: inputs["verify.json"] };
  const previous = status.auditRound;
  const followUp = useCodex && previous?.base === audited.base && previous.planHash === audited.planHash
    && previous.configHash === audited.configHash && lib.treeExists(repoRoot, previous.tree);
  let reviewed = { verdict: "PASS", findings: [] };
  if (useCodex) {
    writeAuditDiff("task.diff", audited.base, current);
    const sinceFile = "code-audit-since.diff";
    let scope;
    if (followUp) {
      writeAuditDiff(sinceFile, previous.tree, current);
      scope = `This is a follow-up audit. Review only the earlier findings below and ${taskFileRel(sinceFile)}, the backend diff since the last conclusive audit. Report every earlier finding that is still open, with its severity, and new problems caused by the later changes. You may trace those changes through unchanged callers and contracts and cite those files.\nEarlier findings:\n${JSON.stringify(previous.findings, null, 2)}`;
    } else {
      fs.rmSync(taskFile(sinceFile), { force: true });
      scope = `Read ${taskFileRel("task.diff")} and relevant backend source files. The diff covers all backend phases, including committed work, and excludes pre-existing user changes.`;
    }
    setStatus({ auditAttempts: (status.auditAttempts || 0) + 1 });
    const gateNote = gate.manual ? manualTestNote : `Checks already ran. Baseline failures: ${gate.preexisting.join(", ") || "none"}.`;
    reviewed = await runCodeAudit(`Audit the backend implementation against ${planRel}. Read the plan. ${scope}\nFrontend work belongs to Claude and is out of scope. Do not edit files, commit or run commands that modify the project. Assign every finding to Codex and provide file:line evidence. Use severity must for a defect that realistic use or an attacker can trigger, such as a wrong result, lost or exposed data, a broken permission or a failed upgrade. Include the scenario that triggers it. Use severity should for other observations worth reporting, including a missing test with no known defect behind it. Return NEEDS REWORK only when there is a must finding. Otherwise return PASS. ${gateNote}`);
  }
  const unchanged = snapshot() === current && lib.gitOut(repoRoot, ["rev-parse", "--verify", "HEAD"]) === head && lib.gitOut(repoRoot, ["diff", "--cached", "--binary"]) === index
    && Object.entries(gateInputs()).every(([key, hash]) => inputs[key] === hash);
  const conclusive = unchanged && (reviewed.verdict === "PASS" || reviewed.findings.length > 0);
  const verdict = conclusive && !reviewed.findings.some((item) => item.severity === "must") ? "PASS" : "NEEDS REWORK";
  const report = { ...reviewed, auditor, verdict, ...audited, at: new Date().toISOString() };
  fs.writeFileSync(taskFile("code-audit.json"), JSON.stringify(report, null, 2) + "\n");
  const formatFindings = (items) => items.map((item) => `- ${item.severity.toUpperCase()} ${item.owner}: ${item.problem}\n  Evidence: ${item.evidence}\n  Fix: ${item.proposedFix}`).join("\n");
  const findings = useCodex ? formatFindings(reviewed.findings) : "Final QA: final-qa.md";
  const earlier = !conclusive && followUp && previous.findings.length
    ? `\n## Findings from the last conclusive round\n\n${formatFindings(previous.findings)}\n` : "";
  fs.writeFileSync(taskFile("code-audit.md"), `# ${auditor} code audit\n\n${findings}\n${earlier}${unchanged ? "" : "Working tree changed during audit; review again.\n"}\nCODE AUDIT: ${verdict}\n`);
  setStatus({ step: "audited", auditVerdict: verdict, ...(useCodex && conclusive ? { auditRound: { ...audited, findings: reviewed.findings } } : {}) });
  console.log(readFile(taskFile("code-audit.md")));
  return verdict === "PASS" ? 0 : exitCodes.rework;
}

// Codex builds the backend, functions and scraping (non-UI only). Claude builds the frontend after the run and audits it itself
// with Playwright (headless or headed, as the plan's `- Browser:` says), so close has no UI
// step: it only refreshes the graph.
async function close() {
  setStatus({ phase: "", step: "close" });
  const graph = await lib.runShellAsync(repoRoot, "graphify update .", { timeout: callTimeoutMs });
  log(graph.ok ? "graphify update . done" : `graphify update . failed; update the graph after fixing it: ${tail(graph.output, 1000)}`);
  return 0;
}

function printChecklist(plan) {
  const items = lib.planChecklist(repoRoot, slug, plan.text);
  console.log(`Plan: ${planRel} (risk: ${plan.meta.risk || "?"}, review: ${plan.meta.review || "none"}, ui: ${plan.meta.ui || "?"})\n`);
  for (const item of items) console.log(`  [${item.ok ? "x" : " "}] ${item.item}${item.ok || !item.detail ? "" : ` -- ${item.detail}`}`);
  for (const phase of plan.phases) {
    console.log(`\nPhase ${phase.id}: ${phase.title}\n  covers: ${(phase.covers || []).join(", ") || "(none)"}\n  gate: ${phase.gates.join(" && ") || "(none)"}`);
  }
  const failed = items.filter((item) => !item.ok);
  console.log(`\nPlan review: ${needsPlanReview(plan) ? "run autopilot.js review" : "no"}`);
  console.log(failed.length ? `\nNot runnable: ${failed.length} item(s) to fix.` : "\nRunnable.");
  return failed.length;
}

function usage() {
  console.error(`usage:
  node .codex/autopilot.js check|review|close|finish .codex/plans/<slug>.md
  node .codex/autopilot.js begin .codex/plans/<slug>.md [--stay] [--manual-tests]
  node .codex/autopilot.js attest .codex/plans/<slug>.md qa|ui
  node .codex/autopilot.js audit .codex/plans/<slug>.md [--retry]
  node .codex/autopilot.js handoff .codex/plans/<slug>.md [--phase N | --continue] [--thread <id>]
  node .codex/autopilot.js wait .codex/plans/<slug>.md [--since <iso>] [--timeout <seconds>]
  node .codex/autopilot.js phase|verify .codex/plans/<slug>.md <N>
  node .codex/autopilot.js stop .codex/plans/<slug>.md --reason "<why>"`);
  process.exit(exitCodes.failed);
}

function findPhase(id) {
  const phase = readPlan().phases.find((candidate) => candidate.id === id);
  if (!phase) throw new Usage(`${planRel} has no phase ${id}`);
  return phase;
}

// Codex-driven steps are separate processes that share .codex/autopilot/status.json.
function requireActive({ mark = true } = {}) {
  if (status.slug !== slug || !lib.runStates.includes(status.state)) {
    throw new Usage(`no active run for ${planRel}; run \`node .codex/autopilot.js begin ${planRel}\` first`);
  }
  const changed = Object.entries(gateInputs()).filter(([name, hash]) => status.inputs && status.inputs[name] !== hash).map(([name]) => name);
  if (changed.length) {
    throw new Stop("failed", `${changed.join(" and ")} changed after the run began. Gates and checks must not be loosened mid-run. If the change was deliberate, run \`node .codex/autopilot.js begin ${planRel}\` again to accept it; the task baseline is kept.`);
  }
  if (mark) setStatus({ state: "running", reason: "" });
}

// Hashes of what decides whether a gate passes: the plan and .codex/verify.json. They're
// recorded at `begin`, and a later change stops the run.
function gateInputs() {
  return lib.gateInputs(repoRoot, planRel);
}

// ---- handoff: execute the plan in headless Codex ----

// No quotes, semicolons or other shell metacharacters: the message goes through cmd.exe,
// Windows and POSIX shells unchanged.
function handoffMessage() {
  const phase = flagValue("--phase");
  if (flags.has("--continue")) {
    return `Continue ${planRel}: read .codex/autopilot/status.json and re-run the step that stopped, then carry on. Follow ${lib.codexRulesRel}, section ${phase ? "Single-phase handoff" : "Full plan execution"}.${phase ? ` Resume only phase ${phase} and stop after it passes so Claude can review it. If code-audit.md has MUST findings in scope, run phase ${phase} and verify again after the fixes. Preserve the original task baseline.` : ""} Fix the MUST findings in code-audit.md within phase scope and leave SHOULD findings alone.`;
  }
  return phase
    ? `Execute phase ${phase} of ${planRel}. Follow ${lib.codexRulesRel}, section Single-phase handoff. Use phase and verify on the full-execution protocol.`
    : `Execute ${planRel}. Follow ${lib.codexRulesRel}, section Full plan execution. The task baseline is already recorded; do not run begin again.`;
}

function recordHandoff(via, message, session = {}, at = new Date().toISOString(), lastMessageHash) {
  const record = { phase: flagValue("--phase"), slug, plan: planRel, via, thread: session.id || "", source: session.source || "", cwd: session.cwd || "", message, at, lastMessageHash };
  fs.writeFileSync(handoffPath, JSON.stringify(record, null, 2) + "\n");
}

function executionLock({ verifyClaim = false } = {}) {
  const lock = path.join(runDir, verifyClaim ? "verify-claim.lock" : "execution.lock");
  const busy = new Usage("A Codex dispatch or audit is already active. Wait for it; do not dispatch twice. If its process crashed, inspect execution.lock before removing it.");
  const pending = fs.mkdtempSync(path.join(runDir, "execution-owner-"));
  const ownerName = `${path.basename(pending)}.json`;
  const claim = () => {
    // Windows can replace a legacy lock file when renaming a directory.
    const existing = fs.lstatSync(lock, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) return false;
    try { fs.renameSync(pending, lock); return true; }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR", "EPERM"].includes(error.code)) throw error;
      return false;
    }
  };
  let claimed = false;
  try {
    // Publish complete owner metadata in one rename. Every owner has a distinct filename.
    fs.writeFileSync(path.join(pending, ownerName), JSON.stringify({ pid: process.pid, plan: planRel, command: verifyClaim ? "verify-claim" : command }));
    claimed = claim();
    if (!claimed) {
      try { recoverExecutionLock(lock, busy); }
      catch (error) {
        if (verifyClaim && error === busy) return null;
        throw error;
      }
      claimed = claim();
      if (!claimed) {
        if (verifyClaim) return null;
        throw busy;
      }
    }
  } finally {
    if (!claimed) releaseExecutionLock(pending, ownerName);
  }
  return () => releaseExecutionLock(lock, ownerName);
}

function releaseExecutionLock(lock, ownerName) {
  if (ownerName) fs.rmSync(path.join(lock, ownerName), { force: true });
  try { fs.rmdirSync(lock); }
  catch (error) {
    // A concurrent retry may have removed the empty directory and published its own owner.
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function recoverExecutionLock(lock, busy, expectedPid) {
  let owners;
  try { owners = fs.readdirSync(lock); }
  catch (error) {
    if (error.code === "ENOENT") return;
    if (error.code !== "ENOTDIR") throw error;
  }
  if (owners?.length === 0) return releaseExecutionLock(lock);
  const ownerName = owners?.[0];
  if (owners && (owners.length !== 1 || !/^execution-owner-[\w-]+\.json$/.test(ownerName))) throw busy;
  const owner = readJson(ownerName ? path.join(lock, ownerName) : lock);
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || (expectedPid && owner.pid !== expectedPid)) throw busy;
  try { process.kill(owner.pid, 0); }
  catch (error) {
    if (error.code !== "ESRCH") throw busy;
    if (ownerName) releaseExecutionLock(lock, ownerName);
    else {
      // Legacy locks were regular files. Unlink cannot remove a replacement lock directory.
      try { fs.unlinkSync(lock); }
      catch (error) { if (error.code !== "ENOENT") throw busy; }
    }
    log(`Recovered the execution lock (${path.basename(lock)}) left by process ${owner.pid}.`);
    return;
  }
  throw busy;
}

function describeSession(session) {
  const details = [session.source, session.status].filter(Boolean).join(", ");
  return `${session.id}${details ? ` (${details})` : ""}${session.cwd ? ` in ${session.cwd}` : ""}`;
}

function queueInto(session, message, at, lastMessageHash) {
  const thread = session.id;
  const result = runCodex(["queue", "--thread", thread, "--message", message, "--resume"], { timeout: 60 * 1000 });
  const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
  saveOutput("queue", result);
  if (!lib.queueFailed(result)) {
    recordHandoff("codex queue", message, session, at, lastMessageHash);
    console.log(`\nSent to Codex session ${describeSession(session)}:\n  ${message}`);
    if (output) console.log(output);
    return true;
  }
  console.log(`\ncodex queue to ${thread} failed${output ? `: ${tail(output, 500)}` : ""}.`);
  return false;
}

async function cmdHandoff() {
  const plan = readPlan();
  if (printChecklist(plan)) {
    console.log("\nNot handed off: fix the plan until `check` is clean.");
    return exitCodes.failed;
  }
  const message = handoffMessage();
  const config = lib.verifyConfig(repoRoot).handoff || {};
  const explicitThread = flagValue("--thread");
  if (!plan.phases.length) throw new Usage("Frontend-only plan: run begin, build the frontend, then audit; no backend handoff is needed.");
  if (flagValue("--phase")) findPhase(flagValue("--phase"));
  const unlock = executionLock();
  try {
    status = readJson(statusPath) || {};
    if (status.slug !== slug || !status.startTree) await cmdBegin();
    else {
      const previousState = status.state;
      if (["failed", "stuck"].includes(previousState) && !flags.has("--continue")) throw new Usage("Resume the stopped phase with --continue; do not reset its baseline.");
      requireActive({ mark: false });
    }
    const selected = flagValue("--phase");
    if (selected && status.phases?.[selected]?.verdict === "PASS" && !flags.has("--continue")) throw new Usage(`Phase ${selected} already passed; do not dispatch it again.`);
    const last = readJson(handoffPath);
    const previous = !explicitThread && last?.plan === planRel && last.thread ? await lib.codexThreadState(last.thread) : null;
    const sticky = ["idle", "active"].includes(previous?.status);
    const pinned = explicitThread || config.thread;
    const found = sticky ? { session: { id: last.thread, cwd: last.cwd, source: last.source, status: previous.status } }
      : pinned ? { session: { id: pinned } } : await lib.findCodexSession(repoRoot);
    // Discovery touches no thread, so any failure there is safe to replace with headless Codex.
    if (found.error) log(`Could not reach the open Codex terminal (${found.error}); running Codex headlessly instead.`);
    if (found.session) {
      const { id: thread } = found.session;
      if (last?.via === "codex queue" && last.plan === planRel && last.phase === selected && status.step === "dispatched") {
        if (last.thread === thread) {
          if (Date.now() - Date.parse(last.at) < waitTiming.startMs) throw new Usage("This phase is already queued in the open Codex session; run wait instead of dispatching twice.");
          log(`Re-queueing the handoff to Codex session ${thread} after the startup window elapsed.`);
        } else {
          log(`Handoff moved from Codex session ${last.thread} to ${thread}.`);
        }
      }
      const before = sticky ? previous : await lib.codexThreadState(thread);
      const lastMessageHash = before.error ? undefined : lib.textHash(before.lastMessage ?? "");
      setStatus({ state: "running", reason: "", step: "dispatched" });
      const at = status.updated;
      if (queueInto(found.session, message, at, lastMessageHash)) return 0;
      // A loaded session can still receive the message after queue reports a failure.
      const state = await lib.codexThreadState(thread);
      if (state.status === "active") {
        recordHandoff("codex queue", message, found.session, at, lastMessageHash);
        log(`codex queue reported a failure, but session ${thread} is working; treating the phase as dispatched. Run wait.`);
        return 0;
      }
      if (state.status === "idle") {
        recordHandoff("codex queue", message, found.session, at, lastMessageHash);
        setStatus({ step: "queue-failed" });
        throw new Stop("failed", `Codex queue failed while session ${thread} is still loaded and idle. Run wait to check the handoff or retry handoff with --continue.`);
      }
      if (state.error) throw new Stop("failed", `Codex queue failed and the session state is unknown (${state.error}); not starting a second execution. Inspect the queue log, then retry.`);
      if (!["notLoaded", "missing"].includes(state.status)) throw new Stop("failed", `Codex queue failed and session ${thread} reported ${state.status}. Inspect the queue log, then retry handoff with --continue.`);
      log(`Codex session ${thread} is ${state.status} after a failed queue; running Codex headlessly instead.`);
    }
    recordHandoff("codex exec", message);
    console.log(`Running Codex headlessly for ${planRel}${selected ? ` phase ${selected}` : ""}. No open panel is required.`);
    // The host owns coordination: .codex and .git are protected in Codex's workspace sandbox.
    for (const phase of plan.phases.filter((item) => !selected || item.id === selected)) {
      if (!flags.has("--continue") || status.phase !== phase.id || !status.phaseBase || status.phases?.[phase.id]?.verdict === "PASS") await cmdPhase(phase.id);
      let attempt = 0;
      for (;;) {
        const result = runCodex(["exec", "--sandbox", "workspace-write", "--json", "-"], {
          input: `Implement only phase ${phase.id} of ${planRel}. Read the plan and ${lib.codexRulesRel}. HEADLESS IMPLEMENTATION: the host runner owns phase, verify, stop, close and all .codex/.git state. Do not run those coordination commands or write workflow files. Edit only the backend scope for this phase; never edit frontend. Do not commit, stage, stash or push. Do not ask for handoff. On rework read .codex/verify/${slug}/alignment.md, phase-${phase.id}.checks.log and code-audit.md if present. Fix in-scope defects from alignment and checks and the MUST findings from code-audit.md. Leave SHOULD findings alone. Return what changed and any blocker.`,
        });
        const output = saveOutput(`execution-${phase.id}-${++attempt}`, result);
        if (result.error || result.status !== 0) throw new Stop("failed", `Headless Codex failed: ${result.error?.message || `exit ${result.status}`}; see ${output}. Check CLI authentication, permissions and logs.`);
        const verdict = await cmdVerify(phase.id);
        if (!verdict) break;
        if (![exitCodes.gate, exitCodes.rework].includes(verdict)) return verdict;
      }
    }
    if (status.state !== "paused") await cmdClose();
    console.log(waitSummary(status));
    return 0;
  } finally {
    unlock();
  }
}

// ---- wait: block until the run ends, then print what Claude needs to review ----

function waitSummary(current, codexMessage = "") {
  const lines = [`\nRun ${slug}: ${current.state.toUpperCase()}${current.reason ? ` -- ${current.reason}` : ""}`];
  const phases = current.phases || {};
  for (const phase of readPlan().phases) {
    const result = phases[phase.id];
    const carried = result && result.preexisting && result.preexisting.length ? `; pre-existing failures carried over: ${result.preexisting.join(", ")}` : "";
    lines.push(`  Phase ${phase.id} (${phase.title}): ${result ? `${result.verdict} (alignment ${result.alignment || "?"}, checks ${result.checks || "?"}${carried})` : "not verified"}`);
  }
  const baseline = lib.readBaseline(repoRoot, slug);
  const failingBefore = baseline ? Object.entries(baseline.commands || {}).filter(([, result]) => !result.ok).map(([cmd]) => cmd) : [];
  if (failingBefore.length) lines.push(`Already failing before the task (baseline, not caused by it): ${failingBefore.join(", ")}`);
  lines.push(`Reports: .codex/verify/${slug}/  (alignment.md and last.log hold the latest verify)`);
  lines.push(`Log: .codex/autopilot/${slug}.log`);
  if (current.startTree && lib.treeExists(repoRoot, current.startTree)) {
    const files = lib.changedFiles(repoRoot, current.startTree, snapshot(), lib.workflowPaths);
    lines.push(`Changed files (${files.length}):${files.length ? `\n  ${files.join("\n  ")}` : " none"}`);
  }
  if (codexMessage) lines.push(`\nCodex's last message:\n${tail(codexMessage.trim(), 1500).replace(/^/gm, "  ")}`);
  const plan = readPlan();
  if (current.state === "paused") {
    lines.push(`\nClaude: review the passing phase and leave changes in the working tree. Run this without asking, then start wait again:\nNext phase: node .codex/autopilot.js handoff ${planRel} --phase ${current.nextPhase}`);
  } else if (current.state === "done") {
    lines.push(`\nNext (Claude): read the last phase's alignment report and spot-check the diff${plan.meta.ui === "yes" ? ", then build the frontend (## Frontend (Claude)) and audit it with Playwright" : ""}. Write final-qa.md after the full QA pass, run autopilot.js audit${plan.phases.length && needsPlanReview(plan) ? " for Codex backend review" : " to record Claude's QA"} and write the task summary.`);
  } else {
    lines.push(`\nNext (Claude): explain why it stopped. After a fix, send it back with: node .codex/autopilot.js handoff ${planRel} --phase ${current.phase || plan.phases[0].id} --continue`);
  }
  return lines.join("\n");
}

// How long Codex may sit idle (or be gone) before `wait` treats the run as stopped.
// Environment overrides exist for tests.
const waitTiming = {
  pollMs: Number(process.env.CCW_WAIT_POLL_MS) || 5000,
  checkMs: Number(process.env.CCW_WAIT_CHECK_MS) || 30 * 1000,
  quietMs: Number(process.env.CCW_WAIT_QUIET_MS) || 60 * 1000,
  graceMs: Number(process.env.CCW_WAIT_GRACE_MS) || 2 * 60 * 1000,
  startMs: Number(process.env.CCW_WAIT_START_MS) || 10 * 60 * 1000,
};

const stopReasons = {
  idle: "Codex stopped without finishing the run",
  notLoaded: "the Codex session was closed before the run finished",
  missing: "the Codex session was closed before the run finished",
  systemError: "Codex reported a system error",
};
const interruptibleSteps = new Set(["implement", "verify", "gate-failed", "rework", "dispatched"]);

async function cmdWait() {
  const handoff = readJson(handoffPath) || {};
  const sinceText = flagValue("--since") || (handoff.slug === slug ? handoff.at : "") || new Date().toISOString();
  const since = Date.parse(sinceText);
  const timeoutMs = Number(flagValue("--timeout") || 6 * 60 * 60) * 1000;
  // Watch the Codex session the plan went to, when the handoff knows it.
  const thread = handoff.slug === slug && handoff.via === "codex queue" ? handoff.thread : "";
  const dispatchedAt = Date.parse(handoff.at) || since;
  const waitingSince = Date.now();
  let started = false;
  let last = "";
  let lastStrikeCheck = 0;
  let strikes = 0;
  let notice = "";
  console.log(`Waiting for ${planRel} (since ${sinceText})${thread ? `, watching Codex session ${thread}` : ""}...`);
  for (; ;) {
    const current = readJson(statusPath) || {};
    const mine = current.slug === slug && Date.parse(current.updated || 0) >= since;
    if (thread && current.slug === slug && Date.parse(current.updated) > dispatchedAt) started = true;
    if (mine) {
      const line = `${current.state} | phase ${current.phase || "-"} | ${current.step || "-"}`;
      if (line !== last) console.log(`[${new Date().toISOString()}] ${line}`);
      last = line;
      if (current.state !== "running" && lib.runStates.includes(current.state)) {
        const message = current.state === "done" || !thread ? "" : ((await lib.codexThreadState(thread)).lastMessage || "");
        console.log(waitSummary(current, message));
        return { done: 0, paused: 0, stuck: exitCodes.stuck, failed: exitCodes.failed }[current.state];
      }
    }

    if (thread) {
      const state = await lib.codexThreadState(thread);
      const latest = readJson(statusPath);
      const observed = latest?.slug === slug ? latest : null;
      if (observed && observed.updated !== current.updated && observed.state !== "running") continue;
      if (!state.error) {
        if (state.status === "systemError") return codexStopped(state, observed);
        if (Date.parse(observed?.updated) > dispatchedAt || state.status === "active") started = true;
        if (handoff.lastMessageHash && !["notLoaded", "missing"].includes(state.status)
            && typeof state.lastMessage === "string" && lib.textHash(state.lastMessage) !== handoff.lastMessageHash) started = true;
        const ended = state.lastTurnCompletedAt;
        if (started && observed?.state === "running" && interruptibleSteps.has(observed.step)
            && state.lastTurnStatus === "interrupted" && (ended == null || ended >= Math.floor(dispatchedAt / 1000))) {
          return codexStopped(state, observed, "interrupted in Codex");
        }
        const quietSince = observed ? Date.parse(observed.updated) : since;
        const quiet = Date.now() - quietSince >= waitTiming.quietMs;
        if (state.status === "active") {
          strikes = 0;
          const waiting = state.flags.includes("waitingOnApproval") ? "approval" : state.flags.includes("waitingOnUserInput") ? "input" : "";
          const text = waiting ? `Codex is waiting for your ${waiting} in its panel (session ${thread}).` : "";
          if (text && text !== notice) console.log(`[${new Date().toISOString()}] ${text}`);
          notice = text;
        } else if (!started || !stopReasons[state.status] || !quiet || Date.now() - dispatchedAt < waitTiming.graceMs) {
          strikes = 0;
        } else if (Date.now() - lastStrikeCheck >= waitTiming.checkMs) {
          lastStrikeCheck = Date.now();
          strikes += 1;
        }
        if (strikes >= 2) {
          return codexStopped(state, observed);
        }
      }
    }

    if (thread && !started && Date.now() - dispatchedAt >= waitTiming.startMs) {
      console.log(`\nRun ${slug}: NOT STARTED -- Codex showed no progress after the handoff.`);
      return exitCodes.stuck;
    }
    if (Date.now() - waitingSince > timeoutMs) {
      console.log(`\nStopped waiting after ${Math.round(timeoutMs / 60000)} min. ${mine ? `Last state: ${last}` : "Codex hasn't started the run yet (no `begin`)."}`);
      return exitCodes.timeout;
    }
    await new Promise((resolve) => setTimeout(resolve, waitTiming.pollMs));
  }
}

// Codex's turn ended (or its session went away) while the run was still going. Mark the run
// stuck so a `handoff --continue` can resume it, and give Claude Codex's last words.
function codexStopped(state, current, reason = stopReasons[state.status] || `Codex session is ${state.status}`) {
  if (!current) {
    console.log(`\nRun ${slug}: NOT STARTED -- ${reason}, and it never ran \`begin\`.`);
    if (state.lastMessage) console.log(`\nCodex's last message:\n${tail(state.lastMessage.trim(), 1500).replace(/^/gm, "  ")}`);
    console.log(`\nNext (Claude): tell the user what Codex said, then hand the plan off again: node .codex/autopilot.js handoff ${planRel}`);
    return exitCodes.stuck;
  }
  status = current;
  logPath = path.join(runDir, `${slug}.log`);
  stopRun(`${reason} (last step: ${current.step || "-"}, phase ${current.phase || "-"})`);
  log(`=== stuck: ${status.reason}`);
  console.log(waitSummary(status, state.lastMessage));
  return exitCodes.stuck;
}

function stopRun(reason) {
  const pid = status.verifyPid;
  if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
    try {
      process.kill(pid, 0);
      if (process.platform === "win32") lib.killTree(pid);
      else process.kill(pid, "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") log(`Could not stop verifier ${pid}: ${error.message}`);
    }
    const busy = new Usage("Lock owner is still active");
    for (const file of ["execution.lock", "verify-claim.lock"]) {
      try { recoverExecutionLock(path.join(runDir, file), busy, pid); }
      catch (error) { if (error !== busy) throw error; }
    }
  }
  setStatus({ state: "stuck", reason, verifyPid: undefined, heartbeat: undefined });
}

// ---- Codex-driven steps ----

// Runs every gate and check once on the untouched starting tree, so later failures that
// were already there don't block the run. "baseline": false in .codex/verify.json skips it.
async function recordBaseline(plan, tree) {
  if (status.manualTests || lib.verifyConfig(repoRoot).baseline === false) {
    fs.rmSync(lib.baselinePath(repoRoot, slug), { force: true });
    log(`baseline: off (${status.manualTests ? "manual tests" : "verify.json"})`);
    return;
  }
  const aliases = new Map();
  const commands = lib.checkCommands(repoRoot, plan.phases.flatMap((phase) => phase.gates), aliases);
  if (!commands.length) return;
  log(`baseline: running ${commands.length} gate/check command(s) on the starting tree`);
  const baseline = await lib.recordBaseline(repoRoot, slug, commands, { tree, timeout: callTimeoutMs, aliases });
  const failing = commands.filter((cmd) => !baseline.commands[cmd].ok);
  if (!failing.length) {
    log("baseline: every gate and check passes on the starting tree");
    return;
  }
  for (const cmd of failing) {
    const result = baseline.commands[cmd];
    log(`baseline: "${cmd}" already fails before the task (${result.status}, ${result.lines.length} line(s)); those errors won't block the run`);
  }
}

// A run whose changes are all committed, with no dispatch or audit in flight and no status
// update in the last 2 minutes, has nothing left to lose; begin may take over from it.
function leftBehind() {
  if (fs.existsSync(path.join(runDir, "execution.lock"))) return false;
  if (Date.now() - Date.parse(status.updated || 0) < 2 * 60 * 1000) return false;
  const head = lib.gitOut(repoRoot, ["rev-parse", "--verify", "HEAD^{tree}"]);
  return Boolean(head) && lib.changedFiles(repoRoot, head, snapshot(), lib.workflowPaths).length === 0;
}

async function cmdBegin() {
  // The same task keeps its original baseline, so edits made since the first begin stay in
  // the reviewed diff. Only the recorded plan and verify.json hashes move to the new versions.
  if (status.slug === slug && lib.runStates.includes(status.state) && lib.treeExists(repoRoot, status.startTree)) {
    assertPlanValid(readPlan());
    setStatus({ inputs: gateInputs() });
    log(`begin: ${planRel} kept its starting snapshot (${status.startTree.slice(0, 7)}) and original options (stay: ${Boolean(status.stay)}, manualTests: ${Boolean(status.manualTests)}); accepted the current plan and verify.json. New gates or checks get no baseline credit.`);
    console.log(`Baseline kept. Continue with: node .codex/autopilot.js ${status.phase ? `verify ${planRel} ${status.phase}` : `handoff ${planRel}`}`);
    return;
  }
  const fresh = ["running", "paused"].includes(status.state) && Date.now() - Date.parse(status.updated || 0) < activeTimeoutMs;
  if (fresh && status.slug !== slug && leftBehind()) {
    log(`begin: previous run ${status.plan} left no uncommitted work and nothing is running; closing it`);
    setStatus({ state: "done", step: "done", phase: "", reason: `closed by begin ${planRel}: its work was already committed` });
  } else if (fresh && status.slug !== slug) {
    throw new Usage(`another run (${status.plan}, started by ${status.owner || "unknown"}) is still active in ${path.relative(repoRoot, statusPath)}; finish or stop it first. To work on two tasks at once, use a separate git worktree for each (git worktree add ../<name>).`);
  }
  const plan = readPlan();
  assertPlanValid(plan);
  const stay = flags.has("--stay");
  const manualTests = flags.has("--manual-tests");
  let branch = lib.currentBranch(repoRoot);
  if (!stay && lib.isDefaultBranch(repoRoot, branch)) {
    const taskBranch = `task/${slug}`;
    const exists = lib.gitOut(repoRoot, ["show-ref", "--verify", `refs/heads/${taskBranch}`]);
    const switched = run("git", ["switch", ...(exists ? [taskBranch] : ["-c", taskBranch])]);
    if (switched.status !== 0) throw new Usage(`Could not switch to ${taskBranch}: ${switched.error?.message || switched.stderr.trim()}`);
    branch = taskBranch;
  }
  const start = snapshot();
  status = {};
  setStatus({ slug, plan: planRel, branch, stay, manualTests, owner: currentOwner(), state: "running", reason: "", phase: "", step: "begin", attempt: 0, startTree: start, phases: {}, inputs: gateInputs(), startedAt: new Date().toISOString() });
  log(`=== autopilot start (Codex-driven): ${planRel}`);
  if (lib.changedFiles(repoRoot, lib.headTree(repoRoot) || start, start).length) {
    log("note: the working tree already had uncommitted changes; they're part of the starting snapshot and won't be reviewed");
  }
  await recordBaseline(plan, start);
  setStatus({ step: "begun" });
  console.log(`\nPhases, in order: ${plan.phases.map((phase) => phase.id).join(", ")}`);
  console.log(plan.phases.length ? `Next: node .codex/autopilot.js phase ${planRel} ${plan.phases[0].id}` : `Next: Claude builds the frontend, runs Playwright, then node .codex/autopilot.js audit ${planRel}`);
}


async function cmdPhase(id = phaseArg) {
  if (status.slug !== slug || !lib.runStates.includes(status.state)) await cmdBegin();
  requireActive();
  const phase = findPhase(id);
  const phaseBase = snapshot();
  const phases = { ...status.phases };
  // Reworking a passed phase voids the audit and Claude's attested QA and UI evidence.
  const rework = Boolean(phases[phase.id]);
  if (rework) {
    fs.rmSync(taskFile("code-audit.json"), { force: true });
    delete phases[phase.id];
  }
  setStatus({ phase: phase.id, phases, step: "implement", attempt: 0, gateFailures: 0, phaseBase, verifyPid: undefined, heartbeat: undefined, auditVerdict: null, ...(rework ? { attest: {} } : {}) });
  log(`--- phase ${phase.id}: ${phase.title} (starting snapshot ${phaseBase.slice(0, 7)})`);
  console.log(`Implement phase ${phase.id}, then run: node .codex/autopilot.js verify ${planRel} ${phase.id}`);
  console.log(`If you can't finish it within its scope, run: node .codex/autopilot.js stop ${planRel} --reason "<what blocks it>"`);
}

function verifyInProgress() {
  const { verifyPid, heartbeat } = status;
  if (!Number.isSafeInteger(verifyPid) || verifyPid <= 0 || verifyPid === process.pid
      || !(Date.now() - Date.parse(heartbeat) < 2 * waitTiming.checkMs)) return false;
  try { process.kill(verifyPid, 0); }
  catch (error) { return error.code !== "ESRCH"; }
  return true;
}

function refreshVerifyOwner() {
  const current = readJson(statusPath);
  if (current?.slug !== slug || current.verifyPid !== process.pid || current.phaseBase !== status.phaseBase) return false;
  status = current;
  return true;
}

async function cmdVerify(id = phaseArg) {
  const phase = findPhase(id);
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  let waitedFor;
  for (;;) {
    // Serialize the read and publication of verifyPid, including simultaneous starts.
    const unlock = executionLock({ verifyClaim: true });
    if (unlock) {
      try {
        status = readJson(statusPath) || {};
        requireActive({ mark: false });
        if (status.phase !== phase.id || !lib.treeExists(repoRoot, status.phaseBase)) {
          throw new Usage(`phase ${phase.id} wasn't started; run \`node .codex/autopilot.js phase ${planRel} ${phase.id}\` first`);
        }
        if (!verifyInProgress()) {
          // The previous verifier may have published its verdict and exited during the PID check.
          const latest = readJson(statusPath);
          if (!latest || latest.updated !== status.updated || latest.verifyPid !== status.verifyPid) continue;
          setStatus({ state: "running", reason: "", verifyPid: process.pid, heartbeat: new Date().toISOString() });
          break;
        }
        if (waitedFor !== status.verifyPid) {
          waitedFor = status.verifyPid;
          log(`verify: waiting for process ${waitedFor}`);
        }
      } finally {
        unlock();
      }
    }
    await new Promise((resolve) => setTimeout(resolve, waitTiming.pollMs));
  }
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const heartbeat = setInterval(() => {
    if (refreshVerifyOwner() && status.state === "running") setStatus({ heartbeat: new Date().toISOString() });
  }, waitTiming.checkMs);
  try {
    return await verifyPhase(phase, Boolean(waitedFor), controller.signal);
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    clearInterval(heartbeat);
    if (refreshVerifyOwner()) setStatus({ verifyPid: undefined, heartbeat: undefined });
  }
}

async function verifyPhase(phase, waited, signal) {
  const previous = waited && status.step === "verified" && status.phases?.[phase.id]?.verdict === "PASS" ? status.checked : null;
  const gate = frontendOwnership(phase) || await runGates(phase, { full: false, signal });
  if (!gate.ok) {
    const failures = (status.gateFailures || 0) + 1;
    if (failures >= maxGateFailures) {
      throw new Stop("stuck", `phase ${phase.id}: gate "${gate.gate}" still fails after ${failures} tries:\n${tail(gate.summary, 2000)}`);
    }
    setStatus({ step: "gate-failed", gateFailures: failures });
    console.log(`\nGATE FAILED (try ${failures} of ${maxGateFailures}): ${gate.gate}\n${gate.summary}`);
    console.log(`\nFix the new failures within the phase's scope, then run verify again.`);
    console.log(`If that needs files outside the phase, a dependency install or anything else you can't do here, don't end your turn without saying so. Run:\n  node .codex/autopilot.js stop ${planRel} --reason "<what blocks it>"`);
    return exitCodes.gate;
  }
  setStatus({ step: "verify", gateFailures: 0 });
  if (gate === previous || await verify(phase, status.phaseBase, gate.preexisting, signal)) {
    setStatus({ step: "verified" });
    const phases = readPlan().phases;
    const next = phases[phases.findIndex((candidate) => candidate.id === phase.id) + 1];
    const handoff = readJson(handoffPath) || {};
    if (next && handoff.plan === planRel && handoff.phase === phase.id) {
      setStatus({ state: "paused", nextPhase: next.id });
      console.log(`\nVERDICT: PASS\nPAUSED\nNext: node .codex/autopilot.js handoff ${planRel} --phase ${next.id}`);
      return 0;
    }
    console.log(`\nVERDICT: PASS\nNext: node .codex/autopilot.js ${next ? `phase ${planRel} ${next.id}` : `close ${planRel}`}`);
    return 0;
  }
  const attempt = (status.attempt || 0) + 1;
  if (attempt > maxReworks) {
    throw new Stop("stuck", `phase ${phase.id} still needs rework after ${maxReworks} attempts; see ${taskFileRel("alignment.md")}`);
  }
  setStatus({ step: "rework", attempt });
  console.log(`\nVERDICT: NEEDS REWORK (rework attempt ${attempt} of ${maxReworks})\n`);
  console.log(readFile(taskFile("alignment.md")));
  console.log("\nFix every MISSING, PARTIAL and MUST FIX item and every failing check, and undo every OUT OF SCOPE change, within the phase's scope. Then run verify again.");
  return exitCodes.rework;
}

// With Claude in the project, a Codex phase may change frontend files only for type-only fixes
// the phase lists under **Contract:**. Returns a failed gate, or null when the phase is clean.
function frontendOwnership(phase) {
  if (lib.workflowMode(repoRoot) !== "dual") return null;
  const allowed = new Set(phase.contract);
  const files = lib.changedFiles(repoRoot, status.phaseBase, snapshot(), lib.workflowPaths).filter((file) => lib.frontendPattern.test(file) && !allowed.has(file));
  if (!files.length) return null;
  const summary = `Frontend files changed outside the phase's **Contract:** list: ${files.join(", ")}. Claude builds the frontend; revert these edits.`;
  return { ok: false, gate: "frontend ownership", output: summary, newLines: files, summary };
}

// Codex runs this whenever it has to stop before `close`, so Claude's `wait` hears about it.
function cmdStop() {
  if (status.slug !== slug || !lib.runStates.includes(status.state) || status.state === "done") {
    throw new Usage(`no active run for ${planRel}`);
  }
  const reason = flagValue("--reason") || "Codex stopped (no reason given)";
  stopRun(`${reason} (at phase ${status.phase || "-"}, step ${status.step || "-"})`);
  log(`=== stuck: ${status.reason}`);
  console.error(`\nSTUCK: ${status.reason}`);
  return exitCodes.stuck;
}

async function cmdClose() {
  // Check before marking the run active: a refused close must not leave it "running" and block begin.
  requireActive({ mark: false });
  if (readPlan().phases.some((phase) => status.phases?.[phase.id]?.verdict !== "PASS")) throw new Usage("Cannot close: every phase must pass verification first.");
  setStatus({ state: "running", reason: "" });
  const result = await close();
  if (result) return result;
  setStatus({ state: "done", step: "done", phase: "" });
  const next = lib.workflowMode(repoRoot) === "codex"
    ? "Commit the last phase after approval, run the UI audit when ui: yes, then write the task summary."
    : "Claude reviews the backend phases, handles frontend and final QA, and requests commit approval after the final audit passes.";
  log(`=== done: ${planRel}. ${next}`);
  console.log(`\nTask ${slug} done. ${next}`);
}

// After the approved commits: archive status.json so the commit and completion gates stop
// applying and ad-hoc work needs no plan. The archive stays beside it for reference.
function cmdFinish() {
  if (status.slug !== slug) throw new Usage(`no run for ${planRel} to finish`);
  if (status.state === "running" || fs.existsSync(path.join(runDir, "execution.lock"))) throw new Usage("The run is still executing; wait for it or stop it before finishing.");
  const archive = path.join(runDir, `${slug}.status.json`);
  fs.renameSync(statusPath, archive);
  log(`=== finished: ${planRel} (state ${status.state}); status archived to ${path.relative(repoRoot, archive)}`);
  console.log(`Task ${slug} finished. The workflow gates are off until the next begin.`);
}

async function main() {
  if (!command) usage();
  if (!planArg || (["phase", "verify", "attest"].includes(command) && !phaseArg)) usage();
  const planPath = path.resolve(planArg);
  planRel = path.relative(repoRoot, planPath).split(path.sep).join("/");
  if (!lib.planPattern.test(planRel) || !fs.existsSync(planPath)) {
    console.error(`not a plan file under ${lib.plansRel}/: ${planArg}`);
    process.exit(exitCodes.failed);
  }
  slug = path.basename(planRel, ".md");

  if (command === "check") {
    process.exit(printChecklist(readPlan()) ? exitCodes.failed : 0);
  }

  fs.mkdirSync(runDir, { recursive: true });
  if (command === "wait") {
    process.exitCode = await cmdWait();
    return;
  }

  logPath = path.join(runDir, `${slug}.log`);
  status = readJson(statusPath) || {};
  const steps = { begin: cmdBegin, review: cmdReview, attest: cmdAttest, audit: async () => {
    const unlock = executionLock();
    try { return await cmdAudit(); } finally { unlock(); }
  }, handoff: cmdHandoff, phase: cmdPhase, verify: cmdVerify, stop: cmdStop, close: cmdClose, finish: cmdFinish };
  try {
    process.exitCode = (await steps[command]()) || 0;
  } catch (error) {
    if (error instanceof Usage) {
      console.error(error.message);
      process.exitCode = exitCodes.failed;
      return;
    }
    const stop = error instanceof Stop ? error : new Stop("failed", error.stack || String(error));
    setStatus({ state: stop.state, reason: stop.message });
    log(`=== ${stop.state}: ${stop.message}`);
    console.error(`\n${stop.state.toUpperCase()}: ${stop.message}`);
    process.exitCode = exitCodes[stop.state] || exitCodes.failed;
  }
}

main();
