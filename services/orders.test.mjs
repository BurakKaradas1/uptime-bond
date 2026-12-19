import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { MENU, createOrdersApp } from "./orders.mjs";

const ORIGIN = "https://phone.test";
const servers = [];
after(() => servers.forEach((s) => s.close()));

async function start(options = {}) {
  const app = createOrdersApp({ origins: [ORIGIN], ...options });
  servers.push(app);
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${app.address().port}`;
}
const order = (url, body, headers = {}) => fetch(`${url}/orders`, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const valid = () => ({ orderId: randomUUID(), cafe: "Mavi Fincan 12", item: "filtre" });

test("serves the menu", async () => {
  const url = await start();
  const menu = await (await fetch(`${url}/menu`)).json();
  assert.deepEqual(menu, MENU);
  assert.deepEqual(Object.keys(menu[0]), ["id", "name", "price"]);
});

test("accepts an order and echoes the same orderId", async () => {
  const url = await start();
  const body = valid();
  const res = await order(url, body);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { orderId: body.orderId, status: "accepted" });
});

test("lists recent orders with time, keeps the last 100, stores a retry once", async () => {
  const url = await start();
  const first = valid();
  const before = Date.now();
  await order(url, first);
  await order(url, first);
  let recent = await (await fetch(`${url}/orders/recent`)).json();
  assert.equal(recent.length, 1);
  assert.deepEqual(Object.keys(recent[0]), ["orderId", "cafe", "item", "at"]);
  assert.ok(recent[0].at >= before);

  for (let i = 0; i < 105; i++) await order(url, valid());
  recent = await (await fetch(`${url}/orders/recent`)).json();
  assert.equal(recent.length, 100);
  assert.ok(!recent.some((o) => o.orderId === first.orderId));
});

test("rejects bad or too large requests", async () => {
  const url = await start();
  assert.equal((await order(url, "{")).status, 400);
  assert.equal((await order(url, null)).status, 400);
  assert.equal((await order(url, { ...valid(), orderId: "1" })).status, 400);
  assert.equal((await order(url, { ...valid(), cafe: "" })).status, 400);
  assert.equal((await order(url, { ...valid(), cafe: "x".repeat(61) })).status, 400);
  assert.equal((await order(url, { ...valid(), item: "pizza" })).status, 400);
  assert.equal((await order(url, { ...valid(), cafe: "x".repeat(5000) })).status, 413);
  assert.equal((await fetch(`${url}/nope`)).status, 404);
});

test("allows the phone page and callers without Origin, refuses other sites", async () => {
  const url = await start();
  const phone = await order(url, valid(), { origin: ORIGIN });
  assert.equal(phone.status, 200);
  assert.equal(phone.headers.get("access-control-allow-origin"), ORIGIN);

  const watcher = await order(url, valid());
  assert.equal(watcher.status, 200);
  assert.equal(watcher.headers.get("access-control-allow-origin"), null);

  const evil = await order(url, valid(), { origin: "https://evil.test" });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get("access-control-allow-origin"), null);
});

test("stops by itself when the control program is gone", async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./orders.mjs", import.meta.url))], {
    env: { ...process.env, ORDERS_PORT: "0" },
    stdio: ["ignore", "pipe", "ignore", "ipc"],
  });
  await once(child.stdout, "data");
  const exited = once(child, "exit");
  child.disconnect();
  const [code] = await exited;
  assert.equal(code, 0);
});

test("limits repeated orders", async () => {
  const url = await start({ limit: 2 });
  await order(url, valid());
  await order(url, valid());
  assert.equal((await order(url, valid())).status, 429);
});
