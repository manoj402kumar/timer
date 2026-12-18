import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DURATION_MS, createRedisTimerStore, createTimerStore } from "../timer-state.mjs";
import { createTimerServer } from "../server.mjs";
import { handleTimerApi } from "../lib/vercel-handler.mjs";
import stateHandler from "../api/state.js";
import toggleHandler from "../api/toggle.js";
import resetHandler from "../api/reset.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("createTimerStore starts at 25h, toggles, pauses, finishes, and resets", () => {
  let now = 1_000;
  const store = createTimerStore({ durationMs: DURATION_MS, now: () => now });
  const events = [];
  const unsubscribe = store.subscribe((snap) => events.push(snap));

  const initial = store.getSnapshot();
  assert.equal(initial.running, false);
  assert.equal(initial.remainingMs, 25 * 60 * 60 * 1000);

  // Start
  const started = store.toggle();
  assert.equal(started.running, true);
  assert.equal(started.remainingMs, DURATION_MS);

  // 1.5s elapses while running
  now += 1_500;
  assert.equal(store.getSnapshot().remainingMs, DURATION_MS - 1_500);

  // Pause preserves remaining time
  const paused = store.toggle();
  assert.equal(paused.running, false);
  assert.equal(paused.remainingMs, DURATION_MS - 1_500);

  // Advancing time while paused does not reduce remaining time
  now += 60_000;
  assert.equal(store.getSnapshot().remainingMs, DURATION_MS - 1_500);

  // Resume and run to completion
  store.toggle();
  now += DURATION_MS;
  const finished = store.getSnapshot();
  assert.equal(finished.running, false);
  assert.equal(finished.remainingMs, 0);

  // Toggle at 0 does not restart until reset
  const stillZero = store.toggle();
  assert.equal(stillZero.running, false);
  assert.equal(stillZero.remainingMs, 0);

  // Reset restores 25h
  const reset = store.reset();
  assert.equal(reset.running, false);
  assert.equal(reset.remainingMs, DURATION_MS);
  assert.ok(events.length >= 4);

  unsubscribe();
  store.dispose();
});

test("server serves user/admin pages and syncs state over SSE", async (t) => {
  const { server, close } = createTimerServer();
  t.after(() => close());

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // User page has plain display + Full Screen button (no Start/Pause/Reset)
  const userRes = await fetch(`${baseUrl}/`);
  assert.equal(userRes.status, 200);
  const userHtml = await userRes.text();
  assert.match(userHtml, /id="display"/);
  assert.match(userHtml, /id="fullscreenBtn"/);
  assert.doesNotMatch(userHtml, /id="startPauseBtn"/);
  assert.doesNotMatch(userHtml, /id="resetBtn"/);

  // Admin page has display + start/pause + reset + fullscreen + confirmation dialog
  const adminRes = await fetch(`${baseUrl}/admin`);
  assert.equal(adminRes.status, 200);
  const adminHtml = await adminRes.text();
  assert.match(adminHtml, /id="display"/);
  assert.match(adminHtml, /id="startPauseBtn"/);
  assert.match(adminHtml, /id="resetBtn"/);
  assert.match(adminHtml, /id="fullscreenBtn"/);
  assert.match(adminHtml, /id="resetConfirmDialog"/);
  assert.match(adminHtml, /id="confirmResetBtn"/);
  assert.match(adminHtml, /id="cancelResetBtn"/);

  // Assets
  const cssRes = await fetch(`${baseUrl}/styles.css`);
  assert.equal(cssRes.status, 200);
  assert.match(await cssRes.text(), /background-color: #0e0e10;/);

  const jsRes = await fetch(`${baseUrl}/timer-client.js`);
  assert.equal(jsRes.status, 200);
  assert.match(await jsRes.text(), /EventSource\("\/api\/events"\)/);

  // Connect SSE listener and collect 3 state events: initial, toggle-start, reset
  const receivedEvents = [];
  const sseReq = http.get(`${baseUrl}/api/events`);
  t.after(() => sseReq.destroy());

  await new Promise((resolve, reject) => {
    let buffer = "";
    sseReq.on("error", reject);
    sseReq.on("response", (res) => {
      assert.equal(res.statusCode, 200);
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
          if (dataLine) {
            receivedEvents.push(JSON.parse(dataLine.slice(6)));
          }
        }
        if (receivedEvents.length === 1) {
          // Admin starts timer after initial SSE snapshot arrives
          fetch(`${baseUrl}/api/toggle`, { method: "POST" }).catch(reject);
        } else if (receivedEvents.length === 2) {
          // Admin resets timer after start event arrives
          fetch(`${baseUrl}/api/reset`, { method: "POST" }).catch(reject);
        } else if (receivedEvents.length >= 3) {
          resolve();
        }
      });
    });
  });

  assert.equal(receivedEvents[0].running, false);
  assert.equal(receivedEvents[0].remainingMs, DURATION_MS);
  assert.equal(receivedEvents[1].running, true);
  assert.equal(receivedEvents[2].running, false);
  assert.equal(receivedEvents[2].remainingMs, DURATION_MS);

  // 404 check
  const notFound = await fetch(`${baseUrl}/missing`);
  assert.equal(notFound.status, 404);
});

