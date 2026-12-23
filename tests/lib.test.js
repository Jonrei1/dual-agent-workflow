"use strict";

require("./setup");
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const lib = require("../skills/dual-agent-workflow/templates/codex/hooks/workflow-lib");

test("check commands deduplicate only equivalent gates and project checks", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-checks-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const pkg = path.join(repo, "package.json");
  const scripts = { test: "tool --flag" };
  const setScripts = (value = scripts) => fs.writeFileSync(pkg, JSON.stringify({ scripts: value }));
  const bin = path.join(repo, "node_modules", ".bin", "tool");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  setScripts();
  assert.deepStrictEqual(lib.checkCommands(repo, ["npx tool --flag"]), ["npx tool --flag", "npm test"]);
  fs.writeFileSync(bin, "");

  for (const [lockfile, detected, gates] of [
    ["", "npm test", ["npx tool --flag", "npm run test", "npm run-script test"]],
    ["pnpm-lock.yaml", "pnpm test", ["pnpm exec tool --flag"]],
    ["yarn.lock", "yarn test", ["yarn tool --flag", "yarn exec tool --flag"]],
    ["bun.lock", "bun run test", ["bunx tool --flag"]],
  ]) {
    const lock = lockfile && path.join(repo, lockfile);
    if (lock) fs.writeFileSync(lock, "");
    assert.deepStrictEqual(lib.checkCommands(repo, [...gates, "other", "other"]), [detected, "other"]);
    const config = path.join(repo, ".codex", "verify.json");
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ checks: [gates[0], gates[0]] }));
    const script = lockfile === "pnpm-lock.yaml" ? "pnpm run test" : lockfile === "yarn.lock" ? "yarn run test" : detected;
    assert.deepStrictEqual(lib.checkCommands(repo, [script]), [gates[0]]);
    fs.unlinkSync(config);
    if (lockfile === "yarn.lock") {
      setScripts({ ...scripts, tool: "other" });
      assert.deepStrictEqual(lib.checkCommands(repo, gates), ["yarn tool --flag", "yarn test"]);
      setScripts();
    }
    if (lock) fs.unlinkSync(lock);
  }

  setScripts({ build: "tool build", test: "tool --flag", "test:e2e": "tool e2e" });
  assert.deepStrictEqual(lib.checkCommands(repo, ["npm run build", "npm run test:e2e"]).slice(0, 2), ["npm run build", "npm run test:e2e"]);
  setScripts();

  const distinct = ["tool --flag", "pnpm exec tool --flag", "npx tool --flag extra", "npm run test -- extra"];
  assert.deepStrictEqual(lib.checkCommands(repo, distinct), [...distinct, "npm test"]);
  for (const hook of ["pretest", "posttest"]) {
    setScripts({ ...scripts, [hook]: "echo hook" });
    assert.deepStrictEqual(lib.checkCommands(repo, ["npx tool --flag"]), ["npx tool --flag", "npm test"]);
  }
  for (const operator of ["&", "|", ";", ">", "<", "\n"]) {
    const body = `tool ${operator} other`;
    setScripts({ test: body });
    assert.deepStrictEqual(lib.checkCommands(repo, [`npx ${body}`]), [`npx ${body}`, "npm test"]);
  }
});

test("runShellAsync uppercases only the drive letter on Windows", { skip: process.platform !== "win32" }, async (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ccw-lib-")));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const lowercase = repo.replace(/^[A-Z](?=:)/, (drive) => drive.toLowerCase());
  assert.match(lowercase, /^[a-z]:/);
  const result = await lib.runShellAsync(lowercase, "node -p process.cwd()", { timeout: 5000 });
  assert.strictEqual(result.ok, true, result.output);
  assert.strictEqual(result.output, lowercase[0].toUpperCase() + lowercase.slice(1));
});

test("affected checks narrow known test runners and keep full checks when narrowing is unsafe", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-affected-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const write = (file, text) => {
    const target = path.join(repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  write("package.json", JSON.stringify({ scripts: { test: 'node --test --test-timeout=5000 "tests/*.test.js"' } }));
  write("tests/label panel.test.js", 'require("../src/greeter");');
  write("tests/other.test.js", '// src/other.js and a longer identifier: greeterTable');
  write("tests/third.test.js", '// third');
  write("tests/nested/ignored-by-script.test.js", '// src/greeter.js');
  write("tests/test_greeting.py", 'from greeter import greet');
  write("tests/test_other.py", 'from other import other');
  write("api/handler_test.go", 'package api');
  write("store/store_test.go", 'package store');
  write(".gitignore", 'ignored.test.js\n');
  write("ignored.test.js", '// src/greeter.js');

  const changed = ["src/greeter.js"];
  for (const [original, command, files, change = changed] of [
    ["npm test", 'node --test --test-timeout=5000 "tests/label panel.test.js"', ["tests/label panel.test.js"]],
    ["node --test", 'node --test "tests/label panel.test.js" tests/nested/ignored-by-script.test.js', ["tests/label panel.test.js", "tests/nested/ignored-by-script.test.js"]],
    ["npx vitest run", 'npx vitest related "tests/label panel.test.js" tests/nested/ignored-by-script.test.js --run', ["tests/label panel.test.js", "tests/nested/ignored-by-script.test.js"]],
    ["pnpm exec jest --runInBand", 'pnpm exec jest --findRelatedTests --runInBand "tests/label panel.test.js" tests/nested/ignored-by-script.test.js', ["tests/label panel.test.js", "tests/nested/ignored-by-script.test.js"]],
    ["python -m pytest -q", "python -m pytest -q tests/test_greeting.py", ["tests/test_greeting.py"]],
    ["go test -race ./...", "go test -race ./api", ["api/handler_test.go"], ["api/router.go"]],
    ["npm test", "node --test --test-timeout=5000 tests/other.test.js", ["tests/other.test.js"], ["tests/other.test.js"]],
  ]) {
    assert.deepStrictEqual(lib.affectedChecks(repo, [original], change), { commands: [command], notes: [{ original, command, files }] });
  }
  assert.deepStrictEqual(lib.affectedChecks(repo, ["npm test"], ["src/unreferenced.js"]), {
    commands: [], notes: [{ original: "npm test", command: null, files: [] }],
  });
  const full = ["npm test", "npm run lint", "npx tsc --noEmit", "npm run build", "cargo test", "node --test missing/*.test.js"];
  assert.deepStrictEqual(lib.affectedChecks(repo, full, [...changed, "src/other.js"]), { commands: full, notes: [] });
  assert.deepStrictEqual(lib.affectedChecks(repo, full, []), { commands: full, notes: [] });
  write(".codex/verify.json", '{"affected":false}');
  assert.deepStrictEqual(lib.affectedChecks(repo, full, changed), { commands: full, notes: [] });
});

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
