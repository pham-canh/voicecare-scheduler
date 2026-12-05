/* Capture store-listing screenshots from the local preview.
 *
 * Requires the harness on :5180. Outputs 560×760 @2x PNGs into assets/.
 * The dev-only mode pill and preview consent box are hidden so the captures
 * match what a user sees inside Anna.
 *
 *   node scripts/capture_screenshots.mjs
 */

import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const BASE = process.env.VOICECARE_HARNESS || "http://localhost:5180";
const PORT = 9335;
const PROFILE = "/tmp/voicecare-shot-profile";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = resolve(ROOT, "assets");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (_error) {
      /* retry */
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

mkdirSync(OUT, { recursive: true });
rmSync(PROFILE, { recursive: true, force: true });

const session = await (
  await fetch(`${BASE}/api/session/create`, { method: "POST" })
).json();
const url =
  `${BASE}/anna-apps/voicecare/dev/index.html` +
  `?wid=${session.window_uuid}&t=${session.token}&preview=1`;

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=${PORT}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

try {
  const target = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
    const pages = await res.json();
    return pages.find((page) => page.type === "page");
  }, "Chrome DevTools target");

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveWs, reject) => {
    ws.onopen = resolveWs;
    ws.onerror = reject;
  });

  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolveCall) => {
      const id = ++nextId;
      pending.set(id, resolveCall);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const reply = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (reply.result?.exceptionDetails) {
      throw new Error(JSON.stringify(reply.result.exceptionDetails));
    }
    return reply.result?.result?.value;
  };
  const activeScreen = () =>
    evaluate("document.querySelector('.screen.is-active')?.id");

  const capture = async (name) => {
    await sleep(400);
    const shot = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    });
    const path = resolve(OUT, name);
    writeFileSync(path, Buffer.from(shot.result.data, "base64"));
    console.log(`wrote ${path}`);
  };

  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: 560,
    height: 760,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await send("Page.navigate", { url });
  await waitFor(
    async () =>
      (await evaluate(
        "document.getElementById('mode-pill')?.textContent === 'Preview mode'",
      )) === true,
    "preview mode",
  );

  // Remove harness-only chrome from the captures.
  await evaluate(`(() => {
    const style = document.createElement('style');
    style.textContent = '#mode-pill{display:none!important}';
    document.head.appendChild(style);
  })()`);

  await waitFor(
    async () => (await activeScreen()) === "screen-idle",
    "idle screen",
  );
  await capture("screenshot-idle.png");

  await evaluate(`(() => {
    const input = document.getElementById('request-input');
    input.value = 'Dental tomorrow at 10 for Mary Jane';
    document.getElementById('send-btn').click();
  })()`);
  await waitFor(
    async () => (await activeScreen()) === "screen-confirm",
    "confirm screen",
  );
  await evaluate(`(() => {
    const style = document.createElement('style');
    style.textContent += '#preview-consent{display:none!important}';
    document.head.appendChild(style);
  })()`);
  await capture("screenshot-confirm.png");

  await evaluate(`(() => {
    const input = document.getElementById('consent-input');
    input.value = 'yes, please';
    document.getElementById('consent-send-btn').click();
  })()`);
  await waitFor(
    async () => (await activeScreen()) === "screen-booked",
    "booked screen",
  );
  await capture("screenshot-booked.png");

  ws.close();
} finally {
  chrome.kill("SIGKILL");
  await sleep(500);
  try {
    rmSync(PROFILE, { recursive: true, force: true });
  } catch (_error) {
    /* harmless */
  }
}
