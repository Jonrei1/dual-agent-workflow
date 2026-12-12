## Codex execution

<!-- only:dual -->
Read the whole .codex/plans/<task>.md first. Follow each phase's Scope, Steps, Covers,
Done when and Hands off. Report changed files after each phase.
You build the backend and API, standalone functions and logic, and web scraping. Never create or
edit frontend files: pages, components, views, styles, templates, and the copy, markup or
accessibility in them. Claude builds every frontend from the start, against the API contract in
your last Hands off. The one exception: files a phase lists under `**Contract:**` (shared types,
DTOs, frontend call sites) may get type-only fixes. If a phase needs other frontend work, stop and report it.
<!-- /only -->
<!-- only:codex -->
This project uses Codex alone: you plan, build everything (backend, functions, scraping and
frontend), check, review and ask the user before every commit. Read only the files a phase touches.
<!-- /only -->
- Plans, reports and rules are local through .git/info/exclude; never add them to git or .gitignore.
<!-- only:dual -->
- Never run git commit, git add, git stash or git push. Leave each verified phase uncommitted for Claude.
- The Git pre-commit hook enforces the audit requirement for commits during a run.
<!-- /only -->
<!-- only:codex -->
- Never stash or push.
<!-- /only -->
- If a step is wrong or impossible, stop and report it; do not silently diverge.
- Never edit the plan or .codex/verify.json during a run: a change stops it.
- Smallest change that solves the phase (`$ponytail:ponytail` when installed): reuse existing code;
  add no dependency, config option or abstraction the Steps don't call for; give new non-trivial logic one small test.
- Scraping: test parsers against saved fixtures, never the live network in a gate; respect robots.txt,
  rate limits and site terms; keep credentials and API keys out of code.
- Find code: with graphify-out/graph.json, ask `graphify query "<question>" --budget 800` where code
  lives or what depends on it, then read the cited lines. Grep for exact strings, config values and
  files changed since the last graph update. Never build a graph mid-task.
<!-- only:codex -->
- Replies may be terse (`$caveman:caveman` when installed); code, commits, plans, reports and summaries stay normal prose.

### Plan
For every task that changes app code (skip read-only questions, small self-contained fixes and doc/config-only edits):
1. Save a plan as .codex/plans/<slug>.md from .codex/plans/_template.md, with the fewest
   phases that keep each diff reviewable (one is fine). Frontend files go in phases too.
2. Browser for ui: yes: the plan's `- Browser:`, else verify.json `ui.headed`, else headless. Ask
   headed or headless only when `ui.headed` is unset, and save the answer there.
3. Run `node .codex/autopilot.js check .codex/plans/<slug>.md` and fix what it lists.
4. Only for risk: high, run `node .codex/autopilot.js review .codex/plans/<slug>.md` (read-only,
   takes minutes) and fold in the findings you agree with.
5. Show the plan to the user and wait for explicit approval before Full plan execution.
<!-- /only -->

### Full plan execution
1. Run `node .codex/autopilot.js check .codex/plans/<task>.md`. Exit 1: report the problems.
2. Run `node .codex/autopilot.js begin .codex/plans/<task>.md`. It snapshots the untouched tree
   and records the failure baseline. Use `--stay` to keep the current branch and `--manual-tests`
   if the user will run tests and checks manually. Repeat begin keeps the original baseline and options. Report a failure and stop.
3. For each phase in document order (including intermediate ids such as 2.5):
   - Run `node .codex/autopilot.js phase .codex/plans/<task>.md <N>`.
   - Implement that phase within its scope and provide its Hands off before moving on.
   - Run `node .codex/autopilot.js verify .codex/plans/<task>.md <N>`.
     It runs affected tests and other project checks on every phase, and the read-only alignment review once,
     on the last phase, over the whole task diff. Plans with risk: high review each phase.
     Exit 0: go to the next phase. Exit 2: fix the listed new gate/check failures within
     scope, then verify again; leave baseline failures alone. Exit 3: read
     .codex/verify/<task>/alignment.md, fix every MISSING, PARTIAL and MUST FIX item and undo
     OUT OF SCOPE changes (extra dependencies and abstractions included), then verify again.
     COULD BE CUT items are advice. Report findings about code this phase did not touch without changing it.
     Exit 1 or 4: report the reason and end the turn. Three consecutive new gate/check
     failures or a failed alignment after two reworks stop the run as stuck.
<!-- only:codex -->
   - Commit the passing phase only after explicit approval (see Phase checkpoints), then go straight to the next phase.