test("timer-client.js supports user (display only) and admin (controls + fullscreen) modes", async () => {
  const clientCode = await fs.readFile(
    path.join(__dirname, "..", "public", "timer-client.js"),
    "utf8"
  );

  function makeElement(initialText = "") {
    return {
      textContent: initialText,
      disabled: false,
      hidden: false,
      dataset: {},
      attrs: {},
      listeners: {},
      addEventListener(ev, fn) {
        this.listeners[ev] = fn;
      },
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
    };
  }

  async function bootClient({ includeAdminButtons, includeFullscreenButton }) {
    let now = 50_000;
    let nextId = 1;
    const intervals = new Map();
    const docListeners = {};
    const sseListeners = {};
    const postedEndpoints = [];

    const elements = {
      display: makeElement("25:00:00"),
    };
    if (includeFullscreenButton) {
      elements.fullscreenBtn = makeElement("Full Screen");
    }
    if (includeAdminButtons) {
      elements.startPauseBtn = makeElement("Start");
      elements.resetBtn = makeElement("Reset");
      elements.resetConfirmDialog = {
        ...makeElement(""),
        open: false,
        showModal() {
          this.open = true;
        },
        close() {
          this.open = false;
        },
      };
      elements.confirmResetBtn = makeElement("Yes, Reset");
      elements.cancelResetBtn = makeElement("Cancel");
    }

    const doc = {
      fullscreenEnabled: true,
      fullscreenElement: null,
      documentElement: {
        async requestFullscreen() {
          doc.fullscreenElement = doc.documentElement;
          docListeners.fullscreenchange?.();
        },
      },
      async exitFullscreen() {
        doc.fullscreenElement = null;
        docListeners.fullscreenchange?.();
      },
      getElementById: (id) => elements[id] ?? null,
      addEventListener: (ev, fn) => {
        docListeners[ev] = fn;
      },
    };

    class FakeEventSource {
      addEventListener(ev, fn) {
        sseListeners[ev] = fn;
      }
    }

    const fakeFetch = async (url, options = {}) => {
      if (options.method === "POST") {
        postedEndpoints.push(url);
        const snapshot =
          url === "/api/toggle"
            ? { running: true, remainingMs: DURATION_MS, realtime: "sse" }
            : { running: false, remainingMs: DURATION_MS, realtime: "sse" };
        return { ok: true, json: async () => snapshot };
      }
      return {
        ok: true,
        json: async () => ({ running: false, remainingMs: DURATION_MS, realtime: "sse" }),
      };
    };

    const runner = new Function(
      "document",
      "Date",
      "setInterval",
      "clearInterval",
      "EventSource",
      "fetch",
      clientCode
    );
    runner(
      doc,
      { now: () => now },
      (cb) => {
        const id = nextId++;
        intervals.set(id, cb);
        return id;
      },
      (id) => intervals.delete(id),
      FakeEventSource,
      fakeFetch
    );

    await Promise.resolve();

    return {
      doc,
      docListeners,
      elements,
      postedEndpoints,
      advance(ms) {
        now += ms;
        for (const cb of [...intervals.values()]) cb();
      },
      pushSse(snapshot) {
        sseListeners.state?.({ data: JSON.stringify(snapshot) });
      },
    };
  }

  // User mode: plain timer + Full Screen in normal view, hidden in full screen
  const user = await bootClient({
    includeAdminButtons: false,
    includeFullscreenButton: true,
  });
  assert.equal(user.elements.display.textContent, "25:00:00");
  assert.equal(user.elements.fullscreenBtn.hidden, false);
  assert.equal(user.elements.fullscreenBtn.textContent, "Full Screen");

  await user.elements.fullscreenBtn.listeners.click();
  assert.equal(user.elements.fullscreenBtn.hidden, true);
  assert.equal(user.elements.fullscreenBtn.textContent, "Full Screen");

  // Exiting full screen (Esc) restores Full Screen button
  user.doc.fullscreenElement = null;
  user.docListeners.fullscreenchange();
  assert.equal(user.elements.fullscreenBtn.hidden, false);
  assert.equal(user.elements.fullscreenBtn.textContent, "Full Screen");

  user.pushSse({ running: true, remainingMs: DURATION_MS });
  user.advance(1_000);
  assert.equal(user.elements.display.textContent, "24:59:59");

  // Admin mode: Start/Pause, Reset, and Full Screen (hidden in full screen)
  const admin = await bootClient({
    includeAdminButtons: true,
    includeFullscreenButton: true,
  });
  await admin.elements.fullscreenBtn.listeners.click();
  assert.equal(admin.elements.fullscreenBtn.hidden, true);

  await admin.elements.startPauseBtn.listeners.click();
  assert.deepEqual(admin.postedEndpoints, ["/api/toggle"]);
  assert.equal(admin.elements.startPauseBtn.textContent, "Pause");

  admin.advance(2_000);
  assert.equal(admin.elements.display.textContent, "24:59:58");

  // Clicking Reset opens confirmation dialog without resetting yet
  admin.elements.resetBtn.listeners.click();
  assert.equal(admin.elements.resetConfirmDialog.open, true);
  assert.deepEqual(admin.postedEndpoints, ["/api/toggle"]);
  assert.equal(admin.elements.display.textContent, "24:59:58");

  // Clicking Cancel closes dialog and leaves timer running
  admin.elements.cancelResetBtn.listeners.click();
  assert.equal(admin.elements.resetConfirmDialog.open, false);
  assert.deepEqual(admin.postedEndpoints, ["/api/toggle"]);
  assert.equal(admin.elements.display.textContent, "24:59:58");

  // Clicking Reset then Yes, Reset confirms and resets timer
  admin.elements.resetBtn.listeners.click();
  assert.equal(admin.elements.resetConfirmDialog.open, true);
  await admin.elements.confirmResetBtn.listeners.click();
  assert.equal(admin.elements.resetConfirmDialog.open, false);
  assert.deepEqual(admin.postedEndpoints, ["/api/toggle", "/api/reset"]);
  assert.equal(admin.elements.display.textContent, "25:00:00");
  assert.equal(admin.elements.startPauseBtn.textContent, "Start");
});

