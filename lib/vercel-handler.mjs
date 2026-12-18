import { createRedisTimerStore, getRedisConfig } from "../timer-state.mjs";

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Shared Vercel serverless handler validating HTTP method and Upstash/KV configuration.
 */
export async function handleTimerApi(req, res, { method, action, env = process.env, store } = {}) {
  if (req.method !== method) {
    res.setHeader("Allow", method);
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  let activeStore = store;
  if (!activeStore) {
    const config = getRedisConfig(env);
    if (!config) {
      sendJson(res, 503, {
        error: "Missing Redis config. Connect Upstash Redis / Vercel KV (KV_REST_API_URL or UPSTASH_REDIS_REST_URL).",
      });
      return;
    }
    activeStore = createRedisTimerStore(config);
  }

  try {
    const snapshot = await action(activeStore);
    sendJson(res, 200, snapshot);
  } catch (error) {
    sendJson(res, 500, { error: error instanceof Error ? error.message : "Server error" });
  }
}
