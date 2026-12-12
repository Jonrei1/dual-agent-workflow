"use strict";

require("./setup");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execSync, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { setupPlaywright, resolveInstallation } = require("../skills/dual-agent-workflow/scripts/playwright");
const uiCapture = path.join(__dirname, "..", "skills", "dual-agent-workflow", "templates", "codex", "hooks", "ui-capture.js");

function fixture(options = {}) {
  const calls = [];
  const records = [];
  const prompts = [];
  const installation = {
    version: "test-version",
    server: "C:/Tool Folder/mcp/cli.js",
    cli: "C:/Tool Folder/mcp/node_modules/playwright/cli.js",
    browser: "C:/Browser Cache/chromium/chrome.exe",
  };
  let packageReady = Boolean(options.packageReady);
  let browserReady = Boolean(options.browserReady);
  const registered = new Set(options.registered || []);
  const env = {
    dryRun: Boolean(options.dryRun),
    has: (command) => !(options.missingClients || []).includes(command),
    exists: (file) => file === installation.browser && browserReady,
    resolve: () => {
      if (!packageReady) throw new Error("package missing");
      return installation;
    },
    confirm: async (question) => {
      prompts.push(question);
      return options.approved !== false;
    },
    record: (step, ok, note) => records.push({ step, ok, note }),
    run: (command, args, settings = {}) => {
      calls.push({ command, args, settings });
      if (args[0] === "root") return { status: options.rootFails ? 1 : 0, stdout: "C:/Tool Folder\n" };
      if (args[1] === "get") return { status: registered.has(args[2]) ? 0 : 1 };
      if (command === "npm") {
        packageReady = !options.packageFails;
        return { status: packageReady ? 0 : 1 };
      }
      if (command === process.execPath) {
        browserReady = !options.browserFails;
        return { status: browserReady ? 0 : 1 };
      }
      if (args[1] === "add") {
        const name = command === "claude" ? args[4] : args[2];
        if (name === options.registrationFails) return { status: 1 };
        registered.add(name);
        return { status: 0 };
      }
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    },
  };
  return { env, calls, records, prompts, installation };
}

const registrations = (f) => f.calls.filter((call) => call.command === "claude" && call.args[1] === "add");

test("only Claude gets Playwright, since Claude does the UI audits", async () => {
  const f = fixture();
  await setupPlaywright(f.env);
  const writes = f.calls.filter((call) => call.args[0] !== "root" && call.args[1] !== "get");
  assert.deepEqual(writes.map((call) => call.command), ["npm", process.execPath, "claude", "claude"]);
  assert.ok(!f.calls.some((call) => call.command === "codex"));
  assert.ok(f.records.every((record) => record.ok === true));
});

test("a Codex-only project registers both servers for Codex instead", async () => {
  const f = fixture();
  await setupPlaywright({ ...f.env, client: "codex" });
  const adds = f.calls.filter((call) => call.args[1] === "add");
  assert.deepEqual(adds.map((call) => [call.command, ...call.args.slice(0, 4)]), [["codex", "mcp", "add", "playwright", "--"], ["codex", "mcp", "add", "playwright-headed", "--"]]);
  assert.ok(adds[0].args.includes("--headless") && !adds[1].args.includes("--headless"));
  assert.ok(!f.calls.some((call) => call.command === "claude"));
  assert.ok(f.records.some((record) => record.step === "Playwright headed (codex)" && record.ok === true));
});

