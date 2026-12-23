---
description: Build the plan's frontend in the real repo, remove AI slop, and verify every affected screen locally.
argument-hint: "[plan path or UI request]"
---

# Execute the UI change plan

Plan or request: $ARGUMENTS

This is an execution order. Edit the code, run the app locally, inspect it, fix it, and report
verified results. A proposal, mockup or audit alone is not done.

## Inputs, in priority order
1. The user's latest instructions and reference images.
2. The plan: the path above, else the active `.codex/plans/<slug>.md` (its `## Frontend (Claude)`
   and `## UI audit`), else the user's request as the plan. Never invent a plan file.
3. The project's existing components, tokens, fonts, icons and adjacent screens.
4. API contracts proven by code or tests (in a Claude + Codex project: the last phase's Hands off).
5. `.claude/rules/frontend-ai-slop.md`, a quality bar, not permission to redesign.

## Rules
- Work locally; never deploy or push. Never fabricate paths, scripts, data, screenshots or results.
- Reuse what exists; no new library, palette or component kit unless the plan asks.
- Build only what the plan lists. A backend defect: in a Claude + Codex project it goes to Codex
  as rework, not into your diff; in a Claude-only project fix it yourself within the plan.
- Any edit after a visual check invalidates it: re-screenshot and re-check.
- App screens follow the existing components. taste-skill (design-taste-frontend), when
  installed, is only for public or marketing pages. The anti-slop rule wins over any skill.

## Steps
1. **Read.** Find the frontend root, framework, package manager and real dev/build/test commands.
   List each plan item as: requirement -> files -> visible result -> how it is checked. Open the
   target files and neighbours. If feasible, screenshot the current screens first.
2. **Build.** Implement every item in source, wired to real routes, handlers and data, with
   loading, empty, error and success states, semantic controls, keyboard use, visible focus and
   reduced motion. Make visuals look better. Get there through layout, hierarchy, spacing and
   complete states with the project's own components, never through decoration the anti-slop rule
   bans. A blocked item gets a concrete blocker; finish the rest.
3. **Remove slop.** Check the rendered result against `.claude/rules/frontend-ai-slop.md` and fix
   each hit in the screens you touched. Record any exception and its reason.
4. **Run locally.** Run lint and type-check. Run tests and build here only when no autopilot audit
   follows, since that audit runs the full suite. Start the app with its Start command on localhost.
   Capture every changed screen and state once with `node .codex/hooks/ui-capture.js` at the plan's
   viewports (375 and 1280 wide without a plan), and review the captures as CLAUDE.local.md
   Frontend describes. They cover layout, text, contrast, console errors and failed requests.
   Use Playwright MCP only for what a capture can't show: focus, keyboard use and interactions.
   Pick mcp__playwright-headed__* when the browser is headed (the plan's `- Browser:`, else
   verify.json `ui.headed`), otherwise mcp__playwright__*. Fix, then re-capture and re-check only the
   failed screens. Stop the app and delete temporary build folders after.
5. **Evidence.** Keep the captures in `.codex/verify/<slug>/ui` (`frontend-latest/ui` without a plan)
   and write `final-ui-audit.md` in the folder above it: PASS/FAIL per `## UI audit` item and per slop item,
   exceptions, URLs, commands run, then `UI AUDIT: PASS | NEEDS REWORK | BLOCKED`.
6. **Reconcile.** Check each plan item: implemented, rendered, slop-checked, verified. Then follow
   the project's workflow rules (CLAUDE.local.md): in a Claude + Codex project with a plan that ran
   `begin`, run `node .codex/autopilot.js attest <plan> ui`, then QA and audit; otherwise QA
   (/ponytail-review when installed). Commit only with approval.

## Report
```text
UI CHANGE PLAN EXECUTION: PASS | PARTIAL | BLOCKED | NOT VERIFIED
Plan source: <file or request>
Implemented plan items: <requirement -> result>
Changed files: <paths>
AI slop removed: <pattern -> fix, or none found>
Exceptions kept: <style -> reason, or none>
Routes/states checked: <localhost URLs and interactions>
Screenshots: <paths>
Checks run: <commands -> outcome>
Outstanding: <blockers or none>
```
