import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createControl, ordersEnv } from "./control.mjs";

const TOKEN = "test-token-0123456789abcdef";
const dir = mkdtempSync(join(tmpdir(), "uptime-bond-control-"));
const controls = [];
after(async () => {
  await Promise.all(controls.map((c) => c.close()));
  rmSync(dir, { recursive: true, force: true });
});

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function start() {
  const ordersPort = await freePort();
  const eventsFile = join(dir, `${randomUUID()}.jsonl`);
  const control = createControl({ token: TOKEN, ordersPort, eventsFile, stdio: "ignore" });
  controls.push(control);
  await new Promise((resolve) => control.server.listen(0, "127.0.0.1", resolve));
  return { control, eventsFile, url: `http://127.0.0.1:${control.server.address().port}`, orders: `http://127.0.0.1:${ordersPort}` };
}
const press = (url, path, token = TOKEN) => fetch(`${url}${path}`, { method: "POST", headers: { "x-control-token": token } });
const placeOrder = (orders) => fetch(`${orders}/orders`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ orderId: randomUUID(), cafe: "Mavi Fincan 12", item: "filtre" }),
});

test("refuses a short or missing token", () => {
  assert.throws(() => createControl({ token: "short", ordersPort: 1 }));
  assert.throws(() => createControl({ ordersPort: 1 }));
});

test("opens only with the secret key", async () => {
  const { url } = await start();
  assert.equal((await fetch(`${url}/`)).status, 401);
  assert.equal((await fetch(`${url}/?key=wrong`)).status, 401);
  const page = await fetch(`${url}/?key=${TOKEN}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Servisi kapat/);
  assert.equal((await fetch(`${url}/status`)).status, 401);
  assert.equal((await fetch(`${url}/status`, { headers: { "x-control-token": TOKEN } })).status, 200);
});

test("really stops and starts the order system, and records the times", async () => {
  const { control, url, orders, eventsFile } = await start();
  await control.start();
  assert.equal((await placeOrder(orders)).status, 200);

  // A wrong key changes nothing.
  assert.equal((await press(url, "/stop", "wrong-token-0123456789")).status, 401);
  assert.equal((await placeOrder(orders)).status, 200);

  const before = Date.now();
  const stopped = await (await press(url, "/stop")).json();
  assert.equal(stopped.running, false);
  await assert.rejects(placeOrder(orders), (error) => error.cause?.code === "ECONNREFUSED");

  // Pressing again does nothing and records nothing.
  await press(url, "/stop");

  const started = await (await press(url, "/start")).json();
  assert.equal(started.running, true);
  assert.equal((await placeOrder(orders)).status, 200);

  assert.deepEqual(started.events.map((e) => e.type), ["up", "down", "up"]);
  assert.ok(started.events[1].at >= before);
  const saved = readFileSync(eventsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(saved, started.events);
});

test("still really stops when the event file cannot be written", async () => {
  const blocker = join(dir, `${randomUUID()}-file`);
  writeFileSync(blocker, "");
  const ordersPort = await freePort();
  // The event file would be inside a file, so every write fails.
  const control = createControl({ token: TOKEN, ordersPort, eventsFile: join(blocker, "events.jsonl"), stdio: "ignore" });
  controls.push(control);
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    await control.start();
    await control.stop();
  } finally {
    console.error = original;
  }
  assert.equal(control.status().running, false);
  await assert.rejects(placeOrder(`http://127.0.0.1:${ordersPort}`), (error) => error.cause?.code === "ECONNREFUSED");
  assert.deepEqual(control.status().events.map((e) => e.type), ["up", "down"]);
  assert.ok(errors.some((line) => line.startsWith("event file not written")));
});

test("does not record a false start when another program holds the port", async () => {
  const other = createServer().listen(0, "127.0.0.1");
  await once(other, "listening");
  const busyControl = createControl({ token: TOKEN, ordersPort: other.address().port, stdio: "ignore" });
  controls.push(busyControl);
  await assert.rejects(busyControl.start(), (error) => error.code === "port-busy");
  assert.deepEqual(busyControl.status(), { running: false, events: [] });
  other.close();

  // Through the page's API the reason comes back to the button.
  const blocked = createServer().listen(0, "127.0.0.1");
  await once(blocked, "listening");
  const viaHttp = createControl({ token: TOKEN, ordersPort: blocked.address().port, stdio: "ignore" });
  controls.push(viaHttp);
  await new Promise((resolve) => viaHttp.server.listen(0, "127.0.0.1", resolve));
  const res = await press(`http://127.0.0.1:${viaHttp.server.address().port}`, "/start");
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, "port-busy");
  blocked.close();
});

test("gives the order system none of the secrets", () => {
  const env = ordersEnv({ PATH: "x", CONTROL_TOKEN: "a", PRIVATE_KEY: "b", RPC_URL: "c" }, 8788);
  assert.deepEqual(env, { PATH: "x", ORDERS_PORT: "8788" });
});

test("never writes the key to its log", async () => {
  const { control, url } = await start();
  const lines = [];
  const original = { log: console.log, error: console.error };
  console.log = console.error = (...args) => lines.push(args.join(" "));
  try {
    await control.start();
    await fetch(`${url}/?key=${TOKEN}`);
    await press(url, "/stop");
    await press(url, "/stop", "wrong-token-0123456789");
  } finally {
    Object.assign(console, original);
  }
  assert.ok(lines.length > 0);
  assert.ok(!lines.some((line) => line.includes(TOKEN)));
});
