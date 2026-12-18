export const DURATION_MS = 25 * 60 * 60 * 1000;
const DEFAULT_KEY = "timer:state";

export function normalizeTimerState(raw, currentNow, durationMs = DURATION_MS) {
  if (!raw || typeof raw !== "object") {
    return { running: false, remainingMs: durationMs, endTime: 0 };
  }

  if (raw.running) {
    const left = Math.max(0, Number(raw.endTime) - currentNow);
    if (left === 0) {
      return { running: false, remainingMs: 0, endTime: 0 };
    }
    return { running: true, remainingMs: left, endTime: Number(raw.endTime) };
  }

  return {
    running: false,
    remainingMs: Math.max(0, Number(raw.remainingMs) || 0),
    endTime: 0,
  };
}

export function buildSnapshot(state, currentNow, durationMs = DURATION_MS, realtime = "sse") {
  return {
    running: state.running,
    remainingMs: state.remainingMs,
    durationMs,
    serverNow: currentNow,
    realtime,
  };
}

export function computeToggledState(state, currentNow) {
  if (state.running) {
    return { running: false, remainingMs: state.remainingMs, endTime: 0 };
  }
  if (state.remainingMs > 0) {
    return {
      running: true,
      remainingMs: state.remainingMs,
      endTime: currentNow + state.remainingMs,
    };
  }
  return state;
}

/**
 * Creates an in-memory countdown store for local Node server execution.
 */
export function createTimerStore({ durationMs = DURATION_MS, now = () => Date.now() } = {}) {
  let state = { running: false, remainingMs: durationMs, endTime: 0 };
  let expiryTimer = null;
  const listeners = new Set();

  function clearExpiryTimer() {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  }

  function getSnapshot() {
    const currentNow = now();
    state = normalizeTimerState(state, currentNow, durationMs);
    if (!state.running) {
      clearExpiryTimer();
    }
    return buildSnapshot(state, currentNow, durationMs, "sse");
  }

  function notify() {
    const snapshot = getSnapshot();
    for (const listener of listeners) {
      listener(snapshot);
    }
    return snapshot;
  }

  function scheduleExpiry(delayMs) {
    clearExpiryTimer();
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      notify();
    }, delayMs);
    expiryTimer.unref?.();
  }

  function toggle() {
    const currentNow = now();
    state = computeToggledState(normalizeTimerState(state, currentNow, durationMs), currentNow);
    if (state.running) {
      scheduleExpiry(state.remainingMs);
    } else {
      clearExpiryTimer();
    }
    return notify();
  }

  function reset() {
    state = { running: false, remainingMs: durationMs, endTime: 0 };
    clearExpiryTimer();
    return notify();
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function dispose() {
    clearExpiryTimer();
    listeners.clear();
  }

  return {
    getSnapshot,
    toggle,
    reset,
    subscribe,
    dispose,
  };
}

export function getRedisConfig(env = process.env) {
  const url = env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return { url: url.replace(/\/$/, ""), token };
}

/**
 * Creates a stateless Upstash Redis / Vercel KV REST-backed store for serverless routes.
 */
export function createRedisTimerStore({
  url,
  token,
  key = DEFAULT_KEY,
  durationMs = DURATION_MS,
  now = () => Date.now(),
  fetchImpl = fetch,
} = {}) {
  const endpointUrl = url.replace(/\/$/, "");

  async function runCommand(command) {
    const response = await fetchImpl(endpointUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
    });
    if (!response.ok) {
      throw new Error(`Redis REST request failed (${response.status})`);
    }
    const payload = await response.json();
    if (payload.error) {
      throw new Error(payload.error);
    }
    return payload.result;
  }

  async function readState(currentNow) {
    const rawValue = await runCommand(["GET", key]);
    const parsed = rawValue ? JSON.parse(rawValue) : null;
    return normalizeTimerState(parsed, currentNow, durationMs);
  }

  async function writeState(nextState) {
    await runCommand(["SET", key, JSON.stringify(nextState)]);
  }

  async function getSnapshot() {
    const currentNow = now();
    const state = await readState(currentNow);
    return buildSnapshot(state, currentNow, durationMs, "poll");
  }

  async function toggle() {
    const currentNow = now();
    const current = await readState(currentNow);
    const next = computeToggledState(current, currentNow);
    await writeState(next);
    return buildSnapshot(next, currentNow, durationMs, "poll");
  }

  async function reset() {
    const currentNow = now();
    const next = { running: false, remainingMs: durationMs, endTime: 0 };
    await writeState(next);
    return buildSnapshot(next, currentNow, durationMs, "poll");
  }

  return {
    getSnapshot,
    toggle,
    reset,
  };
}
