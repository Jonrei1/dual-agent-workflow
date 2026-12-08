"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { resolvePlaywright, textHash } = require("./workflow-lib");

const usage = "Usage: node .codex/hooks/ui-capture.js --url <url> [--url ...] --viewports 375,1280 --out <dir> [--headed]";

function parseArgs(args) {
  const urls = new Set();
  let widths;
  let out;
  let headed = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--headed") {
      headed = true;
      continue;
    }
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error(`Expected a value after ${flag}.`);
    if (flag === "--url") {
      const url = new URL(value);
      if (!["http:", "https:", "file:"].includes(url.protocol)) throw new Error("Use an HTTP, HTTPS, or file URL.");
      urls.add(url.href);
    } else if (flag === "--viewports" && /^\d+(,\d+)*$/.test(value)) {
      widths = [...new Set(value.split(",").map(Number))];
    } else if (flag === "--out") {
      out = value;
    } else {
      throw new Error(`Invalid option or value for ${flag}.`);
    }
  }
  if (!urls.size || !out || !widths?.every((width) => Number.isSafeInteger(width) && width > 0)) throw new Error(usage);
  return { urls, widths, out, headed };
}

function screenName(href) {
  const url = new URL(href);
  const route = url.protocol === "file:" ? path.posix.parse(url.pathname).name : url.pathname;
  const name = route.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 70) || "home";
  return `${name}-${textHash(href).slice(0, 10)}`;
}