test("createRedisTimerStore persists state via Upstash REST API", async () => {
  let now = 10_000;
  const kv = new Map();

  const fakeFetch = async (url, options) => {
    assert.equal(url, "https://example.upstash.io");
    assert.equal(options.headers.Authorization, "Bearer secret-token");
    const [cmd, key, val] = JSON.parse(options.body);
    if (cmd === "GET") {
      return { ok: true, json: async () => ({ result: kv.get(key) ?? null }) };
    }
    if (cmd === "SET") {
      kv.set(key, val);
      return { ok: true, json: async () => ({ result: "OK" }) };
    }
    throw new Error(`Unexpected cmd: ${cmd}`);
  };

  const store = createRedisTimerStore({
    url: "https://example.upstash.io/",
    token: "secret-token",
    now: () => now,
    fetchImpl: fakeFetch,
  });

  const initial = await store.getSnapshot();
  assert.equal(initial.running, false);
  assert.equal(initial.remainingMs, DURATION_MS);
  assert.equal(initial.realtime, "poll");

  const started = await store.toggle();
  assert.equal(started.running, true);

  now += 2_500;
  const mid = await store.getSnapshot();
  assert.equal(mid.running, true);
  assert.equal(mid.remainingMs, DURATION_MS - 2_500);

  const paused = await store.toggle();
  assert.equal(paused.running, false);
  assert.equal(paused.remainingMs, DURATION_MS - 2_500);

  const reset = await store.reset();
  assert.equal(reset.running, false);
  assert.equal(reset.remainingMs, DURATION_MS);
});

test("Vercel API handlers enforce methods, require Redis config, and return state", async () => {
  function makeMockRes() {
    let statusCode = 0;
    const headers = {};
    let body = "";
    return {
      setHeader(k, v) {
        headers[k] = v;
      },
      writeHead(code, hdrs = {}) {
        statusCode = code;
        Object.assign(headers, hdrs);
      },
      end(chunk = "") {
        body += chunk;
      },
      result() {
        return { statusCode, headers, body: JSON.parse(body) };
      },
    };
  }

  // Wrong HTTP method -> 405
  const wrongMethodRes = makeMockRes();
  await stateHandler({ method: "POST" }, wrongMethodRes);
  assert.equal(wrongMethodRes.result().statusCode, 405);

  const wrongToggleRes = makeMockRes();
  await toggleHandler({ method: "GET" }, wrongToggleRes);
  assert.equal(wrongToggleRes.result().statusCode, 405);

  const wrongResetRes = makeMockRes();
  await resetHandler({ method: "GET" }, wrongResetRes);
  assert.equal(wrongResetRes.result().statusCode, 405);

  // Missing Redis env -> 503
  const missingEnvRes = makeMockRes();
  await handleTimerApi(
    { method: "GET" },
    missingEnvRes,
    { method: "GET", action: (s) => s.getSnapshot(), env: {} }
  );
  assert.equal(missingEnvRes.result().statusCode, 503);

  // Valid store -> 200
  const okRes = makeMockRes();
  const localStore = createTimerStore({ now: () => 1_000 });
  await handleTimerApi(
    { method: "POST" },
    okRes,
    { method: "POST", action: (s) => s.toggle(), store: localStore }
  );
  assert.equal(okRes.result().statusCode, 200);
  assert.equal(okRes.result().body.running, true);
  localStore.dispose();
});