test("first setup installs the server and matching browser, then registers a headless and a headed server", async () => {
  const f = fixture();
  await setupPlaywright(f.env);
  const writes = f.calls.filter((call) => call.args[0] !== "root" && call.args[1] !== "get");
  assert.deepEqual(writes[0].args, ["install", "-g", "@playwright/mcp"]);
  assert.deepEqual(writes[1].args, [f.installation.cli, "install", "chromium"]);
  const [headless, headed] = registrations(f);
  assert.deepEqual(headless.args.slice(0, 6), ["mcp", "add", "--scope", "user", "playwright", "--"]);
  assert.deepEqual(headless.args.slice(-6), [process.execPath, f.installation.server, "--executable-path", f.installation.browser, "--headless", "--isolated"]);
  assert.deepEqual(headed.args.slice(0, 6), ["mcp", "add", "--scope", "user", "playwright-headed", "--"]);
  assert.deepEqual(headed.args.slice(-5), [process.execPath, f.installation.server, "--executable-path", f.installation.browser, "--isolated"]);
  assert.ok(!headed.args.includes("--headless"), "the headed server opens a visible window");
  assert.equal(f.prompts.length, 1);
  assert.ok(f.records.every((record) => record.ok === true));
});

test("repeat setup reuses packages and browser and preserves registrations without prompting", async () => {
  const f = fixture();
  await setupPlaywright(f.env);
  f.calls.length = 0;
  f.prompts.length = 0;
  await setupPlaywright(f.env);
  assert.deepEqual(f.calls.map((call) => call.args[0]), ["root", "mcp", "mcp"]);
  assert.deepEqual(f.calls.map((call) => call.args[2]), [undefined, "playwright", "playwright-headed"]);
  assert.equal(f.prompts.length, 0);
});

test("an existing registration is kept and only the missing server is added", async () => {
  const f = fixture({ packageReady: true, browserReady: true, registered: ["playwright"] });
  await setupPlaywright(f.env);
  assert.deepEqual(registrations(f).map((call) => call.args[4]), ["playwright-headed"]);
  assert.ok(f.records.some((record) => record.step === "Playwright (claude)" && /kept/.test(record.note)));
});

test("dry run performs no commands, prompts or configuration writes", async () => {
  const f = fixture({ dryRun: true });
  await setupPlaywright(f.env);
  assert.equal(f.calls.length, 0);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.records[0].ok, null);
});

test("declined setup reports incomplete work without mutating machine configuration", async () => {
  const f = fixture({ approved: false });
  await setupPlaywright(f.env);
  assert.ok(f.calls.every((call) => call.args[0] === "root" || call.args[1] === "get"));
  assert.ok(f.records.some((record) => record.ok === false));
});

test("download failure prevents registrations that point to a missing browser", async () => {
  const f = fixture({ browserFails: true });
  await setupPlaywright(f.env);
  assert.equal(f.calls.filter((call) => call.args[1] === "add").length, 0);
  assert.ok(f.records.some((record) => record.step === "Playwright Chromium" && record.ok === false));
});

test("package failure prevents browser download and MCP registration", async () => {
  const f = fixture({ packageFails: true });
  await setupPlaywright(f.env);
  assert.equal(f.calls.filter((call) => call.command === process.execPath || call.args[1] === "add").length, 0);
  assert.ok(f.records.some((record) => record.step === "Playwright MCP" && record.ok === false));
});

test("one registration failure is reported without preventing the other server", async () => {
  const f = fixture({ registrationFails: "playwright" });
  await setupPlaywright(f.env);
  assert.ok(f.records.some((record) => record.step === "Playwright (claude)" && record.ok === false));
  assert.ok(f.records.some((record) => record.step === "Playwright headed (claude)" && record.ok === true));
});

test("a missing Claude CLI is reported and nothing is registered", async () => {
  const f = fixture({ missingClients: ["claude"] });
  await setupPlaywright(f.env);
  assert.ok(f.calls.every((call) => call.command !== "claude"));
  assert.ok(f.records.some((record) => record.step === "Playwright (claude)" && record.ok === false));
});

test("npm root failure produces an actionable failure and makes no installations", async () => {
  const f = fixture({ rootFails: true });
  await setupPlaywright(f.env);
  assert.equal(f.calls.length, 1);
  assert.equal(f.records[0].ok, false);
});

