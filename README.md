# Dual-agent workflow (Claude + Codex)

A Claude Code plugin and standalone installer that lets Claude and Codex work on a Git repository as a team. Claude plans, reviews and builds the frontend; Codex implements backend logic, standalone functions and scraping. Local scripts run gates and checks between phases, and every commit needs your approval.

All configuration, logs and task artifacts stay **local to your clone** through `.git/info/exclude`. Setup and sync never write a tracked file.

---

## Available Commands

### Quick Installation

```text
# In Claude Code (Recommended):
/plugin marketplace add Jonrei1/dual-agent-workflow
/plugin install dual-agent-workflow@dual-agent-workflow
/dual-agent-workflow:setup --yes
```

```sh
# Standalone in terminal (no plugin required):
npx github:Jonrei1/dual-agent-workflow --yes
```

```text
# Single-agent variations:
/dual-agent-workflow:setup --yes --claude-only   # Claude plans and builds everything
/dual-agent-workflow:setup --yes --codex-only    # Codex plans and builds everything
```

### Command Reference

| Context | Command | Description |
|---|---|---|
| **Claude Code** | `/dual-agent-workflow:setup` | Set up or reconfigure the workflow in the current project |
| **Claude Code** | `/graphify .` | Build or update the codebase knowledge graph |
| **Claude Code** | `/ponytail-review` | Senior-dev/QA review of the current changes |
| **Codex CLI** | `/hooks` | Inspect and trust workflow and plugin hooks |
| **Terminal** | `node .codex/autopilot.js check <plan>` | Validate plan format, gates and constraints |
| **Terminal** | `npx github:Jonrei1/dual-agent-workflow --dry-run` | Preview setup actions without changing anything |

---

## Installation & Setup

Follow these steps once per project (or clone).

### Prerequisites
- **Node.js**: v18+ for the installer; v22+ LTS recommended for browser tooling.
- **Git**: an initialized repository (`git init` if starting fresh).
- **Accounts**: Claude Code and Codex CLI logins (`claude` and `codex login`).
- **Python** (optional): `uv`, `pipx` or `pip` if graphify is not yet installed.

### Step 1: Install the Plugin or Runner
- **Via Claude Code**:
  ```text
  /plugin marketplace add Jonrei1/dual-agent-workflow
  /plugin install dual-agent-workflow@dual-agent-workflow
  ```
- **Via NPX**: no prior install needed; run `npx github:Jonrei1/dual-agent-workflow` directly in Step 2.

### Step 2: Initialize the Project
From your project root, run setup:
```text
/dual-agent-workflow:setup --yes
```
*(Or run `npx github:Jonrei1/dual-agent-workflow --yes` in a terminal.)*

**What `--yes` installs:**
- Global agent CLIs (`@anthropic-ai/claude-code`, `@openai/codex`) if missing.
- Playwright MCP and a matching Chromium, registered as `playwright` (headless) and `playwright-headed` (a visible window).
- Plugins: **ponytail** (senior dev and QA), **taste-skill** (direction for public and marketing pages) and **caveman** (terse replies).
- **graphify** CLI and its agent skill.
- Local orchestration scripts and templates under `.codex/` and `CLAUDE.local.md`.

