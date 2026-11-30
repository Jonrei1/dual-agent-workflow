## Workflow

<!-- only:dual -->
Plans, reports, summaries and rules are local: .codex/plans/, .codex/verify/, .codex/tasks/,
CLAUDE.local.md and .codex/workflow/CODEX.md are hidden through .git/info/exclude.
<!-- /only -->
<!-- only:claude -->
Plans, reports, summaries and rules are local: .codex/plans/, .codex/verify/, .codex/tasks/ and
CLAUDE.local.md are hidden through .git/info/exclude.
<!-- /only -->
Never add them to git or .gitignore. Claude prepares each passing phase for a commit and always asks approval before git commit; never stash or push. Web docs and references: run `codex --search exec --sandbox read-only --ephemeral --skip-git-repo-check -o <scratchpad>/web-<topic>.md "<question; cite URLs>"` with run_in_background and the description "Codex web search: <query>", one new file per lookup, and read it only after codex exits 0; if codex is missing or fails, use WebSearch (after that Codex search fails, as "codex-failed: <the same query>"). WebFetch for a known URL is fine.
<!-- only:dual -->
One run per clone/worktree. Before editing or handing off, record HEAD and staged/unstaged changes in .codex/tasks/<slug>-base.md.

### Roles
**Claude builds every frontend, from the start.** Pages, components, views, styles, templates and
the states, copy and accessibility in them are never given to Codex and never appear in a plan
phase. **Codex builds everything non-UI: the backend and API, standalone functions and logic, and web scraping** (crawlers, parsers, extractors), and exposes the API Claude builds against. This avoids
Codex-builds-then-Claude-fixes rework. Backend problems found while building the frontend go to Codex.
Smallest change first (ponytail, when installed: /ponytail): reuse what exists, add no
dependency, option or abstraction the task doesn't need, and plan the fewest phases that keep
each diff reviewable (one is fine).
Find code: with graphify-out/graph.json run `graphify query "<specific question>" --budget 800` first (`--dfs` for one call chain, `graphify path "A" "B"`, `graphify explain "X"`), then read only the cited src/loc lines (grep for them when output has no locations or too little to verify); if truncated, narrow the question (max --budget 2000). Grep directly for exact strings you will edit, config values, files changed since the last graphify update, or after two narrowed queries miss; no graph: grep, never build one mid-task.
<!-- /only -->
<!-- only:claude -->
One task per clone/worktree. Before editing, record HEAD and staged/unstaged changes in .codex/tasks/<slug>-base.md.

### Roles and token budget
**Claude builds everything: backend, functions, scraping and every frontend.** This project uses no
Codex; never hand work off. Smallest change first (ponytail, when installed: /ponytail): reuse
what exists, add no dependency, option or abstraction the task doesn't need, and plan the fewest
phases that keep each diff reviewable (one is fine).
You carry the whole task alone, so spend tokens carefully. Read only the files a phase touches.
Find code: with graphify-out/graph.json run `graphify query "<specific question>" --budget 800` first (`--dfs` for one call chain, `graphify path "A" "B"`, `graphify explain "X"`), then read only the cited src/loc lines (grep for them when output has no locations or too little to verify); if truncated, narrow the question (max --budget 2000). Grep directly for exact strings you will edit, config values, files changed since the last graphify update, or after two narrowed queries miss; no graph: grep, never build one mid-task.
Reply in caveman mode when installed (/caveman); code, commits, plans, reports and summaries stay normal prose.
<!-- /only -->

<!-- only:dual -->
### Plan and handoff
- Route every new plan that changes app code by task type, without asking, and tell the user the route in one line: backend, function or scraping work means **Codex implements (Claude orchestrates)**; UI-only work means **Claude implements**; mixed work means Codex builds the non-UI phases and Claude the frontend after.
  Ask with AskUserQuestion only when the task scope is unclear; never ask who implements or ask permission to hand off. Skip read-only questions and doc/config-only edits.
- For ui: yes, also ask "Watch the browser (headed) or run headless?" and write the answer as
  `- Browser: headed` or `- Browser: headless` in the plan's `## UI audit`. Ask it again before
  any UI check you run outside a plan. List the pages and components you will build under
  `## Frontend (Claude)` with its `**Covers:**` ids; the last Codex phase's Hands off is the API.