test("resolution uses the MCP dependency rather than another global Playwright version", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-playwright-test-"));
  try {
    const mcp = path.join(root, "@playwright", "mcp");
    const dependency = path.join(mcp, "node_modules", "playwright");
    fs.mkdirSync(dependency, { recursive: true });
    fs.writeFileSync(path.join(mcp, "package.json"), JSON.stringify({ version: "fixture", bin: { "playwright-mcp": "cli.js" } }));
    fs.writeFileSync(path.join(dependency, "package.json"), JSON.stringify({ main: "index.js" }));
    fs.writeFileSync(path.join(dependency, "index.js"), 'module.exports = { chromium: { executablePath: () => "matching-browser" } };');
    const installed = resolveInstallation(root);
    assert.equal(installed.cli, path.join(dependency, "cli.js"));
    assert.equal(installed.server, path.join(mcp, "cli.js"));
    assert.equal(installed.browser, "matching-browser");
  } finally {
    // Only this test's newly created directory is removed.
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ui-capture reports missing Playwright with exit 2", () => {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-no-playwright-"));
  const result = spawnSync(process.execPath, [uiCapture, "--url", "http://localhost/", "--viewports", "375", "--out", prefix], {
    encoding: "utf8",
    env: { ...process.env, npm_config_prefix: prefix },
  });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /requires the global @playwright\/mcp package and its matching Chromium/);
});

