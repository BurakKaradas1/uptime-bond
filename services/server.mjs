import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { isAddress, verifyMessage } from "viem";
import { registrationMessage } from "../screens/phone/message.js";
import { connectContract, createWorker, loadSettings, reasonOf } from "./chain.mjs";
import { openRegistry } from "./registry.mjs";

const MAX_BODY = 2048;

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY) reject(new Error("too large"));
    });
    req.on("end", () => {
      try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
    });
    req.on("error", reject);
  });
}

export function createApp({ registry, origins, limit = 300, windowMs = 60_000 }) {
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
    const view = (customer) => ({ name: customer.name, onchain: customer.onchain, count: registry.count(), capacity: registry.capacity });

    try {
      const url = new URL(req.url, "http://server");
      if (origin && !origins.includes(origin)) return send(403, { error: "origin" });
      if (req.method === "OPTIONS") return send(200, {});
      if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true, count: registry.count(), capacity: registry.capacity });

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
        const customer = registry.add(address);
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
  const app = createApp({ registry, origins });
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
  });
}