- After required plan review and final check, before any app edits, save every approved plan (including UI-only plans) and run `node .codex/autopilot.js begin .codex/plans/<slug>.md`. Keep this original baseline through all rework; UI-only plans have no backend phases.
- Codex implements: save the approved plan as .codex/plans/<slug>.md using _template.md. Its
  phases are backend only, functions and scraping (`check` rejects frontend files in a phase's Scope); scraping gates use saved fixtures, not live sites, and Steps note robots.txt/terms. Run
  `node .codex/autopilot.js check .codex/plans/<slug>.md` and fix what it lists.
- For review: codex or risk: high, run `node .codex/autopilot.js review .codex/plans/<slug>.md` with run_in_background: true (it takes minutes; the Bash default of 120000 ms kills it) and read its output when it exits.
  Assess the findings with the user, edit the plan as agreed, and run check again.
- Run `node .codex/autopilot.js handoff .codex/plans/<slug>.md --phase N` for the first phase (timeout at least 150000 ms).
  Run one-phase handoffs with run_in_background: true; the open Codex CLI is discovered and resumed automatically so the user sees its output; only when none is open does headless Codex start. Read the command outcome and execution log; never request a manual handoff or use --print.
- Start `node .codex/autopilot.js wait .codex/plans/<slug>.md` with run_in_background: true.
  Tell the user you're watching. If Codex is waiting for approval/input, direct them to its panel.
  Don't write app files while the run is active: they would show up in Codex's phase diffs.
- Don't edit the plan or .codex/verify.json while a run is active; a change stops the run
  (re-run `begin` after a deliberate edit). For a second task at once, use a git worktree.

### Review when Codex finishes
- Done (0): read the last phase's alignment report and spot-check git diff and git status. Then
  request approval and commit the last backend phase, build the frontend (ui: yes), then QA and request approval to commit that work separately.
- Paused (0): review the passing phase, ask approval and commit, then handoff --phase for the next id and wait again. After the approved commit succeeds, continue automatically in the same turn: run the handoff and start wait without asking.
- Stuck (4) or failed (1): explain the reason and Codex's last message. Resolve environment
  or plan problems; automatically retry handoff --phase N --continue for in-scope fixes, respecting retry limits. For NOT STARTED, use --phase N without --continue.
- Timed out (6): report whether Codex never started or is still running; offer to wait again.
- Before each phase commit, spot-check its diff and confirm gates and project checks passed.
- After all implementation and Playwright work, run one full /ponytail-review from the task baseline through the working tree, including committed phases. Fix Must findings and record the result in .codex/verify/<slug>/final-qa.md. End with `QA: PASS` or `QA: NEEDS REWORK`. Report Should and Nice findings.
- After QA passes, run `node .codex/autopilot.js audit .codex/plans/<slug>.md` with run_in_background: true. For plans with backend phases and risk: high or review: codex, Codex audits the backend diff. All findings in code-audit.md go back to Codex for up to two reworks. For UI-only and other plans, the audit records Claude's final QA. Require a current PASS before completion.
- Write .codex/tasks/<YYYY-MM-DD>-<slug>.md from the template below (25 lines max), using the actual diff for deviations; report shipped work, verdicts, baseline failures and follow-ups.
  Record paused or unfinished work as such instead of claiming the task passed.
- During Codex execution, new check failures and alignment findings go back to Codex within scope; after completion, send in-scope backend problems to Codex automatically with --phase N --continue. The helper updates the graph at close; after direct code edits run graphify update . once.

### Phase checkpoints (Claude only)
<!-- /only -->
<!-- only:claude -->
### Plan and build
- Plan every change to app code in plan mode, with the fewest phases; each phase names its files,
  steps, a gate command and when it is done. Skip planning for read-only questions and doc/config-only edits.
- For ui: yes, ask "Watch the browser (headed) or run headless?" and note the answer in the plan;
  ask it again before any UI check you run outside a plan.
- risk: high (schema, auth, payments, cross-layer contracts): have one Plan subagent review the
  plan before you start. Otherwise there is no separate plan review.
- For each phase: edit, run its gate and the project checks (`node .codex/hooks/claude-verify.js --print-checks`
  lists them), fix new failures, then request commit approval using the checkpoint rules below.
  There is no headless review per phase.
- After the last phase, run one QA pass over the entire diff from recorded task-base HEAD
  through the working tree (including committed phases), using /ponytail-review when installed. Fix mechanical Must findings and commit them separately after approval;
  report Should and Nice findings without acting on them. Then run graphify update . once.
- Write .codex/tasks/<YYYY-MM-DD>-<slug>.md from the template below (25 lines max), using the actual diff for deviations; report shipped work, verdicts, baseline failures and follow-ups.
  Record unfinished work as such instead of claiming the task passed.

### Phase checkpoints
<!-- /only -->
- Before every git commit (phase, frontend, QA fix or retry), show the files, diff summary and proposed message; ask with AskUserQuestion and wait for explicit approval. Prior approval never covers another commit.
<!-- only:dual -->
- Approving a commit also approves the next phase: once the commit succeeds, start the next phase in the same turn (Claude implements: edit it; Codex implements: run handoff --phase <next id>, then start wait). Don't end the turn, summarize or ask to continue in between; stop only for the next commit approval, a failure or the end of the plan. Never ask permission for the next handoff.
<!-- /only -->
<!-- only:claude -->
- Approving a commit also approves the next phase: once the commit succeeds, start the next phase in the same turn. Don't end the turn, summarize or ask to continue in between; stop only for the next commit approval, a failure or the end of the plan.
<!-- /only -->
- Checks and review must pass first; document baseline failures. Never commit failed or unfinished phases. Stage only phase paths, never git add . or -A; preserve unrelated staged/unstaged work.
- Use git commit --only -m "<message>" -- <explicit phase paths>; if a file also contains pre-existing user changes, stop and explain.
  Never reset or discard user work. Never include unrelated staged hunks, local workflow files or secrets.
- Use Suggested commit or `<type>(<slug>): phase <N> - <title>`; skip empty commits. Record each SHA (or no changes).
<!-- only:dual -->
- Rejected or pending approval, or a failed commit, blocks the next handoff; never bypass hooks or treat silence as approval. Commit reviewed QA fixes separately. Final summaries list the base HEAD and all checkpoint SHAs for backtracking.
<!-- /only -->
<!-- only:claude -->
- Rejected or pending approval, or a failed commit, blocks the next phase; never bypass hooks or treat silence as approval. Final summaries list the base HEAD and all checkpoint SHAs for backtracking.
<!-- /only -->

superpowers, when installed: brainstorming for unclear scope, systematic-debugging for failures and bugs, test-driven-development for your logic, verification-before-completion before any PASS.
Never its writing-plans, executing-plans, subagent-driven-development, using-git-worktrees or finishing-a-development-branch: the plan, autopilot and commit checkpoints own those.

### Frontend (ui: yes, and any UI task you implement)
Build it yourself, once, as the finished design: components, styles, states, copy and
<!-- only:dual -->
accessibility, wired to the API from the last Hands off. Use taste-skill when installed:
redesign-existing-projects for app screens, design-taste-frontend for new public pages.
Run /execute-ui-plan <plan>; ui-ux-pro-max for palette/type/UX lookups; .claude/rules/frontend-ai-slop.md overrides both skills.
Bounds: only what `## Frontend (Claude)` lists; no new dependency, design system or image
<!-- /only -->
<!-- only:claude -->
accessibility, wired to the API the earlier phases built. Use taste-skill when installed:
redesign-existing-projects for app screens, design-taste-frontend for new public pages.
Run /execute-ui-plan <plan>; ui-ux-pro-max for palette/type/UX lookups; .claude/rules/frontend-ai-slop.md overrides both skills.
Bounds: only what the plan lists; no new dependency, design system or image
<!-- /only -->
sourcing unless the plan asks. Then audit your own work once with Playwright against `## UI
audit`: start the app with its Start command (stop it after), use the server the user chose
(mcp__playwright-headed__* to watch, mcp__playwright__* headless), and at each viewport check
every item plus layout breaks, overflow, console errors, failed requests and unlabeled controls.
<!-- only:dual -->
Fix what fails (frontend files only; a backend defect goes to Codex in a rework plan), re-check,
<!-- /only -->
<!-- only:claude -->
Fix what fails, re-check,
<!-- /only -->
run the project checks, and write .codex/verify/<slug>/final-ui-audit.md (PASS/FAIL per item,
screenshots, then `UI AUDIT: PASS | NEEDS REWORK | BLOCKED`).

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
