import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTimerStore } from "./timer-state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.join(__dirname, "public");

const STATIC_ROUTES = new Map([
  ["/", { file: "user.html", contentType: "text/html; charset=utf-8" }],
  ["/user", { file: "user.html", contentType: "text/html; charset=utf-8" }],
  ["/admin", { file: "admin.html", contentType: "text/html; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", contentType: "text/css; charset=utf-8" }],
  ["/timer-client.js", { file: "timer-client.js", contentType: "text/javascript; charset=utf-8" }],
]);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function formatSseEvent(eventName, payload) {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * Creates the HTTP and SSE server coordinating User and Admin timer pages.
 */
export function createTimerServer({
  store = createTimerStore(),
  publicDir = DEFAULT_PUBLIC_DIR,
} = {}) {
  const sseClients = new Set();

  const unsubscribe = store.subscribe((snapshot) => {
    const message = formatSseEvent("state", snapshot);
    for (const res of sseClients) {
      res.write(message);
    }
  });

  const keepaliveTimer = setInterval(() => {
    for (const res of sseClients) {
      res.write(": keepalive\n\n");
    }
  }, 25_000);
  keepaliveTimer.unref?.();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    if (req.method === "GET") {
      const staticRoute = STATIC_ROUTES.get(pathname);
      if (staticRoute) {
        try {
          const content = await fs.readFile(path.join(publicDir, staticRoute.file));
          res.writeHead(200, {
            "Content-Type": staticRoute.contentType,
            "Cache-Control": "no-store",
            "Content-Length": content.byteLength,
          });
          res.end(content);
        } catch {
          sendJson(res, 500, { error: "Failed to read static asset" });
        }
        return;
      }

      if (pathname === "/api/state") {
        sendJson(res, 200, store.getSnapshot());
        return;
      }

      if (pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.write(formatSseEvent("state", store.getSnapshot()));
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }
    }

    if (req.method === "POST") {
      if (pathname === "/api/toggle") {
        sendJson(res, 200, store.toggle());
        return;
      }
      if (pathname === "/api/reset") {
        sendJson(res, 200, store.reset());
        return;
      }
    }

    sendJson(res, 404, { error: "Not found" });
  });

  function close() {
    clearInterval(keepaliveTimer);
    unsubscribe();
    for (const res of sseClients) {
      res.end();
    }
    sseClients.clear();
    store.dispose();
    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return { server, store, close };
}

const isEntrypoint =
  process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isEntrypoint) {
  const host = process.env.HOST ?? "127.0.0.1";
  const port = Number(process.env.PORT ?? 3000);
  const { server } = createTimerServer();
  server.listen(port, host, () => {
    const address = server.address();
    const boundPort = typeof address === "object" && address ? address.port : port;
    console.log(`User timer:  http://${host}:${boundPort}/`);
    console.log(`Admin timer: http://${host}:${boundPort}/admin`);
  });
}
