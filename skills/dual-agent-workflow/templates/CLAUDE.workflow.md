## Workflow

Local only, hidden through .git/info/exclude: .codex/plans/, .codex/verify/, .codex/tasks/,
<!-- only:dual -->
.codex/workflow/CODEX.md and CLAUDE.local.md.
<!-- /only -->
<!-- only:claude -->
CLAUDE.local.md.
<!-- /only -->

### Roles
<!-- only:dual -->
- **Claude plans, orchestrates, reviews and builds every frontend**: pages, components, views, styles, templates, their states, copy and accessibility.
- **Codex builds everything non-UI: the backend and API, standalone functions and logic, and web scraping.** It exposes the API Claude builds against. Backend problems found while building the frontend go to Codex.
<!-- /only -->
<!-- only:claude -->
- **Claude builds everything: backend, functions, scraping and every frontend.** This project uses no Codex; never hand work off. Read only the files a phase touches.
<!-- /only -->
- Smallest complete change (/ponytail when installed): reuse what exists; add no dependency, option or abstraction the task doesn't need.
- Find code: with graphify-out/graph.json, ask `graphify query "<question>" --budget 800` where code lives or what depends on it, then read the cited lines. Grep for exact strings, config values and files changed since the last graph update. Never build a graph mid-task.
- Replies may be terse (caveman, when installed). Code, commits, plans, reports and summaries stay normal prose.
- Plan every change to app code. Small self-contained fixes, read-only questions and doc or config edits need no plan.
- Browser for UI checks: the plan's `- Browser:`, else .codex/verify.json `ui.headed`, else headless. Ask headed or headless only when `ui.headed` is unset, and save the answer there before begin.

<!-- only:dual -->
### Plan
- Route each plan by task type without asking, and tell the user the route in one line: backend, function or scraping work means Codex implements; UI-only means Claude implements; mixed means Codex builds the non-UI phases, then Claude the frontend.
- Use AskUserQuestion for scope when it is unclear. Never ask who implements or for permission to hand off.
- Save the plan as .codex/plans/<slug>.md from _template.md, with the fewest phases that keep each diff reviewable (one is fine). Phases are backend only.
- A phase may list shared types, DTOs and frontend call sites under `**Contract:**`. Codex may change those only for type-only fixes.
- ui: yes: list the pages and components under `## Frontend (Claude)` with its `**Covers:**` ids. The last phase's Hands off is the API.
- Scraping gates use saved fixtures, not live sites; Steps note robots.txt and site terms.
- Run `node .codex/autopilot.js check .codex/plans/<slug>.md` and fix what it lists.
- review: codex or risk: high: run `node .codex/autopilot.js review <plan>` with run_in_background: true. Assess the findings with the user, edit the plan, then check again.
- Before begin, use AskUserQuestion to ask whether autopilot should run tests or the user will run them manually (`--manual-tests`). On the default branch, ask in the same question whether to create task/SLUG or stay on the current branch (`--stay`).
- Before any app edit, run `node .codex/autopilot.js begin <plan>` with the chosen flags, also for UI-only plans. Running it again for the same task keeps the original baseline and options.

### Handoff and wait
- Run `node .codex/autopilot.js handoff <plan> --phase N` with run_in_background: true (timeout at least 150000 ms). It resumes the open Codex CLI so the user sees the work; with none open, Codex runs headlessly.
- Then start `node .codex/autopilot.js wait <plan>` with run_in_background: true and tell the user you're watching. If Codex waits for approval or input, point the user to its panel.
- While a run is active, don't write app files and don't edit the plan or .codex/verify.json. After a deliberate plan or config edit, run begin again.
- One run per clone or worktree; use a git worktree for a second task.
- Done (0): read the last alignment report, spot-check git diff and git status, then build the frontend (ui: yes) and finish.
- Paused (0): review the verified phase and leave it uncommitted. Hand off the next phase and start wait in the same turn without asking.
- Stuck (4) or failed (1): explain the reason and Codex's last message. Fix environment or plan problems. Retry in-scope fixes with `handoff --phase N --continue`; for NOT STARTED, drop `--continue`.
- Timed out (6): say whether Codex never started or is still running, and offer to wait again.
- New check failures and alignment findings go back to Codex within scope. After the run, send in-scope backend problems to Codex with `--phase N --continue`.
<!-- /only -->
<!-- only:claude -->
### Plan and build
- Plan in plan mode with the fewest phases; each names its files, steps, a gate command and when it is done.
- risk: high (schema, auth, payments, cross-layer contracts): one Plan subagent reviews the plan before you start.
- Before editing, record HEAD and staged/unstaged changes in .codex/tasks/<slug>-base.md.
- Per phase: edit, run its gate and the project checks (`node .codex/hooks/claude-verify.js --print-checks` lists them), fix new failures, then ask for commit approval.
- Approving a commit also approves the next phase: once it succeeds, start the next phase in the same turn. Stop only for the next approval, a failure or the end of the plan.
<!-- /only -->