// Runs inside Chromium, where measurement uses the rendered DOM and computed CSS.
function inspectPage() {
  const findings = { overlap: [], scrollbars: [], contrast: [], unreadableText: [], glow: [], solidBars: [] };
  const root = document.scrollingElement || document.documentElement;
  const viewport = { width: document.documentElement.clientWidth, height: window.innerHeight };
  const colorTokens = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^)]*\)|#[\da-f]{3,8}\b/gi;
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const colors = new Map();
  const white = [1, 1, 1, 1];

  function color(value) {
    if (colors.has(value)) return colors.get(value);
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    const rgba = Array.from(context.getImageData(0, 0, 1, 1).data, (channel) => channel / 255);
    colors.set(value, rgba);
    return rgba;
  }

  function saturated(value, glow = false) {
    const [r, g, b, alpha] = color(value);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const lightness = (max + min) / 2;
    if (!alpha || max === min || (glow && (lightness < 0.45 || lightness > 0.70))) return false;
    return (max - min) / (1 - Math.abs(2 * lightness - 1)) >= 0.8;
  }

  function luminance(rgb) {
    const [r, g, b] = rgb.slice(0, 3).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function background(element) {
    for (let node = element; node; node = node.parentElement) {
      const rgba = color(getComputedStyle(node).backgroundColor);
      if (rgba[3] === 1) return rgba;
    }
    return white;
  }

  function selector(element) {
    const parts = [];
    for (let node = element; node; node = node.parentElement) {
      if (node.id) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      const tag = CSS.escape(node.localName);
      let index = 1;
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        if (sibling.localName === node.localName) index += 1;
      }
      parts.unshift(node.parentElement ? `${tag}:nth-of-type(${index})` : tag);
    }
    return parts.join(" > ");
  }

  function record(kind, element, details) {
    findings[kind].push({ element: selector(element), ...details });
  }

  const textBoxes = [];
  for (const element of document.querySelectorAll("*")) {
    const box = element.getBoundingClientRect();
    if (!box.width || !box.height || !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const style = getComputedStyle(element);
    const text = [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
    const textControl = element.matches("textarea, input:not([type=hidden]):not([type=checkbox]):not([type=radio])")
      && (element.value || element.placeholder);
    if ((text || textControl) && box.width > 1 && box.height > 1) {
      textBoxes.push({ element, box });
      const fontSize = Number.parseFloat(style.fontSize);
      const foreground = color(style.color);
      if (foreground[3] > 0) {
        const bg = background(element);
        const blended = bg.map((channel, index) => channel * (1 - foreground[3]) + foreground[index] * foreground[3]);
        const light = luminance(blended);
        const dark = luminance(bg);
        const ratio = (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05);
        const minimum = fontSize >= 24 || (fontSize >= 14 * 4 / 3 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
        if (ratio < minimum) record("contrast", element, { ratio: Number(ratio.toFixed(3)), minimum, color: style.color });
      }
      const clipped = ["hidden", "clip"].includes(style.overflowX) && element.scrollWidth > element.clientWidth && style.textOverflow !== "ellipsis";
      if (fontSize < 12 || clipped) record("unreadableText", element, { fontSize, clipped });
    }

    const horizontal = ["auto", "scroll"].includes(style.overflowX) && element.scrollWidth > element.clientWidth + 1;
    const vertical = ["auto", "scroll"].includes(style.overflowY) && element.scrollHeight > element.clientHeight + 1;
    if (element !== root && (horizontal || vertical)) record("scrollbars", element, { horizontal, vertical });

    for (const property of ["textShadow", "boxShadow"]) {
      for (const shadow of style[property].split(/,(?![^()]*\))/)) {
        const tokens = shadow.match(colorTokens) || [];
        const lengths = shadow.replace(colorTokens, "").match(/-?\d+(?:\.\d+)?px/g) || [];
        const blur = Number.parseFloat(lengths[2]);
        if (blur >= 8 && tokens.some((token) => saturated(token, true))) record("glow", element, { property, value: shadow.trim() });
      }
    }
    const image = style.backgroundImage;
    if (/gradient\(/.test(image) && (image.match(colorTokens) || []).some((token) => saturated(token))) {
      record("glow", element, { property: "backgroundImage", value: image });
    }

    const bar = (box.height <= 4 && box.width >= viewport.width * 0.4) || (box.width <= 4 && box.height >= viewport.height * 0.4);
    if (bar && !element.textContent.trim() && !element.matches("progress, meter, [role=progressbar], [role=slider]")) {
      const border = ["Top", "Right", "Bottom", "Left"].some((side) => style[`border${side}Style`] === "solid"
        && Number.parseFloat(style[`border${side}Width`]) > 0 && saturated(style[`border${side}Color`]));
      const fill = image === "none" && saturated(style.backgroundColor);
      if (fill || border) record("solidBars", element, { width: box.width, height: box.height, fill, border });
    }
  }
  if (root.scrollWidth > viewport.width + 1) record("scrollbars", root, { horizontal: true, page: true, scrollWidth: root.scrollWidth });

  textBoxes.sort((a, b) => a.box.top - b.box.top);
  for (let i = 0; i < textBoxes.length; i += 1) {
    const a = textBoxes[i];
    for (let j = i + 1; j < textBoxes.length; j += 1) {
      const b = textBoxes[j];
      if (b.box.top >= a.box.bottom - 4) break;
      const width = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const height = Math.min(a.box.bottom, b.box.bottom) - b.box.top;
      if (width > 4 && height > 4 && !a.element.contains(b.element) && !b.element.contains(a.element)) {
        record("overlap", a.element, { with: selector(b.element), width, height });
      }
    }
  }
  return findings;
}

async function capture(browser, url, viewport, file) {
  const page = await browser.newPage({ viewport });
  const consoleErrors = [];
  const failedRequests = [];
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  page.on("requestfailed", (request) => failedRequests.push({ url: request.url(), error: request.failure()?.errorText }));
  page.on("response", (response) => {
    if (response.status() >= 400) failedRequests.push({ url: response.url(), status: response.status() });
  });
  try {
    await page.goto(url, { waitUntil: "load" });
    await page.screenshot({ path: `${file}.png`, fullPage: true, animations: "disabled" });
    const findings = { ...await page.evaluate(inspectPage), consoleErrors, failedRequests };
    fs.writeFileSync(`${file}.json`, JSON.stringify({ url, viewport, findings }, null, 2) + "\n");
    return Object.values(findings).reduce((count, items) => count + items.length, 0);
  } finally {
    await page.close();
  }
}

async function main() {
  const { urls, widths, out, headed } = parseArgs(process.argv.slice(2));
  let installed;
  let chromium;
  try {
    const globalRoot = execSync("npm root -g", { encoding: "utf8", windowsHide: true, timeout: 10000 }).trim();
    installed = resolvePlaywright(globalRoot);
    if (!fs.existsSync(installed.browser)) throw new Error("The matching Chromium executable is missing.");
    ({ chromium } = createRequire(installed.cli)("playwright"));
  } catch (error) {
    console.error(`Playwright capture requires the global @playwright/mcp package and its matching Chromium. Run workflow setup with Playwright enabled. ${error.message}`);
    return 2;
  }
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ headless: !headed, executablePath: installed.browser });
  try {
    for (const url of urls) {
      const name = screenName(url);
      const summary = [];
      for (const width of widths) {
        const count = await capture(browser, url, { width, height: 900 }, path.join(out, `${name}-${width}`));
        summary.push(`${width}px: ${count} finding(s)`);
      }
      console.log(`${name} | ${summary.join(", ")}`);
    }
  } finally {
    await browser.close();
  }
  return 0;
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
  console.error(`UI capture failed: ${error.message}`);
  process.exitCode = 1;
});
