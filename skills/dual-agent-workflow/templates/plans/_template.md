---
task: <slug>
risk: normal            # normal | high (schema, auth, payments, cross-layer contracts)
review: none            # none | codex
<!-- only:dual,claude -->
ui: no                  # yes | no (yes: Claude builds the frontend after the backend phases, then audits it with Playwright)
<!-- /only -->
<!-- only:codex -->
ui: no                  # yes | no (yes: the phases build the frontend, then Codex audits it with Playwright)
<!-- /only -->
---

# <Task title>

<!-- only:dual -->
Frontend-only tasks: remove all Phase sections; keep Frontend (Claude), acceptance and UI audit.
Before edits run begin. After all work run attest and autopilot.js audit; fix findings and repeat until PASS.
<!-- /only -->

## Goal
One or two sentences. What changes for the user.

## Impact (from graphify)
<!-- graphify query "what depends on <file>" --budget 800; per the Finding code rule; add dependents found by grep when the graph is absent or truncated -->
- Expected files: ...
- Dependents to re-test: ...
- Do not touch: ...

## Acceptance
<!-- only:dual,claude -->
Every item has an id, and every id is covered by a phase's `**Covers:**` (backend) or by the
`## Frontend (Claude)` section's (UI). Phases are non-UI (backend, functions, scraping): Codex never builds frontend files.
<!-- /only -->
<!-- only:codex -->
Every item has an id, and every id is covered by a phase's `**Covers:**`.
<!-- /only -->
- A1: <observable result, with the test command or endpoint check that proves it>
- A2: <...>

## UI audit
<!-- only:dual,claude -->
Only when `ui: yes`. After Codex finishes, Claude builds the frontend and then audits it itself
with Playwright against these checks, at each viewport.
<!-- /only -->
<!-- only:codex -->
Only when `ui: yes`. After the last phase, Codex audits the frontend with Playwright against
these checks, at each viewport.
<!-- /only -->
- Start: `<app start command, e.g. npm run dev>`
- URL: <http://localhost:3000/page>
- Viewports: 375, 1280
- Browser: headless   (optional; headed opens a visible window. Default: verify.json ui.headed, else headless)
- Checks:
  - <what the user must see or be able to do, per state>

<!-- only:dual,claude -->
## Frontend (Claude)
Only when `ui: yes`. What Claude builds after the backend phases pass: pages, components, states
(loading, empty, error), copy and accessibility, using the last phase's Hands off as the API.
- Builds: <pages and components, e.g. the profile page and its Badge component>
**Covers:** A1

Keep it small: the fewest backend phases that keep each diff reviewable (one is fine).
Project checks (lint, types, build and tests, where the project has them) already run after every
phase, so a gate names only what proves this phase, such as its own test file.
<!-- /only -->
<!-- only:codex -->
Keep it small: the fewest phases that keep each diff reviewable (one is fine).
Project checks (lint, types, build and tests, where the project has them) already run after every
phase, so a gate names only what proves this phase, such as its own test file.
<!-- /only -->

## Phase 1: <title>
**Scope:** <files and interfaces this phase may change>
<!-- only:dual -->
**Contract:** <optional: backticked shared types, DTOs or frontend call sites this phase may change for type-only fixes>
<!-- /only -->
**Steps:**
1. ...
**Covers:** A1
**Done when:** <what is true when this phase is finished>
**Hands off:** <what phase 2 relies on: files, exports, API shapes, data>
**Gate (must pass):**
- `<runnable command, e.g. npx vitest run src/lib/labels.test.ts>`
<!-- only:dual,claude -->
**Suggested commit (Claude proposes after PASS; requires approval):** `<type>(<slug>): <summary>`
<!-- /only -->
<!-- only:codex -->
**Suggested commit (Codex proposes after PASS; requires approval):** `<type>(<slug>): <summary>`
<!-- /only -->

## Phase 2: <title>
**Scope:** ...
**Steps:**
1. ...
**Covers:** A2
**Done when:** ...
**Gate (must pass):**
- `<command>`
<!-- only:dual,claude -->
**Suggested commit (Claude proposes after PASS; requires approval):** `<type>(<slug>): <summary>`
<!-- /only -->
<!-- only:codex -->
**Suggested commit (Codex proposes after PASS; requires approval):** `<type>(<slug>): <summary>`
<!-- /only -->
