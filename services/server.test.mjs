import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { registrationMessage } from "../screens/phone/message.js";
import { cafeName, openRegistry } from "./registry.mjs";
import { createApp } from "./server.mjs";

const ORIGIN = "https://phone.test";
const dir = mkdtempSync(join(tmpdir(), "uptime-bond-"));
const servers = [];
after(() => { servers.forEach((s) => s.close()); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
async function start({ capacity = 150, file = join(dir, `${++n}.json`), limit } = {}) {
  const app = createApp({ registry: openRegistry(file, capacity), origins: [ORIGIN], limit });
  servers.push(app);
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  return { file, url: `http://127.0.0.1:${app.address().port}` };
}
async function phone() {
  const account = privateKeyToAccount(generatePrivateKey());
  return { address: account.address, signature: await account.signMessage({ message: registrationMessage(account.address) }) };
}
const register = (url, body, origin = ORIGIN) => fetch(`${url}/register`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });

test("registers a phone and keeps the same name on repeat", async () => {
  const { url } = await start();
  const body = await phone();
  const first = await (await register(url, body)).json();
  const second = await (await register(url, body)).json();
  assert.equal(first.name, cafeName(1));
  assert.equal(first.onchain, false);
  assert.deepEqual(second, first);
});
test("rejects a signature made by another key", async () => {
  const { url } = await start();
  const [a, b] = [await phone(), await phone()];
  assert.equal((await register(url, { address: a.address, signature: b.signature })).status, 401);
  assert.equal((await register(url, { address: a.address })).status, 401);
});
test("rejects bad input", async () => {
  const { url } = await start();
  assert.equal((await register(url, { address: "x" })).status, 400);
  assert.equal((await register(url, null)).status, 400);
  assert.equal((await register(url, { address: "x".repeat(5000) })).status, 400);
});
test("rejects other sites", async () => {
  const { url } = await start();
  const res = await register(url, await phone(), "https://evil.test");
  assert.equal(res.status, 403);
  assert.equal(res.headers.get("access-control-allow-origin"), null);
});
test("stops at capacity but still knows earlier phones", async () => {
  const { url } = await start({ capacity: 1 });
  const body = await phone();
  assert.equal((await register(url, body)).status, 200);
  assert.equal((await register(url, await phone())).status, 409);
  assert.equal((await register(url, body)).status, 200);
});
test("150 phones at once get 150 different names, survive a restart, store no extra data", async () => {
  const { url, file } = await start();
  const phones = await Promise.all(Array.from({ length: 150 }, phone));
  const replies = await Promise.all(phones.map(async (p) => (await register(url, p)).json()));
  assert.equal(new Set(replies.map((r) => r.name)).size, 150);
  const again = await start({ file });
  const me = await (await fetch(`${again.url}/me?address=${phones[42].address}`, { headers: { origin: ORIGIN } })).json();
  assert.equal(me.name, replies[42].name);
  const saved = JSON.parse(readFileSync(file, "utf8")).customers;
  assert.deepEqual(Object.keys(saved[0]), ["address", "name", "onchain", "registeredAt"]);
});
test("limits repeated calls", async () => {
  const { url } = await start({ limit: 2 });
  const body = await phone();
  await register(url, body); await register(url, body);
  assert.equal((await register(url, body)).status, 429);
});
test("never overwrites a damaged file", () => {
  const file = join(dir, "damaged.json");
  writeFileSync(file, "{");
  assert.throws(() => openRegistry(file, 150));
  assert.equal(readFileSync(file, "utf8"), "{");
});

test("serves the report page and only published reports", async () => {
  const reportsDir = mkdtempSync(join(dir, "reports-"));
  mkdirSync(join(reportsDir, "stage"));
  writeFileSync(join(reportsDir, "stage", "outage-1-part-1.json"), '{"part":1}\n');
  writeFileSync(join(reportsDir, "stage", "outage-1-part-2.json.0123456789abcdef.pending"), "draft");
  writeFileSync(join(reportsDir, "stage", "outage-2-part-1.unpublished.json"), "draft");
  const app = createApp({ registry: openRegistry(join(dir, `${++n}.json`), 150), origins: [ORIGIN], reportsDir });
  servers.push(app);
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${app.address().port}`;
  const get = (p) => fetch(url + p);

  const page = await get("/report?env=stage&outage=1&part=1");
  assert.equal(page.url, `${url}/report/?env=stage&outage=1&part=1`);
  assert.match(await page.text(), /Kesinti raporu/);
  assert.match((await get("/report/report.js")).headers.get("content-type"), /javascript/);
  assert.equal((await (await get("/report/config.json")).json()).reports, "/reports/");

  const report = await get("/reports/stage/outage-1-part-1.json");
  assert.equal(report.status, 200);
  assert.equal(await report.text(), '{"part":1}\n'); // the exact bytes, so the fingerprint still matches
  assert.equal(report.headers.get("cache-control"), "no-store");
  for (const bad of [
    "/reports/stage/outage-1-part-2.json",
    "/reports/stage/outage-1-part-2.json.0123456789abcdef.pending",
    "/reports/stage/outage-2-part-1.unpublished.json",
    "/reports/other/outage-1-part-1.json",
    "/reports/stage/..%2f..%2fpackage.json",
    "/reports/stage/outage-1-part-3.json",
  ]) assert.equal((await get(bad)).status, 404, bad);
});