### Step 3: Configure Verification Checks
Setup inspects your project (Node, Python, Go, Rust) and detects build, lint and test commands.
- If checks are missing or custom, create or edit `.codex/verify.json` (see [Configuration](#configuration)).
- For frontend apps, add the `ui` block (`startCommand`, `url`, `headed`).

### Step 4: Restart and Trust Hooks
1. **Restart Claude Code**: reloads `CLAUDE.local.md`, the hooks and the plugins.
2. **Open Codex CLI**: run `/hooks` in Codex and trust the workflow and ponytail hooks.
3. **Build the code graph**: run `/graphify .` in Claude Code.
4. **Keep Codex open**: leave a Codex session open in the repository; Claude queues work into it so you can watch.
5. **Approvals**: setup adds a local `.codex/config.toml` that sends Codex's approval requests to its automatic reviewer (**Approve for me**) instead of to you. The sandbox stays on. It applies once you trust the project in Codex. The same file compacts a Codex chat at 120,000 tokens, because every call resends the whole chat. A config file you already have is kept, and setup prints the two approval lines to add. Claude may use every Playwright browser tool and `ui-capture.js` without asking; to be asked again, add `mcp__playwright` and `mcp__playwright-headed` under `permissions.ask` in `.claude/settings.local.json`.

---

### Setup Flags Reference

| Flag | Purpose |
|---|---|
| `--yes` | Install missing tools, Playwright, Chromium and plugins without prompts. |
| `--claude-only` | Configure the workflow for Claude alone (plans, backend and frontend). |
| `--codex-only` | Configure the workflow for Codex alone (plans and full implementation). |
| `--dual` | Explicitly select both agents (restores them after a single-agent setup). |
| `--project-only` | Write local project files only; skip tool installs, browser downloads and MCP setup. |
| `--tools-only` | Install global tools, Chromium and user plugins only; leave project files untouched. |
| `--dry-run` | Print planned actions without writing files or installing packages. |
| `--skip-playwright` | Skip the Playwright MCP package, Chromium download and browser registrations. |
| `--skip-skills` | Skip the ponytail, taste-skill and caveman plugins. |
| `--skip-graphify` | Skip graphify's skills and Claude's graph guard hooks. |
| `--graphify-scope=user\|global` | graphify install scope, without a prompt (default: `user`). |
| `--root <dir>` | Target repository when running from outside its root. |

---

## How It Works

### Architecture Overview

```mermaid
flowchart TD
    you([You]) -->|Describe task| plan["Claude plans the task<br/>(graphify, smallest diff)"]
    plan --> route{"Route by task type"}
    route -->|UI only| front
    route -->|Backend, functions, scraping| save["Save plan to .codex/plans/<task>.md<br/>check, then begin"]
    save -->|"handoff --phase N"| codex["Open Codex session<br/>(headless fallback)"]

    subgraph loop ["Per-phase loop"]
        codex --> build["Codex builds the phase<br/>(backend only)"]
        build --> verify["Gates and project checks"]
        verify -->|"Failure (exit 2)"| build
        verify -->|"Pass, review due"| align["Headless Claude:<br/>alignment review"]
        verify -->|"Pass, review deferred"| paused
        align -->|"Rework (exit 3)"| build
        align -->|Pass| paused["Claude reviews the phase<br/>(left uncommitted)"]
        paused -->|Next phase| codex
    end

    paused -->|Last phase| front["Claude builds the frontend"]
    front --> uiAudit["UI audit from screen captures,<br/>attest ui"]
    uiAudit --> qa["Final QA: /ponytail-review, attest qa"]
    qa --> finalAudit["autopilot audit:<br/>Claude's QA, or Codex backend audit"]
    finalAudit --> commits["One commit per phase,<br/>all approved in one question"]
    commits --> finish["finish, then task summary"]
```

### Division of Responsibilities

| Component | Responsibility |
|---|---|
| **Claude Code** (interactive) | Planning, task routing, UI implementation, Playwright audits, final QA, commit approvals. |
| **Codex CLI** (interactive preferred) | Backend implementation, plus read-only backend audits for high-risk or Codex-reviewed plans. |
| **Headless Claude** (read-only) | Alignment review of Codex's work against the plan. |
| **ponytail** | Keeps changes small; `/ponytail-review` is the QA pass. |
| **taste-skill** | Design direction for public and marketing pages only; app screens reuse existing components. |
| **caveman** | Terse chat replies; code, commits, plans and reports stay normal prose. |
| **Playwright MCP** | Real-browser UI audits (`playwright` headless or `playwright-headed`). |
| **graphify** | Code graph for "where is" and "what depends on" questions. |
| **autopilot.js** | Local driver: baselines, gates, handoffs, verification, audit. |

---

## Daily Task Workflow

1. **Describe the task** to Claude Code.
   - Claude plans it and routes backend work to Codex and frontend work to itself, without asking who implements.
   - Small self-contained fixes need no plan.
   - UI audits run headless unless `ui.headed` in `.codex/verify.json` (or the plan's `- Browser:`) says headed. Claude asks once if it is unset.
2. **Plan validation**: the plan is saved to `.codex/plans/<task>.md` and checked with `autopilot.js check`. Phases are backend only; a phase may list shared types and frontend call sites under `**Contract:**` for type-only fixes.
3. **Phase execution (Codex)**:
   - Before `begin`, Claude asks who runs tests and, on the default branch, whether to create `task/<slug>` or pass `--stay` to keep the current branch. Choose `--manual-tests` to run tests and checks yourself.
   - Repeat `begin` keeps the original options and baseline. Manual testing skips the baseline, phase gates and final suite. Alignment, attestations, audit and commit checks still apply.
   - Claude queues each phase into your open Codex CLI (`codex queue --resume`) so you can watch. With no open session, or if the session can't be reached, Codex runs headlessly.
   - Codex implements the phase. Autopilot runs gates and project checks locally by default. Frontend edits outside the phase's Contract fail the gate.
4. **Alignment review**: headless Claude reviews the whole task diff on the last phase (each phase for high-risk plans). Rework goes back to Codex.
5. **Frontend & UI audit (Claude)**: Claude builds the frontend and captures every changed screen with `ui-capture.js` at the plan's viewports. Claude reviews one or two screens itself; for three or more, one Haiku agent reviews each screen. Playwright MCP covers focus, keyboard and interaction checks. Claude then runs `autopilot.js attest <plan> ui`.
6. **Final QA & audit**:
   - Claude runs `/ponytail-review` over the full diff, records `QA: PASS` in `.codex/verify/<slug>/final-qa.md` and runs `autopilot.js attest <plan> qa`. With `--manual-tests`, Claude records what you ran and the result there.
   - `autopilot.js audit` runs the full checks, or reuses a passing full run of the same code. For plans with backend phases and `risk: high` or `review: codex`, Codex audits the backend diff; otherwise the audit records Claude's QA.
   - Only MUST findings (defects that realistic use or an attacker can trigger) block the task and go back to Codex. SHOULD findings are listed for you. Later rounds check the earlier findings and what changed since.
   - Attestations are bound to the reviewed tree, so any later edit needs a new pass.
7. **Commits & finish**: after the audit passes, Claude asks once to approve all phase commits, listing each commit's files and message and any open SHOULD findings. Then `autopilot.js finish` archives the run, and a summary is written to `.codex/tasks/<date>-<task>.md`.

---

## Configuration

Configure checks and verification in `.codex/verify.json`:

```json
{
  "checks": [
    "npm run typecheck",
    "npm run lint",
    "npm test"
  ],
  "parallelChecks": true,
  "alignment": {
    "model": "sonnet",
    "riskModel": "opus",
    "riskPaths": ["src/auth/**", "src/db/migrations/**"]
  },
  "ui": {
    "startCommand": "npm run dev",
    "url": "http://localhost:3000",
    "headed": false
  },
  "handoff": {}
}
```

- `checks`: commands run during phase verification (`[]` disables project checks). A plan gate that runs the same command as a check, such as `npx eslint` and a `lint` script that is `eslint`, runs once.
- `parallelChecks`: set to `false` if test runners conflict when run concurrently.
- `baseline`: set to `false` to make every failure block, even ones that existed before the task.
- `alignment.riskPaths`: globs that switch the alignment review to the risk model.
- `ui`: dev server command, URL and default browser mode. Viewports come from the plan (`375, 1280` by default).
- `handoff.thread`: an explicit Codex session to use; normally the open session in this repository is found automatically.

Check the detected commands at any time:
```sh
node .codex/hooks/claude-verify.js --print-checks
```

---

## Cost of a Run

- **Dual-agent mode**: one headless Claude alignment call per task with backend phases, or one per phase for high-risk plans, plus any reworks. Only plans with backend phases and `risk: high` or `review: codex` add a final Codex audit. Claude runs the UI audit in your interactive session, with one Haiku agent per screen when three or more screens changed.
- **Single-agent modes**:
  - `--codex-only`: one read-only `codex exec` alignment call on the final phase, or one per phase for high-risk plans, plus any reworks.
  - `--claude-only`: no headless verification calls.
- Gate and check failures before alignment trigger no model calls.

---

## Several developers, one repo

- **No git pollution**: workflow files (`.codex/`, `CLAUDE.local.md`, logs, plans) are excluded through `.git/info/exclude`.
- **No tracked-file edits**: the installer and sync never write tracked files.
- **Explicit commits only**: agents never commit without your approval.
- **Worktrees**: one run per worktree. For parallel tasks, `git worktree add ../feature-branch`; the workflow syncs into new worktrees.

---

## Troubleshooting

| Problem | Solution |
|---|---|
| **Codex does not receive work** | Check the saved workflow mode; run setup with `--dual --project-only` to restore both agents, then restart Claude. Open sessions in the repo or a subfolder are found automatically; otherwise Codex runs headlessly. Inspect the queue log for resume errors. |
| **Codex keeps asking for approval** | Trust the project in Codex and start a new chat. If `.codex/config.toml` is your own file, add `approval_policy = "on-request"` and `approvals_reviewer = "auto_review"` at its top. In the IDE panel, choose **Approve for me** if the chat still asks. |
| **Codex uses its allowance too fast** | Start a new Codex chat for each task; long chats cost more on every call. If `.codex/config.toml` is your own file, add `model_auto_compact_token_limit = 120000`. Check `service_tier` in `~/.codex/config.toml`: Fast mode uses more of the allowance on most plans. |
| **Playwright browser missing** | Run `/dual-agent-workflow:setup --yes --tools-only`. |
| **Headed browser fails to open on Linux** | Make sure a display server runs (`DISPLAY` or `WAYLAND_DISPLAY`), or set `"headed": false`. |
| **Checks fail concurrently** | Set `"parallelChecks": false`. |
| **Audit says QA or UI isn't attested** | Finish QA or the UI audit on the current code, then run `autopilot.js attest <plan> qa` or `ui`. |
| **Gates still apply after a task** | Run `node .codex/autopilot.js finish <plan>` once its commits are done. |
| **Manifest warning during session start** | If `.codex/workflow-manifest.json` was committed, run `git rm --cached .codex/workflow-manifest.json` and re-run setup. |
| **Missing ponytail, taste-skill or caveman** | Run `/dual-agent-workflow:setup --yes --tools-only`. |

---

## Upgrading

### From v4.x to v5
Plugin sessions sync projects set up with v4.0 or later automatically. To update the plugin:
```text
/plugin update dual-agent-workflow
```
Then restart Claude Code. v5 no longer installs superpowers or ui-ux-pro-max and removes the activity band, which redirected WebSearch to Codex; uninstall those plugins yourself if no other project uses them.

### From v3.x or the legacy `claude-codex-workflow`
Sync no longer migrates these. Uninstall the legacy package and set the project up again:
```text
/plugin uninstall claude-codex-workflow@claude-codex-workflow
/plugin marketplace remove claude-codex-workflow
/plugin marketplace add Jonrei1/dual-agent-workflow
/plugin install dual-agent-workflow@dual-agent-workflow
/dual-agent-workflow:setup --yes
```
Remove any old workflow sections from tracked `CLAUDE.md`, `AGENTS.md` or `.gitignore` in a normal team commit.

---

## Development

Run the test suite (Node's built-in test runner, no dependencies):
```sh
npm test
```
*Tests use mock agent CLIs and scratch repositories; they make no remote calls and don't touch your machine's configuration.*
