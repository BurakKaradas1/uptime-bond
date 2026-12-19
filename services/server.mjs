import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isAddress, verifyMessage } from "viem";
import { registrationMessage } from "../screens/phone/message.js";
import { connectContract, createWorker, loadSettings, reasonOf } from "./chain.mjs";
import { openRegistry } from "./registry.mjs";
import { createReportScheduler, makeReportPublisher, readWatcherLogs } from "./report.mjs";
import { connectSource, createState } from "./state.mjs";
import { createWitness, witnessLogRecorder } from "./witness.mjs";

const MAX_BODY = 2048;
const MAX_LOG_BODY = 64 * 1024; // 200 watcher checks
const STAGE = new URL("../screens/stage/", import.meta.url);
const REPORT_PAGE = new URL("../screens/report/", import.meta.url);
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};
// Only published reports: never the ".pending" or ".unpublished" files next to them.
const REPORT_FILE = /^(rehearsal|stage)\/(outage-[1-9][0-9]{0,8}-part-[12]\.json)$/;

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

/** reportsDir: where the outage reports are written, one folder per env, served at /reports/<env>/. */
export function createApp({ registry, origins, state, reportsDir = null, limit = 300, windowMs = 60_000 }) {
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
    const serve = async (dir, name, cache = "no-cache") => {
      const type = TYPES[extname(name)];
      // Plain file names only, so nothing outside the folder can be asked for.
      const file = type && /^[a-z0-9-]+\.[a-z]+$/.test(name) ? await readFile(new URL(name, dir)).catch(() => null) : null;
      if (!file) return send(404, { error: "path" });
      res.writeHead(200, { "content-type": type, "cache-control": cache });
      return res.end(file);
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
      if (req.method === "GET" && url.pathname.startsWith("/stage/")) return serve(STAGE, url.pathname.slice("/stage/".length) || "index.html");

      // Outage report page (#10) and the reports it opens.
      if (req.method === "GET" && url.pathname === "/report") {
        res.writeHead(302, { location: `/report/${url.search}` });
        return res.end();
      }
      if (req.method === "GET" && url.pathname.startsWith("/report/")) return serve(REPORT_PAGE, url.pathname.slice("/report/".length) || "index.html");
      if (reportsDir && req.method === "GET" && url.pathname.startsWith("/reports/")) {
        const match = REPORT_FILE.exec(url.pathname.slice("/reports/".length));
        if (!match) return send(404, { error: "path" });
        const file = await readFile(join(reportsDir, match[1], match[2])).catch(() => null);
        if (!file) return send(404, { error: "report" });
        res.writeHead(200, { "content-type": TYPES[".json"], "cache-control": "no-store" });
        return res.end(file);
      }

      if (state && req.method === "POST" && url.pathname === "/watcher-log") {
        let body;
        try { body = await readJson(req, MAX_LOG_BODY); } catch { return send(400, { error: "body" }); }
        const status = await state.acceptLog(body);
        return send(status, status === 200 ? { ok: true } : { error: "watcher-log" });
      }

      // Hall witness (#11): a phone's signed result of its one try. Checked in witness.mjs.
      if (state && req.method === "POST" && url.pathname === "/witness") {
        if (tooMany(req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress)) return send(429, { error: "rate" });
        let body;
        try { body = await readJson(req); } catch { return send(400, { error: "body" }); }
        const { status, data } = await state.acceptWitness(body);
        return send(status, data);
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
  const logDir = process.env.WATCHER_LOG_DIR ?? data("watcher-logs");
  const reportsDir = process.env.REPORTS_DIR ?? data("reports");
  const { publicClient, writeContract: write } = contract;

  // Hall witness: evidence only. If it cannot start, the server runs without it (WITNESS=off turns it off).
  let witness = null;
  try {
    witness = createWitness({
      enabled: process.env.WITNESS !== "off",
      registry,
      chainId: settings.chainId,
      contract: settings.address,
      dir: process.env.WITNESS_DIR ?? data("witness"),
      ...(settings.witnessLog ? witnessLogRecorder({ publicClient, write, address: settings.witnessLog, uptimeBond: settings.address }) : {}),
    });
    console.log(`hall witness ${witness.enabled ? `on${settings.witnessLog ? `, WitnessLog ${settings.witnessLog}` : ", no WitnessLog: evidence files only"}` : "off"}`);
  } catch (error) {
    console.error(`hall witness off: ${error.message}`);
  }

  // Outage reports: part 1 when a payout ends, part 2 five minutes later. Without a ReportLog address
  // only ".unpublished" files are written. Errors are logged and never reach the payments.
  const reportLog = process.env.REPORT_LOG || (await readFile(new URL("config.json", REPORT_PAGE), "utf8").then((t) => JSON.parse(t).reportLog, () => null));
  const reports = createReportScheduler({
    publish: makeReportPublisher({
      env: settings.name,
      deployment: { chainId: settings.chainId, uptimeBond: settings.address, block: settings.block },
      publicClient,
      write,
      reportLog,
      dir: join(reportsDir, settings.name),
      getWatcherLogs: () => readWatcherLogs(logDir),
      getNames: async () => registry.names(),
      // About 5 log reads a second: the public RPC allows 20 and the payments need the rest.
      pauseMs: 200,
    }),
  });
  console.log(`outage reports ${reportLog ? `on ReportLog ${reportLog}` : "without ReportLog: unpublished files only"}, in ${join(reportsDir, settings.name)}`);

  const state = createState({
    env: settings.name,
    registry,
    source: connectSource(settings),
    firstBlock: settings.block,
    eventsFile: process.env.CHAIN_EVENTS_FILE ?? data(`chain-events-${settings.address.toLowerCase()}.json`),
    logDir,
    controlFile: process.env.CONTROL_EVENTS_FILE ?? data("control-events.jsonl"),
    ordersUrl: (process.env.ORDERS_URL || "http://127.0.0.1:8788").replace(/\/$/, ""),
    witness,
  });
  const app = createApp({ registry, origins, state, reportsDir });
  // Only the program that holds the port may change the file and send transactions: a second copy stops here.
  app.on("error", (error) => {
    console.error(`server could not listen on ${port}: ${error.code ?? error.message}`);
    process.exit(1);
  });
  app.listen(port, "127.0.0.1", () => {
    registry.useContract(`${settings.chainId}:${settings.address.toLowerCase()}`);
    console.log(`server ready on ${port}, ${registry.count()} registered, origins: ${origins}`);
    console.log(`writing to ${settings.name} contract ${settings.address} from ${contract.account}`);
    createWorker({ contract, registry, onPayoutDone: (id) => reports.onPayoutDone(id) }).run();
    state.run();
  });
}
