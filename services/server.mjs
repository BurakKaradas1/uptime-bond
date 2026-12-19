import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { isAddress, verifyMessage } from "viem";
import { registrationMessage } from "../screens/phone/message.js";
import { connectContract, createWorker, loadSettings, reasonOf } from "./chain.mjs";
import { openRegistry } from "./registry.mjs";
import { connectSource, createState } from "./state.mjs";

const MAX_BODY = 2048;
const MAX_LOG_BODY = 64 * 1024; // 200 watcher checks
const STAGE = new URL("../screens/stage/", import.meta.url);
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml" };

function readJson(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > max) reject(new Error("too large"));
    });
    req.on("end", () => {
      try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
    });
    req.on("error", reject);
  });
}

export function createApp({ registry, origins, state, limit = 300, windowMs = 60_000 }) {
  // Everyone in the hall may share one public IP, so the limit is high. Kept in memory only.
  const hits = new Map();
  const tooMany = (ip) => {
    const now = Date.now();
    if (hits.size > 5000) hits.clear();
    const entry = hits.get(ip);
    if (!entry || now - entry.since > windowMs) {
      hits.set(ip, { since: now, n: 1 });
      return false;
    }
    entry.n += 1;
    return entry.n > limit;
  };

  return createServer(async (req, res) => {
    const origin = req.headers.origin;
    const send = (status, data) => {
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        vary: "Origin",
        ...(origins.includes(origin) ? { "access-control-allow-origin": origin, "access-control-allow-headers": "content-type" } : {}),
      });
      res.end(JSON.stringify(data));
    };
    const view = (customer) => {
      const payment = state?.paymentOf(customer.address);
      return { name: customer.name, onchain: customer.onchain, count: registry.count(), capacity: registry.capacity, ...(payment ? { payment } : {}) };
    };

    try {
      const url = new URL(req.url, "http://server");
      if (origin && !origins.includes(origin)) return send(403, { error: "origin" });
      if (req.method === "OPTIONS") return send(200, {});
      if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true, count: registry.count(), capacity: registry.capacity });

      if (state && req.method === "GET" && url.pathname === "/state") return send(200, state.snapshot());

      if (req.method === "GET" && url.pathname === "/stage") {
        res.writeHead(302, { location: "/stage/" });
        return res.end();
      }
      if (req.method === "GET" && url.pathname.startsWith("/stage/")) {
        const name = url.pathname.slice("/stage/".length) || "index.html";
        const type = TYPES[extname(name)];
        // Plain file names only, so nothing outside the folder can be asked for.
        const file = type && /^[a-z0-9-]+\.[a-z]+$/.test(name) ? await readFile(new URL(name, STAGE)).catch(() => null) : null;
        if (!file) return send(404, { error: "path" });
        res.writeHead(200, { "content-type": type, "cache-control": "no-cache" });
        return res.end(file);
      }

      if (state && req.method === "POST" && url.pathname === "/watcher-log") {
        let body;
        try { body = await readJson(req, MAX_LOG_BODY); } catch { return send(400, { error: "body" }); }
        const status = await state.acceptLog(body);
        return send(status, status === 200 ? { ok: true } : { error: "watcher-log" });
      }

      if (req.method === "GET" && url.pathname === "/me") {
        const address = url.searchParams.get("address") ?? "";
        if (!isAddress(address, { strict: false })) return send(400, { error: "address" });
        const customer = registry.find(address);
        return customer ? send(200, view(customer)) : send(404, { error: "unknown", count: registry.count(), capacity: registry.capacity });
      }

      if (req.method === "POST" && url.pathname === "/register") {
        if (tooMany(req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress)) return send(429, { error: "rate" });
        let body;
        try { body = await readJson(req); } catch { return send(400, { error: "body" }); }
        const { address, signature } = body ?? {};
        if (typeof address !== "string" || !isAddress(address, { strict: false })) return send(400, { error: "address" });
        // The phone proves that it holds the key, so nobody can register someone else's address.
        const valid = await verifyMessage({ address, message: registrationMessage(address), signature }).catch(() => false);
        if (!valid) return send(401, { error: "signature" });
        const isNew = !registry.find(address);
        const customer = registry.add(address);
        if (customer && isNew) state?.joined(customer);
        return customer ? send(200, view(customer)) : send(409, { error: "full" });
      }
      return send(404, { error: "path" });
    } catch (error) {
      console.error("request failed:", error.message);
      if (!res.headersSent) send(500, { error: "server" });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let settings, contract;
  try {
    settings = loadSettings();
    contract = connectContract(settings);
  } catch (error) {
    console.error(reasonOf(error));
    process.exit(1);
  }
  const port = Number(process.env.PORT ?? 8787);
  const origins = (process.env.PHONE_ORIGINS ?? "https://burakkaradas1.github.io").split(",");
  const file = fileURLToPath(new URL("../data/registrations.json", import.meta.url));
  const registry = openRegistry(process.env.DATA_FILE ?? file, 150);
  const data = (name) => fileURLToPath(new URL(`../data/${name}`, import.meta.url));
  const state = createState({
    env: settings.name,
    registry,
    source: connectSource(settings),
    firstBlock: settings.block,
    eventsFile: process.env.CHAIN_EVENTS_FILE ?? data(`chain-events-${settings.address.toLowerCase()}.json`),
    logDir: process.env.WATCHER_LOG_DIR ?? data("watcher-logs"),
    controlFile: process.env.CONTROL_EVENTS_FILE ?? data("control-events.jsonl"),
    ordersUrl: (process.env.ORDERS_URL || "http://127.0.0.1:8788").replace(/\/$/, ""),
  });
  const app = createApp({ registry, origins, state });
  // Only the program that holds the port may change the file and send transactions: a second copy stops here.
  app.on("error", (error) => {
    console.error(`server could not listen on ${port}: ${error.code ?? error.message}`);
    process.exit(1);
  });
  app.listen(port, "127.0.0.1", () => {
    registry.useContract(`${settings.chainId}:${settings.address.toLowerCase()}`);
    console.log(`server ready on ${port}, ${registry.count()} registered, origins: ${origins}`);
    console.log(`writing to ${settings.name} contract ${settings.address} from ${contract.account}`);
    createWorker({ contract, registry }).run();
    state.run();
  });
}
