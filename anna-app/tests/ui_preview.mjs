/* Browser smoke test for the VoiceCare SPA.
 *
 * Drives the preview backend (no Anna login, no mic) through:
 *   request -> readback -> decline -> request -> readback -> yes -> booked
 *
 * Run with the local harness up: `node --test tests/ui_preview.mjs`
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import test from "node:test";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const BASE = process.env.VOICECARE_HARNESS || "http://localhost:5180";
const PORT = 9333;
const PROFILE = "/tmp/voicecare-ui-test-profile";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 15000, label = "condition") {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}: ${last}`);
}

test("preview flow books only after yes", { skip: !existsSync(CHROME) }, async () => {
  const created = await (
    await fetch(`${BASE}/api/session/create`, { method: "POST" })
  ).json();
  const url =
    `${BASE}/anna-apps/voicecare/dev/index.html` +
    `?wid=${created.window_uuid}&t=${created.token}&preview=1`;

  rmSync(PROFILE, { recursive: true, force: true });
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
    }, 15000, "Chrome DevTools target");

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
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
      new Promise((resolve) => {
        const id = ++nextId;
        pending.set(id, resolve);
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

    await send("Page.enable");
    await send("Page.navigate", { url });
    await waitFor(
      async () => (await evaluate("document.readyState")) === "complete",
      15000,
      "page load",
    );
    await waitFor(
      async () =>
        (await evaluate(
          "document.getElementById('mode-pill')?.textContent === 'Preview mode'",
        )) === true,
      15000,
      "preview mode",
    );
    assert.equal(await activeScreen(), "screen-idle");

    const sendRequest = async (text) => {
      await evaluate(
        `(() => {
          const input = document.getElementById('request-input');
          input.value = ${JSON.stringify(text)};
          document.getElementById('send-btn').click();
        })()`,
      );
    };

    const submitRequest = async (text) => {
      await sendRequest(text);
      await waitFor(
        async () => (await activeScreen()) === "screen-confirm",
        10000,
        "confirm screen",
      );
    };

    const answerConsent = async (text) => {
      await evaluate(
        `(() => {
          const input = document.getElementById('consent-input');
          input.value = ${JSON.stringify(text)};
          document.getElementById('consent-send-btn').click();
        })()`,
      );
    };

    // 1. Decline must not book.
    await submitRequest("cardiology tomorrow at 9 for John Doe");
    const readback = await evaluate(
      "document.getElementById('confirm-patient').textContent + ' | ' + document.getElementById('confirm-when').textContent",
    );
    assert.match(readback, /John Doe/);
    await answerConsent("no");
    await waitFor(
      async () => (await activeScreen()) === "screen-error",
      10000,
      "decline error screen",
    );
    assert.match(
      await evaluate("document.getElementById('error-message').textContent"),
      /No booking was made/,
    );

    // 2. Start over, answer the missing time with a bare "10", then say yes.
    await evaluate("document.getElementById('error-home-btn').click()");
    await sendRequest("dental tomorrow for Mary Jane");
    await waitFor(
      async () => (await activeScreen()) === "screen-idle",
      10000,
      "time question",
    );
    await sendRequest("10");
    await waitFor(
      async () => (await activeScreen()) === "screen-confirm",
      10000,
      "confirm screen after time answer",
    );
    assert.match(
      await evaluate("document.getElementById('confirm-when').textContent"),
      /10:00 AM/,
    );
    await answerConsent("yes, please");
    await waitFor(
      async () => (await activeScreen()) === "screen-booked",
      10000,
      "booked screen",
    );
    const bookingId = await evaluate(
      "document.getElementById('booking-id').textContent",
    );
    assert.match(bookingId, /^VC-[A-Z0-9]{8}$/);
    assert.match(
      await evaluate("document.getElementById('ics-text').value"),
      /BEGIN:VCALENDAR/,
    );
    assert.match(
      await evaluate("document.getElementById('booked-summary').textContent"),
      /Dental & Maxillofacial with Dr\. Pham/,
    );

    // 3. Missing name: a bare "John Doe" fills it, and declining still books nothing.
    await evaluate("document.getElementById('another-btn').click()");
    await sendRequest("cardiology tomorrow at 9");
    await waitFor(
      async () => (await activeScreen()) === "screen-idle",
      10000,
      "name question",
    );
    await sendRequest("John Doe");
    await waitFor(
      async () => (await activeScreen()) === "screen-confirm",
      10000,
      "confirm screen after name answer",
    );
    assert.equal(
      await evaluate("document.getElementById('confirm-patient').textContent"),
      "John Doe",
    );
    assert.match(
      await evaluate("document.getElementById('confirm-when').textContent"),
      /9:00 AM/,
    );
    await answerConsent("no");
    await waitFor(
      async () => (await activeScreen()) === "screen-error",
      10000,
      "decline after slot filling",
    );
    assert.match(
      await evaluate("document.getElementById('error-message').textContent"),
      /No booking was made/,
    );

    ws.close();
  } finally {
    chrome.kill("SIGKILL");
    await sleep(500);
    try {
      rmSync(PROFILE, { recursive: true, force: true });
    } catch (_error) {
      /* Chrome may still be flushing its profile; harmless for the test. */
    }
  }
});
