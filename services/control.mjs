// Remote control: runs the order system as a separate program and really stops and starts it.
// Open with http://<host>:8789/?key=<CONTROL_TOKEN>. The key is never logged.
import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ORDERS_SCRIPT = fileURLToPath(new URL("./orders.mjs", import.meta.url));
const digest = (value) => createHash("sha256").update(String(value)).digest();
// SPEC "Gizli bilgiler": the internet-facing order system needs none of these.
const SECRETS = ["CONTROL_TOKEN", "PRIVATE_KEY", "RPC_URL"];

class StartError extends Error {
  constructor(code) { super(`orders could not start: ${code}`); this.code = code; }
}

export function ordersEnv(env, ordersPort) {
  const result = { ...env, ORDERS_PORT: String(ordersPort) };
  for (const name of SECRETS) delete result[name];
  return result;
}

export function createControl({ token, ordersPort, eventsFile, stdio = "inherit", env = process.env }) {
  if (typeof token !== "string" || token.length < 16) throw new Error("CONTROL_TOKEN must be at least 16 characters");
  const expected = digest(token);
  const allowed = (value) => typeof value === "string" && timingSafeEqual(digest(value), expected);

  let child = null;
  const events = [];
  // Recording must never stop the control from working: a failed write is only logged.
  const record = (type, at = Date.now()) => {
    const event = { type, at };
    events.push(event);
    if (events.length > 50) events.shift();
    if (eventsFile) {
      try {
        mkdirSync(dirname(eventsFile), { recursive: true });
        appendFileSync(eventsFile, `${JSON.stringify(event)}\n`);
      } catch (error) {
        console.error(`event file not written: ${error.code ?? error.message}`);
      }
    }
    console.log(`orders ${type} at ${new Date(event.at).toISOString()}`);
    return event;
  };

  const childEnv = ordersEnv(env, ordersPort);

  async function start() {
    if (child) return;
    // The ipc channel lets the order system notice when this program dies, so it never runs orphaned.
    const proc = spawn(process.execPath, [ORDERS_SCRIPT], { env: childEnv, stdio: [stdio, stdio, stdio, "ipc"] });
    // "up" counts only when our own process says it listens. Another program on the port does not count.
    const result = await new Promise((resolve) => {
      let done = false;
      const finish = (value) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
      const timer = setTimeout(() => finish({ type: "timeout" }), 10_000);
      proc.on("message", (m) => { if (m?.type === "ready" || m?.type === "error") finish(m); });
      // A message sent just before exiting may arrive after the exit event.
      proc.once("exit", () => setTimeout(() => finish({ type: "exit" }), 100));
      proc.once("error", () => finish({ type: "exit" }));
    });
    if (result.type !== "ready") {
      if (proc.exitCode === null) proc.kill();
      throw new StartError(result.code === "EADDRINUSE" ? "port-busy" : "start-failed");
    }
    child = proc;
    proc.once("exit", (code) => {
      if (child !== proc) return;
      child = null;
      record("crashed");
      console.error(`orders exited by itself (code ${code})`);
    });
    record("up");
  }

  async function stop() {
    const proc = child;
    if (!proc) return;
    child = null;
    const at = Date.now(); // the moment the button was pressed
    const gone = new Promise((resolve) => proc.once("exit", resolve));
    proc.kill();
    await gone;
    return record("down", at);
  }

  // One action at a time, so a double click cannot start two copies.
  let queue = Promise.resolve();
  const serial = (fn) => (queue = queue.then(fn, fn));
  const status = () => ({ running: child !== null, events });

  const server = createServer(async (req, res) => {
    const send = (code, type, body) => {
      res.writeHead(code, { "content-type": type, "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" });
      res.end(body);
    };
    const json = (code, data) => send(code, "application/json; charset=utf-8", JSON.stringify(data));
    try {
      const url = new URL(req.url, "http://control");
      if (req.method === "GET" && url.pathname === "/") {
        return allowed(url.searchParams.get("key"))
          ? send(200, "text/html; charset=utf-8", PAGE)
          : send(401, "text/plain; charset=utf-8", "Yetkisiz");
      }
      if (!allowed(req.headers["x-control-token"])) return json(401, { error: "token" });
      if (req.method === "GET" && url.pathname === "/status") return json(200, status());
      if (req.method === "POST" && url.pathname === "/stop") { await serial(stop); return json(200, status()); }
      if (req.method === "POST" && url.pathname === "/start") {
        try { await serial(start); } catch (error) {
          if (error instanceof StartError) return json(500, { error: error.code, ...status() });
          throw error;
        }
        return json(200, status());
      }
      return json(404, { error: "path" });
    } catch (error) {
      console.error("control request failed:", error.message);
      if (!res.headersSent) json(500, { error: "server" });
    }
  });

  return {
    server,
    status,
    start: () => serial(start),
    stop: () => serial(stop),
    async close() {
      await serial(stop);
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const PAGE = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Kumanda</title>
<style>
  * { box-sizing:border-box; margin:0; }
  body { font:18px/1.5 system-ui,sans-serif; background:#fff8ea; color:#23302c; max-width:460px; margin:0 auto; padding:32px 20px; }
  h1 { font-size:26px; margin-bottom:18px; }
  #state { font-size:22px; font-weight:700; padding:18px; border-radius:12px; background:#ddd; margin-bottom:20px; }
  #state.up { background:#cfe8d8; } #state.down { background:#f3c9c3; }
  button { width:100%; min-height:64px; margin-bottom:14px; border:0; border-radius:12px; font:700 20px system-ui,sans-serif; color:#fff; cursor:pointer; }
  #stop { background:#b3372b; } #start { background:#12463c; }
  button:disabled { opacity:.45; }
  #error { color:#b3372b; font-weight:600; min-height:1.5em; }
  ol { padding-left:22px; color:#5c6a64; font-variant-numeric:tabular-nums; }
</style>
</head>
<body>
<h1>Sipariş sistemi kumandası</h1>
<p id="state">Durum okunuyor</p>
<button id="stop" type="button" disabled>Servisi kapat</button>
<button id="start" type="button" disabled>Yeniden aç</button>
<p id="error" role="alert"></p>
<h2>Kayıtlar</h2>
<ol id="events"></ol>
<script>
  const key = new URLSearchParams(location.search).get("key");
  const $ = (id) => document.getElementById(id);
  const names = { up: "açıldı", down: "kapatıldı", crashed: "kendiliğinden durdu" };
  const problems = {
    "port-busy": "Sipariş sistemi açılamadı: portunu başka bir program kullanıyor. Önce o programı kapat.",
    "start-failed": "Sipariş sistemi açılamadı. Kumandanın ekranındaki yazıya bak.",
  };
  let busy = false;
  // The result of the last button stays on screen until the next button is pressed.
  let actionError = "";
  function render(s) {
    $("state").textContent = s.running ? "Sipariş sistemi: çalışıyor" : "Sipariş sistemi: kapalı";
    $("state").className = s.running ? "up" : "down";
    $("stop").disabled = busy || !s.running;
    $("start").disabled = busy || s.running;
    $("events").replaceChildren(...s.events.slice().reverse().map((e) => {
      const li = document.createElement("li");
      li.textContent = new Date(e.at).toLocaleTimeString("tr-TR") + " " + (names[e.type] || e.type);
      return li;
    }));
  }
  async function call(method, path) {
    const res = await fetch(path, { method, headers: { "x-control-token": key } });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(res.status === 401 ? "Anahtar geçersiz." : problems[data?.error] || "Kumanda hata verdi.");
    return data;
  }
  async function act(path) {
    busy = true; $("stop").disabled = $("start").disabled = true;
    actionError = ""; $("error").textContent = "";
    try { render(await call("POST", path)); } catch (e) { actionError = e.message; }
    finally { busy = false; refresh(); }
  }
  async function refresh() {
    try { render(await call("GET", "/status")); $("error").textContent = actionError; }
    catch (e) { $("state").textContent = "Kumandaya ulaşılamadı"; $("state").className = ""; $("error").textContent = e.message; }
  }
  $("stop").onclick = () => act("/stop");
  $("start").onclick = () => act("/start");
  refresh();
  setInterval(() => { if (!busy) refresh(); }, 2000);
</script>
</body>
</html>`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const envFile = fileURLToPath(new URL("../.env", import.meta.url));
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const token = process.env.CONTROL_TOKEN;
  if (!token || token.length < 16) {
    console.error("CONTROL_TOKEN is missing or shorter than 16 characters. Put it in .env.");
    process.exit(1);
  }
  const port = Number(process.env.CONTROL_PORT ?? 8789);
  const ordersPort = Number(process.env.ORDERS_PORT ?? 8788);
  const eventsFile = fileURLToPath(new URL("../data/control-events.jsonl", import.meta.url));
  const control = createControl({ token, ordersPort, eventsFile });
  control.server.listen(port, "127.0.0.1", async () => {
    console.log(`control ready on ${port}. Open /?key=<CONTROL_TOKEN> on this address.`);
    await control.start().catch((error) => console.error(`${error.message}. Use the "Yeniden aç" button once it is fixed.`));
  });
  const quit = () => control.close().finally(() => process.exit(0));
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
}