test("ui-capture writes full-page screenshots and per-screen findings for local fixtures", (t) => {
  let installed;
  try {
    installed = resolveInstallation(execSync("npm root -g", { encoding: "utf8", windowsHide: true, timeout: 10000 }).trim());
  } catch {
    return t.skip("The global Playwright MCP package is unavailable");
  }
  if (!fs.existsSync(installed.browser)) return t.skip("Matching Chromium is unavailable");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-ui-capture-"));
  const clean = path.join(dir, "clean.html");
  const defects = path.join(dir, "defects.html");
  const out = path.join(dir, "captures");
  fs.writeFileSync(clean, `<!doctype html><meta charset=utf-8><title>Clean</title>
<main>
  <div>SETTINGS</div><h1>Account</h1>
  <p>Update your profile 🎨 to personalize your account.</p>
  <div role=tablist><div role=tab aria-selected=true style="padding: 8px; border-bottom: 4px solid #c06">Profile</div></div>
  <hr>
  <label>Display name <input style="height: 28px; border: 1px solid #444; border-left: 3px solid #c06"></label>
  <button>About © ® ™ 1️⃣</button>
  <div style="padding: 8px; border: 3px solid #c06">Uniform border</div>
</main>`);
  fs.writeFileSync(defects, `<!doctype html><meta charset=utf-8><title>Defects</title>
<style>
body { margin: 0; min-height: 1100px; padding-top: 70px; color: #000; background: #fff }
p { margin: 0 }
#first, #second { position: absolute; width: 110px; height: 30px }
#first { top: 10px; left: 10px }
#second { top: 15px; left: 20px }
#scroller { overflow: auto; width: 150px; height: 30px }
#scroller > div { height: 90px }
#faint { color: #aaa }
#tiny { font-size: 10px }
#clipped { width: 50px; white-space: nowrap; overflow: hidden }
#glow { text-shadow: 0 0 12px #ff0099 }
#gradient { height: 30px; background: linear-gradient(#ff0099, #ff6600) }
#bar { width: 80vw; height: 3px; background: #ff0099 }
#wide { width: calc(100vw + 20px); height: 10px }
#stripe { padding: 8px; border-left: 4px solid #ff0099; border-radius: 8px }
#corner-stripe { padding: 8px; border-top: 3px solid #ff0099; border-left: 3px solid #ff0099 }
#inset-stripe { padding: 8px; box-shadow: inset -4px 0 0 #ff0099 }
#outer, #inner { padding: 8px; border: 1px solid #444; border-radius: 8px; background: #fff }
#eyebrow-two { text-transform: uppercase }
</style>
<p id=first>Overlap first</p><p id=second>Overlap second</p>
<div id=scroller><div>Nested scroll</div></div>
<p id=faint>Low contrast text</p><p id=tiny>Tiny text</p>
<p id=clipped>Clipped text without an ellipsis</p><p id=glow>Neon glow</p>
<div id=gradient></div><div id=bar></div><div id=wide></div>
<div id=stripe>Decorative border</div>
<div id=corner-stripe>Decorative corner border</div>
<div id=inset-stripe>Decorative inset shadow</div>
<button id=emoji>🚀 Launch</button>
<div id=outer><div><div id=inner>Nested card</div></div></div>
<div id=eyebrow-one>YOUR ACCOUNT</div><h2>Profile</h2>
<div id=eyebrow-two>your preferences</div><h2>Notifications</h2>
<img src=missing.png alt="" width=20 height=20>
<script>console.error("fixture console error")</script>`);
  const result = spawnSync(process.execPath, [uiCapture, "--url", pathToFileURL(defects).href, "--url", pathToFileURL(clean).href,
    "--viewports", "375,1280", "--out", out], { encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.trim().split(/\r?\n/).length, 2);
  const reports = fs.readdirSync(out).filter((file) => file.endsWith(".json"));
  assert.equal(reports.length, 4);
  for (const report of reports) {
    const png = fs.readFileSync(path.join(out, report.replace(/\.json$/, ".png")));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const { url, viewport, findings } = JSON.parse(fs.readFileSync(path.join(out, report), "utf8"));
    assert.match(report, new RegExp(`-${viewport.width}\\.json$`));
    if (url === pathToFileURL(clean).href) {
      assert.equal(png.readUInt32BE(16), viewport.width);
      assert.deepEqual(Object.values(findings).flat(), []);
      continue;
    }
    assert.equal(url, pathToFileURL(defects).href);
    assert.equal(png.readUInt32BE(16), viewport.width + 20, "full-page width includes the horizontal overflow");
    assert.ok(png.readUInt32BE(20) >= 1100, "full-page height");
    assert.ok(findings.overlap.some((item) => item.element === "#first" && item.with === "#second"));
    assert.ok(findings.scrollbars.some((item) => item.element === "#scroller" && item.vertical));
    assert.ok(findings.scrollbars.some((item) => item.page && item.horizontal));
    assert.ok(findings.contrast.some((item) => item.element === "#faint" && item.ratio < item.minimum));
    assert.ok(findings.unreadableText.some((item) => item.element === "#tiny" && item.fontSize === 10));
    assert.ok(findings.unreadableText.some((item) => item.element === "#clipped" && item.clipped));
    assert.ok(findings.glow.some((item) => item.element === "#glow" && item.property === "textShadow"));
    assert.ok(findings.glow.some((item) => item.element === "#gradient" && item.property === "backgroundImage"));
    assert.ok(findings.solidBars.some((item) => item.element === "#bar"));
    assert.deepEqual(findings.accentBorders, [
      { element: "#stripe", sides: ["Left"], width: 4, color: "rgb(255, 0, 153)" },
      { element: "#corner-stripe", sides: ["Top", "Left"], width: 3, color: "rgb(255, 0, 153)" },
      { element: "#inset-stripe", sides: ["Right"], width: 4, color: "rgb(255, 0, 153)" },
    ]);
    assert.deepEqual(findings.emojiIcons, [{ element: "#emoji", emoji: "🚀" }]);
    assert.deepEqual(findings.nestedCards, [{ element: "#inner", ancestor: "#outer" }]);
    assert.deepEqual(findings.eyebrows.map((item) => item.element), ["#eyebrow-one", "#eyebrow-two"]);
    assert.ok(findings.consoleErrors.includes("fixture console error"));
    assert.ok(findings.failedRequests.some((item) => item.url.endsWith("/missing.png")));
  }
});
