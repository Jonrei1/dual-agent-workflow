---
name: dual-agent-workflow
description: >
  Set up the Claude + Codex workflow in a new or existing Git project, or a single-agent
  version for Claude alone (--claude-only) or Codex alone (--codex-only): tools, local rules,
  checks, automatic Codex execution and a final code audit, plus the ponytail, taste-skill and
  caveman plugins and graphify. Use for workflow installation, configuration and troubleshooting.
---

# Claude + Codex workflow: installer reference

How a task runs is in the [README](../../README.md#daily-task-workflow). The installed
CLAUDE.local.md section and .codex/workflow/CODEX.md are the only source of agent rules; this
file covers installation, configuration and troubleshooting.

## When invoked

1. Check whether the project is a Git repo. Ask before git init.
   If no mode flag was given and the project has no workflow manifest, ask whether the user
   has both agents, only Claude (--claude-only) or only Codex (--codex-only).
2. If graphify is missing and no scope is supplied, ask user-only (recommended) or global;
   pass --graphify-scope=user|global. Global pip usually needs administrator rights.
3. Run `node <this skill's folder>/scripts/install.js` from the target project root with
   the chosen flags. A headless installer cannot prompt; report missing tools and ask
   before adding --yes unless tool installation is already authorized.
4. Show created/merged/skipped steps, check git status, and explain any tracked-file notices.
   Propose verify.json if checks are unsuitable, alignment.riskPaths for risky modules, and
   a `ui` block (startCommand, url, headed) for an app.
5. List the remaining steps below. Never commit, stage, stash or push user changes.

## Setup

```
/dual-agent-workflow:setup
npx github:Jonrei1/dual-agent-workflow
node <skill folder>/scripts/install.js
```

Requires Node 18+ and Git. The installer checks and installs Claude Code and/or Codex CLI,
Playwright MCP with a matching Chromium, graphify and its skill per agent, and the ponytail,
taste-skill and caveman plugins, per user for each agent in use. Codex gets caveman from its
curated marketplace. Playwright is registered for the agent that builds the frontend (Claude,
or Codex in --codex-only) as `playwright` (headless) and `playwright-headed`. Existing
registrations, plugins and Chromium are reused. Nothing from them goes into the repo.

| Flag | Meaning |
|---|---|
| --yes | Approve missing machine tools, Playwright setup, graphify skills and the plugins |
| --dual, --claude-only, --codex-only | Select both agents or one agent (default both); kept until another flag is given |
| --dry-run | Print actions without installation or writes |
| --tools-only | Machine setup only |
| --project-only | Project setup only; no tools, browser, MCP or plugin installation |
| --graphify-scope=user|global | Choose graphify installation scope |
| --skip-graphify | Skip graphify skills and Claude's guard hooks |
| --skip-playwright | Skip the browser package, download and registrations |
| --skip-skills | Skip the ponytail, taste-skill and caveman plugins |
| --root <dir> | Configure the Git repo containing that directory |
| --sync | Quiet, files-only upgrade of a set-up project; run by the plugin's SessionStart hook |

Re-running upgrades the .codex/ scripts, .codex/workflow/CODEX.md and the CLAUDE.local.md
section, deletes scripts an earlier version installed that this one dropped (recorded in
.codex/workflow-manifest.json), and refreshes the plan template while unedited. After a plugin
update, the SessionStart hook runs install.js --sync in projects set up with v4.0 or later (and
their linked git worktrees). Older projects need setup --project-only once.

### Project files

Workflow state is local through .git/info/exclude. Setup and sync never write or delete a
tracked file. Stale-script removal is limited to .codex/*.js, .codex/hooks/*.js and
.codex/workflow/*.md; a committed manifest is ignored.

| Template | Destination | Action |
|---|---|---|
| CLAUDE.workflow.md | CLAUDE.local.md | Replace the Workflow section up to its end marker (notes below it are kept); not in --codex-only |
| AGENTS.codex.md | .codex/workflow/CODEX.md | Copy current rules; not in --claude-only |
| codex/autopilot.js | .codex/autopilot.js | Copy the driver |
| codex/hooks/*.js | .codex/hooks/ | Copy the alignment runner, library and Claude hooks |
| codex/hooks.json | .codex/hooks.json | --codex-only: merge the SessionStart rules hook when untracked |
| codex/config.toml | .codex/config.toml | Send Codex approval requests to its automatic reviewer and compact chats at 120,000 tokens; create if missing, refresh while unedited, never edit the user's own file; not in --claude-only |
| plans/_template.md | .codex/plans/_template.md | Create if missing; refresh while unedited |

In .claude/settings.local.json (not in --codex-only) setup adds an ExitPlanMode reminder and
graphify's search/read guard hooks, and in dual mode the commit gate and the SessionStart/Stop
completion check. It also allows both Playwright servers and ui-capture.js, so Claude audits screens
without asking. The gates apply only while an autopilot run exists; `autopilot.js finish`
archives it.

### Left for you

- Restart Claude Code so it loads local rules, hooks and plugins; inspect /mcp for playwright
  and playwright-headed. In Codex, trust the plugin and workflow hooks (/hooks).
- Sign in to Claude and Codex, and keep a Codex CLI open in the repo to watch execution.
- Allow verify, review and audit network access and long command timeouts (30 minutes).
- Build the initial graph with /graphify . once code exists.
- Check the detected commands and add verify.json as needed.

## Checks

A verify.json `checks` array overrides detection (an empty array disables project checks).
Otherwise every detected stack is included; builds and tests run last, and parallelChecks
false runs everything serially.

| Root marker | Detected checks |
|---|---|
| package.json | typecheck or tsc --noEmit, lint, build, non-watch test; package manager from lockfile |
| Cargo.toml | cargo check, cargo test |
| go.mod | go vet ./..., go build ./..., go test ./... |
| Python project markers | ruff, mypy and pytest when their configuration exists |

The plan's gates join these checks and are compared against the begin baseline. A gate that runs
the same local tool and arguments as a package script (`npx eslint` and `"lint": "eslint"`) runs once.
New failures return to Codex without a model call. The alignment review is read-only, uses
structured verdicts and caps at 20 turns. High-risk plans and alignment.riskPaths use the risk
model (Opus by default). Other verify.json keys: parallelChecks, baseline, alignment, ui
(startCommand, url, headed), handoff and headless; see [Configuration](../../README.md#configuration).
Inspect commands with `node .codex/hooks/claude-verify.js --print-checks`.

## Command reference

All commands are `node .codex/autopilot.js <command> PLAN`.

| Command | Purpose |
|---|---|
| check | Validate plan shape and runnable gates |
| review | Read-only Codex plan findings before handoff |
| begin | Start snapshot, failure baseline, owner and input hashes; for the same task it keeps the baseline and accepts the current plan and verify.json |
| handoff [--phase N] [--continue] [--thread ID] | Queue into the open Codex CLI; headless Codex when none is open or reachable |
| wait [--since ISO] [--timeout SEC] | Watch the run and Codex session; print the outcome |
| phase N | Phase snapshot; begins the run if needed |
| verify N | Frontend-ownership check, gates and checks, then alignment on green code |
| stop --reason TEXT | Record an explicit stuck outcome |
| close | Graph update, then done |
| attest qa\|ui | Bind the PASS in final-qa.md or final-ui-audit.md to the current tree |
| audit [--retry] [--thread ID] | Final audit (dual mode): runs the full checks or reuses a passing full run, needs current attestations; Codex audits the backend for risk: high or review: codex, and only MUST findings block |
| finish | Archive the run after its commits; the gates switch off |

Exit codes: 0 pass/done/paused, 1 failed, 2 gate/check failure, 3 rework, 4 stuck, 6 wait timeout.

## Troubleshooting

- Missing tools: check PATH and authentication, then re-run setup with authorized flags.
- Old workflow still runs: start a new session after a plugin update (SessionStart runs --sync),
  or run setup --project-only once; restart both CLIs.
- "Committed manifest isn't trusted": git rm --cached .codex/workflow-manifest.json, run setup.
- "Newer than this plugin": update the plugin; setup and sync never downgrade a project.
- "Changed after the run began": the plan or verify.json was edited; run begin again to accept it.
- Another run is active: finish or stop it, or use a git worktree for the second task.
- Codex keeps asking for approval: trust the project in Codex, start a new chat and check
  .codex/config.toml. The IDE panel's own permission choice applies to a chat that is already open.
- Codex dispatch errors: read the queue and execution logs. A failed queue falls back to
  headless Codex only when the session is idle or closed, so no phase runs twice.
- Failed or stuck: read status, logs and .codex/verify/<task>/alignment.md, fix the blocker,
  then handoff --continue.
- A headed window won't open: the machine has no display; use headless.
- check says a Scope is not backend only: move frontend files to ## Frontend (Claude), or list
  type-only call-site fixes under **Contract:**.
