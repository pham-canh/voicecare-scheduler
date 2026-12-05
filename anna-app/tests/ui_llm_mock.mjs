/* Live-mode smoke test for the LLM extraction path.
 *
 * Starts from the harness host page (not ?preview=1), so the SPA performs the
 * real host handshake and calls anna.llm.complete. The harness serves a canned
 * completion from tests/llm-fixtures.jsonl; the regex parser alone cannot turn
 * "tomorrow morning" into 09:00, so reaching the confirm screen proves the LLM
 * result was parsed and merged.
 *
 * Start the harness first:
 *   anna-app dev --mock-llm tests/llm-fixtures.jsonl --slug voicecare --port 5190
 * Then:
 *   node --test tests/ui_llm_mock.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import test from "node:test";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const BASE = process.env.VOICECARE_LLM_HARNESS || "http://localhost:5190";
const PORT = 9334;
const PROFILE = "/tmp/voicecare-llm-test-profile";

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

test(
  "LLM extraction reaches readback in live mode",
  { skip: !existsSync(CHROME) },
  async () => {
    const health = await fetch(`${BASE}/`).catch(() => null);
    assert.ok(health && health.ok, `harness not reachable at ${BASE}`);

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

      const evaluateIn = async (contextId, expression) => {
        const params = {
          expression,
          returnByValue: true,
          awaitPromise: true,
        };
        if (contextId) params.contextId = contextId;
        const reply = await send("Runtime.evaluate", params);
        if (reply.result?.exceptionDetails) {
          throw new Error(JSON.stringify(reply.result.exceptionDetails));
        }
        return reply.result?.result?.value;
      };

      await send("Page.enable");
      await send("Page.navigate", { url: `${BASE}/` });
      await waitFor(
        async () => (await evaluateIn(null, "document.readyState")) === "complete",
        15000,
        "host page load",
      );

      const frame = await waitFor(async () => {
        const tree = await send("Page.getFrameTree");
        return tree.result?.frameTree?.childFrames?.[0]?.frame;
      }, 15000, "app iframe");

      const world = await send("Page.createIsolatedWorld", {
        frameId: frame.id,
        worldName: "voicecare-llm-test",
      });
      const contextId = world.result?.executionContextId;
      assert.ok(contextId, "iframe execution context");

      await waitFor(
        async () =>
          (await evaluateIn(
            contextId,
            "document.getElementById('mode-pill')?.textContent",
          )) === "Live",
        20000,
        "live host handshake",
      );

      await evaluateIn(
        contextId,
        `(() => {
          const input = document.getElementById('request-input');
          input.value = "heart check tomorrow morning for John Doe";
          document.getElementById('send-btn').click();
        })()`,
      );

      await waitFor(
        async () =>
          (await evaluateIn(
            contextId,
            "document.querySelector('.screen.is-active')?.id",
          )) === "screen-confirm",
        20000,
        "confirm screen after LLM extraction",
      );

      assert.match(
        await evaluateIn(
          contextId,
          "document.getElementById('confirm-when').textContent",
        ),
        /9:00 AM/,
      );
      assert.equal(
        await evaluateIn(
          contextId,
          "document.getElementById('confirm-patient').textContent",
        ),
        "John Doe",
      );
      assert.match(
        await evaluateIn(
          contextId,
          "document.getElementById('confirm-specialty').textContent",
        ),
        /Cardiology/,
      );

      await evaluateIn(
        contextId,
        "document.getElementById('cancel-btn').click()",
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
  },
);
