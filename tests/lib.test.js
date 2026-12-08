"use strict";

require("./setup");
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const lib = require("../skills/dual-agent-workflow/templates/codex/hooks/workflow-lib");

test("baseline comparisons ignore new passing tests and summaries but keep new failures", () => {
  const knownFailure = "✖ existing failure (3ms)\nTypeError: existing error";
  const baseline = { commands: { "npm test": { ok: false, lines: lib.diagnosticLines(knownFailure) } } };
  const output = `${knownFailure}\n${[
    "\u001b[32m✔ new passing test (1ms)\u001b[0m",
    "✓ another passing test", "PASS tests/new.test.js", "ℹ pass 3", "ℹ fail 1",
    "# Subtest: new TAP test", "ok 2 - new TAP test", "  ---", "  duration_ms: 1.2", "  ...",
    "1..3", "# tests 3", "# pass 2", "# fail 1",
  ].join("\n")}`;
  assert.deepStrictEqual(lib.classifyFailure(baseline, "npm test", output), { preexisting: true, newLines: [], known: true });

  const failures = ["✖ new failure (1ms)", "not ok 3 - new TAP failure", "# Error: new TAP assertion"];
  assert.deepStrictEqual(lib.classifyFailure(baseline, "npm test", `${output}\n${failures.join("\n")}`), {
    preexisting: false, newLines: failures, known: true,
  });
});

// A NUL byte in an argument makes spawn throw synchronously, before any timer exists. That path
// used to reach clearTimeout(timer) inside the temporal dead zone and reject the promise.
test("runClaudeAsync resolves with the error when spawn throws synchronously", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-lib-"));
  const result = await lib.runClaudeAsync(repo, { name: "alignment", task: "t", prompt: "a\0b", model: "sonnet", effort: "low", allowed: ["Read"], timeout: 1000 });
  assert.ok(result.error, "the spawn error is returned");
  assert.strictEqual(result.status, null);
});

test("runShellAsync resolves { ok: false } when spawn throws synchronously", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-lib-"));
  const result = await lib.runShellAsync(repo, "echo a\0b", { timeout: 1000 });
  assert.strictEqual(result.ok, false);
  assert.ok(result.status);
});