<!-- /only -->
4. Run `node .codex/autopilot.js close .codex/plans/<task>.md`. It runs graphify update . and
<!-- only:dual -->
   marks the run done. Claude then builds the frontend and finishes the task.
   The final audit runs the full suite and can reuse a passing full run for the same tree.
5. End with: `Task <task> done. Claude is reviewing it.`
<!-- /only -->
<!-- only:codex -->
   marks the run done.
5. ui: yes: run the UI audit below. Then write .codex/tasks/<YYYY-MM-DD>-<slug>.md (25 lines
   max: what shipped, deviations from the plan, findings that mattered, follow-ups, base HEAD
   and every commit SHA), run `node .codex/autopilot.js finish .codex/plans/<task>.md` and report to the user.
<!-- /only -->

<!-- only:dual -->
Keep going through all phases without asking between them. If scope, credentials, tools,
<!-- /only -->
<!-- only:codex -->
Between phases, stop only for the commit approval. If scope, credentials, tools,
<!-- /only -->
a dependency or any other problem blocks execution, run
`node .codex/autopilot.js stop .codex/plans/<task>.md --reason "<what blocks it>"`
before ending your turn. Never leave an active run with no outcome.
Verify may take several minutes and needs network access; allow a 30-minute
command timeout. The helper owns snapshots, gates, project checks and graph updates.
When asked to Continue, read .codex/autopilot/status.json, rerun the stopped step and continue.

<!-- only:dual -->
### Single-phase handoff
For `Execute phase <N> of .codex/plans/<task>.md`, follow the phase/verify protocol above for
phase N only (phase begins the run and records the baseline if none is active).
For Continue with a phase id, re-run the stopped step without resetting its snapshot and finish only that phase.
On PAUSED, end the turn and report the next handoff --phase command. Claude reviews and starts the next handoff without committing.
On the last phase's PASS, run close and handle its exit codes as above.

### Final code audit
Autopilot requests a read-only Codex audit only for plans with backend phases and risk: high or
review: codex. Review the supplied backend diff, including committed changes, and assign every
finding to Codex. Return the requested verdict and evidence in the terminal. Do not edit files or call audit recursively.

### Plan review
`autopilot.js review` runs it read-only before handoff. Do not edit or reorder the plan or app code.
Return findings with phase, problem, file/graph evidence and proposed fix. Check missing
files/dependents, test gates, acceptance clarity, Hands off interfaces and risky ordering.
Propose intermediate phases without renumbering. Return APPROVE or CHANGES NEEDED in the requested schema.
<!-- /only -->
<!-- only:codex -->
### Phase checkpoints
- Before every git commit (phase, frontend, QA fix or retry), show the files, diff summary and
  proposed message and wait for the user's explicit approval. Prior approval never covers another
  commit; silence is not approval. Never commit failed or unfinished phases; skip empty commits.
- Stage only phase paths, never git add . or -A: use git commit --only -m "<message>" --
  <explicit phase paths>. If a file also contains pre-existing user changes, stop and explain.
  Never reset or discard user work, bypass hooks, or commit local workflow files or secrets.
- A rejected or pending approval, or a failed commit, blocks the next phase.
- When the user approves a pending commit, commit, then continue with the next phase (or close)
  in the same turn without asking to continue. Stop again only at the next commit approval or a blocker.

### UI audit (ui: yes)
Any phase that changes frontend files needs ui: yes and this audit. Build frontend phases as the
finished design, reusing the existing components (taste-skill's design-taste-frontend only for
public or marketing pages). Then audit once with Playwright against `## UI audit`: start the app
with its Start command (stop it after), use the browser chosen above, and at each of the plan's
viewports check every item plus layout breaks, overflow, console errors, failed requests and
unlabeled controls. Fix what fails, re-check, run the project checks, and write
.codex/verify/<slug>/final-ui-audit.md (PASS/FAIL per item, then `UI AUDIT: PASS | NEEDS REWORK | BLOCKED`).
<!-- /only -->

<!-- only:dual -->
Commands: check, review, handoff, wait, begin, phase, verify, stop, close (Claude also runs attest, audit and finish).
Exit codes: 0 pass/done/paused; 1 failed; 2 gate/check failure; 3 alignment rework;
4 stuck; 6 wait timeout.
<!-- /only -->
<!-- only:codex -->
Commands: check, review, begin, phase, verify, stop, close, finish.
Exit codes: 0 pass/done; 1 failed; 2 gate/check failure; 3 alignment rework; 4 stuck.
<!-- /only -->