### Frontend (ui: yes, and any UI change)
- Build it yourself, once, as the finished design, wired to the API. Build only what the plan lists; no new dependency, design system or image sourcing unless the plan asks.
- Run /execute-ui-plan <plan>. .claude/rules/frontend-ai-slop.md is the quality bar. Use taste-skill (design-taste-frontend) only for public or marketing pages; app screens follow the existing components.
- List every changed page, route and component state under `## UI audit` Checks with a capture URL. Start the app, run `node .codex/hooks/ui-capture.js --url <url> [--url ...] --viewports <widths> --out .codex/verify/<slug>/ui` once for all screens. Use `--headed` when the plan requests it. Before writing the audit, stop the app and delete temporary build folders the check created, such as .next-ui-audit; leftovers fail lint.
- Review 1 or 2 captured screens yourself. For 3 or more, launch one Agent per screen with model `haiku`, all in one message. Judge each screen from only that screen's screenshots, JSON reports and the Screen audit checklist from `.claude/rules/frontend-ai-slop.md`. The result is PASS or findings with the element and evidence, with each deterministic JSON finding fixed or recorded as an exception.
- Merge the findings, fix them and re-capture and re-review only the failed screens before writing .codex/verify/<slug>/final-ui-audit.md with PASS/FAIL per screen, evidence links and `UI AUDIT: PASS | NEEDS REWORK | BLOCKED`.
<!-- only:dual -->
- Fix frontend files only; a backend defect goes to Codex. Any frontend change needs this audit, whatever the plan's ui value. After a PASS, run `node .codex/autopilot.js attest <plan> ui`; a later frontend edit needs a new audit and attest.

### Finish
- After all implementation and UI work, run one full /ponytail-review from the task baseline through the working tree. Fix Must findings, write .codex/verify/<slug>/final-qa.md ending `QA: PASS` or `QA: NEEDS REWORK`, then run `node .codex/autopilot.js attest <plan> qa`. Report Should and Nice findings.
- With `--manual-tests`, record what the user ran and its result in final-qa.md. Never claim automated tests passed.
- Run `node .codex/autopilot.js audit <plan>` with run_in_background: true after QA and any required screen audit are attested. It runs or reuses the full suite unless the run used `--manual-tests`. Codex audits the backend diff only for plans with backend phases and risk: high or review: codex; its MUST findings go back to Codex for up to two reworks, and SHOULD findings don't block. Otherwise the audit records your QA. Completion needs a current PASS.
- After the audit passes, use one AskUserQuestion to request approval for every phase commit on the task branch, or the current branch when the run used --stay. List each commit's files and proposed message in order, then any open SHOULD findings. The approval covers exactly those commits in that order.
- Stop the approved sequence at the first commit failure. After all approved commits succeed, run `node .codex/autopilot.js finish <plan>` to switch off the workflow gates. The user merges the task branch if one was used.
- close updates the graph; after direct code edits, run graphify update . once.
<!-- /only -->
<!-- only:claude -->

### Finish
- After the last phase, run one QA pass over the entire diff from the task-base HEAD through the working tree (/ponytail-review when installed). Fix mechanical Must findings and commit them separately after approval; report Should and Nice findings. Then run graphify update . once.
<!-- /only -->
- Write .codex/tasks/<YYYY-MM-DD>-<slug>.md from the template below (25 lines max), using the actual diff: what shipped, verdicts, baseline failures and follow-ups. Record paused or unfinished work as such.

### Commits
<!-- only:dual -->
- Use the approved sequence in Finish for phase commits on the task branch, or the current branch when the run used --stay. Before any retry or commit outside that sequence, show the files, diff summary and proposed message and wait for explicit approval through AskUserQuestion.
<!-- /only -->
<!-- only:claude -->
- Before every git commit (phase, frontend, QA fix or retry), show the files, diff summary and proposed message; ask with AskUserQuestion and wait for explicit approval. Prior approval never covers another commit.
<!-- /only -->
- Never commit failed or unfinished phases; skip empty commits. Explain shared files before approval when phases overlap.
- Use `git commit --only -m "<message>" -- <explicit paths>` as a standalone command; never git add . or -A. If a file also contains pre-existing user changes, stop and explain.
- Message: the plan's Suggested commit or `<type>(<slug>): phase <N> - <title>`. Final summaries list the base HEAD and all commit SHAs.

### Hard rules
- Never add workflow files to git or .gitignore.
- Never stash, push, reset or discard user work. Never bypass hooks or treat silence as approval.
- Never commit unrelated staged hunks, local workflow files or secrets.

### Task summary template
```md
# <Task title>

- Date: <YYYY-MM-DD>
- Risk: normal | high
<!-- only:dual -->
- Codex review/audit: yes | no
<!-- /only -->
<!-- only:claude -->
- Plan reviewed: yes | no
<!-- /only -->
- Final verdict: PASS | PASS WITH NOTES | PAUSED | STUCK | FAILED | TIMED OUT
- UI audit: PASS | NEEDS REWORK | BLOCKED | not run
- Claude frontend: built | not needed

## What shipped
- Phase 1: <title> (<main files changed>)

## Deviations from the plan
- <actual diff vs plan, or none>

## Review findings that mattered
- <plan, alignment, QA or UI findings, or none>

## Follow-ups
- <deferred work, baseline failures or next phase, or none>
```
<!-- dual-agent-workflow:end -->
