// The cafe order system. This is the program that is shut down on stage.
// It does not know which orders are test orders from the watchers.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

// Sample menu: names and prices are not from a real cafe.
export const MENU = [
  { id: "filtre", name: "Filtre kahve", price: 90 },
  { id: "latte", name: "Latte", price: 110 },
  { id: "cay", name: "Çay", price: 25 },
  { id: "simit", name: "Simit", price: 30 },
];

const MAX_BODY = 1024;
const RECENT = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class BodyError extends Error {
  constructor(status) { super(`body ${status}`); this.status = status; }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY) { reject(new BodyError(413)); req.pause(); }
    });
    req.on("end", () => {
      try { resolve(JSON.parse(body)); } catch { reject(new BodyError(400)); }
    });
    req.on("error", reject);
  });
}

export function createOrdersApp({ origins, menu = MENU, limit = 600, windowMs = 60_000 }) {
  const items = new Map(menu.map((m) => [m.id, m]));
  const recent = [];
  const byId = new Map();

  // The whole hall may share one public IP, so the limit is high. Kept in memory only.
  // Browser calls (with Origin) and direct calls (watchers, no Origin) are counted apart,
  // so a busy hall can never use up the watchers' share and cause a false "down" vote.
  const hits = new Map();
  const tooMany = (key) => {
    const now = Date.now();
    if (hits.size > 5000) hits.clear();
    const entry = hits.get(key);
    if (!entry || now - entry.since > windowMs) {
      hits.set(key, { since: now, n: 1 });
      return false;
    }
    entry.n += 1;
    return entry.n > limit;
  };

  return createServer(async (req, res) => {
    const origin = req.headers.origin;
    const send = (status, data, extra = {}) => {
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        vary: "Origin",
        ...(origins.includes(origin) ? { "access-control-allow-origin": origin, "access-control-allow-headers": "content-type" } : {}),
        ...extra,
      });
      res.end(JSON.stringify(data));
    };

    try {
      const url = new URL(req.url, "http://orders");
      // Browsers send Origin; only the phone page may call. Watchers send no Origin.
      if (origin && !origins.includes(origin)) return send(403, { error: "origin" });
      if (req.method === "OPTIONS") return send(200, {});
      if (req.method === "GET" && url.pathname === "/menu") return send(200, menu);
      if (req.method === "GET" && url.pathname === "/orders/recent") return send(200, recent);

      if (req.method === "POST" && url.pathname === "/orders") {
        const ip = req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress;
        if (tooMany(`${origin ? "browser" : "direct"} ${ip}`)) return send(429, { error: "rate" });
        let body;
        try { body = await readJson(req); } catch (error) {
          return send(error.status ?? 400, { error: "body" }, { connection: "close" });
        }
        const { orderId, cafe, item } = body ?? {};
        if (typeof orderId !== "string" || !UUID.test(orderId)) return send(400, { error: "orderId" });
        if (typeof cafe !== "string" || !cafe.trim() || cafe.length > 60) return send(400, { error: "cafe" });
        if (typeof item !== "string" || !items.has(item)) return send(400, { error: "item" });

        // A repeated orderId (a retry) is accepted again but stored once.
        if (!byId.has(orderId)) {
          const order = { orderId, cafe: cafe.trim(), item, at: Date.now() };
          byId.set(orderId, order);
          recent.push(order);
          if (recent.length > RECENT) byId.delete(recent.shift().orderId);
        }
        return send(200, { orderId, status: "accepted" });
      }
      return send(404, { error: "path" });
    } catch (error) {
      console.error("request failed:", error.message);
      if (!res.headersSent) send(500, { error: "server" });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.ORDERS_PORT ?? 8788);
  const origins = (process.env.PHONE_ORIGINS ?? "https://burakkaradas1.github.io").split(",");
  // Started by control.mjs: stop as soon as the control program is gone, and tell it when we really listen.
  // Started by hand there is no process.send.
  process.on("disconnect", () => process.exit(0));
  const app = createOrdersApp({ origins });
  app.on("error", (error) => {
    console.error(`orders could not listen on ${port}: ${error.code ?? error.message}`);
    if (process.send) process.send({ type: "error", code: error.code }, () => process.exit(1));
    else process.exit(1);
  });
  app.listen(port, "127.0.0.1", () => {
    console.log(`orders ready on ${port}, origins: ${origins}`);
    // The control program may already be gone. The callback keeps that from crashing us; "disconnect" ends us cleanly.
    process.send?.({ type: "ready", port }, () => {});
  });
}
