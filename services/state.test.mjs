import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { registrationMessage } from "../screens/phone/message.js";
import { witnessMessage, witnessOrderId } from "../screens/phone/witness.js";
import { Status } from "./chain.mjs";
import { openRegistry } from "./registry.mjs";
import { createApp } from "./server.mjs";
import { createWitness } from "./witness.mjs";
import { createChainReader, createFeed, createOrderFilter, createOrdersReader, createState, createWatcherLog, readControlEvents } from "./state.mjs";

const dir = mkdtempSync(join(tmpdir(), "uptime-bond-state-"));
const servers = [];
after(() => { servers.forEach((s) => s.close()); rmSync(dir, { recursive: true, force: true }); });
let n = 0;
const path = () => join(dir, String(++n));
const listen = async (server) => {
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
};
const addr = (i) => `0x${i.toString(16).padStart(40, "0")}`;
const WATCHERS = [addr(101), addr(102), addr(103)];
const T0 = 1_800_000_000; // time of block 0, in seconds; a block every 400 ms
const blockMs = (b) => T0 * 1000 + b * 400;

function fakeSource() {
  const s = {
    headBlock: 0, logs: [], outage: null, id: 0, ranges: [],
    async head() { return BigInt(s.headBlock); },
    async block(b) { return { timestamp: Math.floor(blockMs(Number(b)) / 1000) }; },
    async events(from, to) {
      s.ranges.push([from, to]);
      return s.logs.filter((l) => BigInt(l.block) >= from && BigInt(l.block) <= to).map((l) => ({ ...l }));
    },
    async read() { return { bond: 3n * 10n ** 18n, lockUntil: 1797700000n, id: s.id, outage: s.outage }; },
    async watchers() { return WATCHERS; },
  };
  return s;
}
// Outage 1: opened at block 1000, decided at 1005, customers 1 and 2 paid at 1010 and 1015.
function downOutage(source) {
  const tx = (b) => `0x${b}`;
  source.logs.push(
    { type: "OutageOpened", id: 1, tx: tx(1000), block: 1000, who: WATCHERS[2] },
    { type: "VoteCast", id: 1, tx: tx(1000), block: 1000, who: WATCHERS[2], isDown: true },
    { type: "VoteCast", id: 1, tx: tx(1005), block: 1005, who: WATCHERS[0], isDown: true },
    { type: "OutageDecided", id: 1, tx: tx(1005), block: 1005, isDown: true },
    { type: "Paid", id: 1, tx: tx(1010), block: 1010, who: addr(1), amount: "0.01" },
    { type: "Paid", id: 1, tx: tx(1015), block: 1015, who: addr(2), amount: "0.01" },
  );
  source.id = 1;
  source.outage = { status: Status.Down, recovered: false, customerCount: 2, nextIndex: 2, amountEach: 10n ** 16n };
  source.headBlock = 1020;
}
function reader(source, { file = path(), control = [], now = () => blockMs(source.headBlock) } = {}) {
  const feed = createFeed();
  return { file, feed, chain: createChainReader({ source, file, firstBlock: 0, feed, nameOf: (a) => `name ${Number(a)}`, controlEvents: () => control, now }) };
}

test("shows a finished payout with real votes, counts and times", async () => {
  const source = fakeSource();
  downOutage(source);
  const { chain, feed } = reader(source, { control: [{ type: "up", at: 1 }, { type: "down", at: blockMs(1005) - 3200 }] });
  await chain.tick(); await chain.tick();
  const { bond, outage } = chain.view();
  assert.deepEqual(bond, { amount: "3.0", lockUntil: 1797700000 });
  assert.deepEqual(outage.votes, [{ watcher: 3, isDown: true, tx: "0x1000" }, { watcher: 1, isDown: true, tx: "0x1005" }]);
  assert.equal(outage.status, "down");
  assert.equal(outage.customers, 2);
  assert.equal(outage.paid, 2);
  assert.equal(outage.amountEach, "0.01");
  assert.ok(Math.abs(outage.detectMs - 3200) <= 400, `detectMs ${outage.detectMs}`);
  assert.ok(Math.abs(outage.payoutMs - 4000) <= 400, `payoutMs ${outage.payoutMs}`);
  assert.deepEqual(feed.items.map((f) => [f.type, f.name, f.amount, f.tx]), [["paid", "name 1", "0.01", "0x1010"], ["paid", "name 2", "0.01", "0x1015"]]);
  assert.ok(source.ranges.every(([from, to]) => to - from < 100n));
});
test("numbers that are not known yet stay null", async () => {
  const source = fakeSource();
  downOutage(source);
  source.headBlock = 5000; // more than one round of reading
  const { chain } = reader(source);
  assert.equal(chain.view(), null);
  await chain.tick();
  const { outage } = chain.view();
  assert.deepEqual([outage.votes, outage.paid, outage.detectMs, outage.payoutMs], [null, null, null, null]);
  for (let i = 0; i < 5; i++) await chain.tick();
  assert.equal(chain.view().outage.paid, 2);
  assert.equal(chain.view().outage.detectMs, null); // the stop button was not recorded
});
test("the detection time needs the stop button as the last event before the outage", async () => {
  for (const control of [
    [{ type: "down", at: blockMs(900) }, { type: "up", at: blockMs(950) }],
    [{ type: "crashed", at: blockMs(990) }],
    [{ type: "down", at: blockMs(1200) }],
  ]) {
    const source = fakeSource();
    downOutage(source);
    const { chain } = reader(source, { control });
    await chain.tick(); await chain.tick();
    assert.equal(chain.view().outage.detectMs, null);
  }
});
test("no payout time before the last payment, and failed payments are not counted as paid", async () => {
  const source = fakeSource();
  downOutage(source);
  source.logs.at(-1).type = "PaymentFailed";
  source.outage.nextIndex = 1;
  source.headBlock = 1012;
  const { chain, feed } = reader(source);
  await chain.tick(); await chain.tick();
  assert.equal(chain.view().outage.payoutMs, null);
  source.outage.nextIndex = 2;
  source.headBlock = 1020;
  await chain.tick();
  assert.equal(chain.view().outage.paid, 1);
  assert.ok(Math.abs(chain.view().outage.payoutMs - 2000) <= 400);
  assert.deepEqual(feed.items.map((f) => f.type), ["paid", "failed"]);
});
test("a restart continues from the saved block and does not replay old payments", async () => {
  const source = fakeSource();
  downOutage(source);
  const first = reader(source);
  await first.chain.tick(); await first.chain.tick();
  source.ranges.length = 0;
  source.headBlock = 1050;
  const second = reader(source, { file: first.file });
  await second.chain.tick();
  assert.equal(source.ranges[0][0], 1021n);
  assert.equal(second.chain.view().outage.paid, 2);
  assert.deepEqual(second.feed.items, []);
  const late = reader(source, { now: () => blockMs(1050) + 3_600_000 });
  await late.chain.tick(); await late.chain.tick();
  assert.deepEqual(late.feed.items, []);
});
test("an old payment is not shown as the payment of a new outage", async () => {
  const source = fakeSource();
  downOutage(source);
  const { chain } = reader(source);
  await chain.tick(); await chain.tick();
  assert.deepEqual(chain.paymentOf(addr(1).toUpperCase().replace("0X", "0x")), { amount: "0.01", tx: "0x1010" });
  assert.equal(chain.paymentOf(addr(3)), null);
  source.id = 2;
  source.outage = { ...source.outage, nextIndex: 0 };
  source.headBlock = 1030;
  await chain.tick();
  assert.equal(chain.paymentOf(addr(1)), null);
  source.outage = { ...source.outage, status: Status.Expired };
  await chain.tick();
  assert.equal(chain.view().outage.status, "expired");
  assert.equal(chain.view().outage.amountEach, null);
  assert.equal(chain.paymentOf(addr(1)).tx, "0x1010");
});

// One watcher that sends its records every 2 seconds, on a clock we control.
function filterSetup() {
  const clock = { t: 1_000_000 };
  const shown = [];
  const filter = createOrderFilter({ show: (o) => shown.push(o.orderId), now: () => clock.t, startedAt: 0 });
  filter.addOrders([]);
  const recent = [];
  const order = (id) => { recent.push({ orderId: id, cafe: "x", at: clock.t }); filter.addOrders([...recent]); };
  const batch = (w, ids = []) => filter.addChecks(w, [...ids, `other-${clock.t}`].map((orderId) => ({ orderId, at: clock.t, ok: true, reason: null })));
  return { clock, shown, filter, order, batch };
}
test("an order waits for the watchers' records and a test order never appears", () => {
  const { clock, shown, filter, order, batch } = filterSetup();
  batch("a"); batch("b");
  order("real"); order("test");
  filter.release();
  assert.deepEqual(shown, []);
  for (let i = 0; i < 5; i++) {
    clock.t += 2000;
    batch("a");
    assert.deepEqual(shown, [], "b has not reported yet");
    if (i === 4) break;
  }
  batch("b", ["test"]);
  for (let i = 0; i < 4; i++) { clock.t += 2000; batch("a"); batch("b"); }
  assert.deepEqual(shown, ["real"]);
});
test("a replayed batch clears nothing", () => {
  const { clock, shown, filter, order } = filterSetup();
  const old = [{ orderId: "old", at: 5, ok: true, reason: null }];
  filter.addChecks("a", old);
  order("test");
  for (let i = 0; i < 10; i++) { clock.t += 2000; filter.addChecks("a", old); }
  assert.deepEqual(shown, []);
});
test("without any watcher no order is shown", () => {
  const { clock, shown, filter, order } = filterSetup();
  order("unknown");
  clock.t += 30_000;
  filter.release();
  assert.deepEqual(shown, []);
});
test("a watcher that is switched off does not block the feed for ever", () => {
  const { clock, shown, order, batch } = filterSetup();
  batch("a"); batch("b");
  for (let i = 0; i < 31; i++) { clock.t += 2000; batch("a"); }
  order("real");
  for (let i = 0; i < 4; i++) { clock.t += 2000; batch("a"); }
  assert.deepEqual(shown, ["real"]);
});

test("service is unknown, up or down from real answers", async () => {
  let answer = 200;
  const url = await listen(createServer((req, res) => { res.writeHead(answer); res.end("[]"); }));
  const control = [];
  const make = (u) => createOrdersReader({ url: u, filter: { addOrders() {}, release() {} }, controlEvents: () => control });
  const orders = make(url);
  assert.equal(orders.service(), "unknown");
  await orders.tick();
  assert.equal(orders.service(), "up");
  answer = 500;
  await orders.tick();
  assert.equal(orders.service(), "up"); // one failure is not enough
  await orders.tick();
  assert.equal(orders.service(), "down");
  const never = make("http://127.0.0.1:1");
  await never.tick(); await never.tick();
  assert.equal(never.service(), "unknown");
  control.push({ type: "down", at: 1 });
  await never.tick();
  assert.equal(never.service(), "down");
});
test("reads control events and skips a half-written line", () => {
  const file = path();
  assert.deepEqual(readControlEvents(file), []);
  writeFileSync(file, '{"type":"up","at":1}\n{"type":"down","at":2}\n{"ty');
  assert.deepEqual(readControlEvents(file).map((e) => e.type), ["up", "down"]);
});

test("watcher logs need an approved watcher and its signature", async () => {
  const [good, other] = [1, 2].map(() => privateKeyToAccount(generatePrivateKey()));
  const logDir = path();
  const got = [];
  let watchers = null;
  const accept = createWatcherLog({ dir: logDir, getWatchers: () => watchers, onChecks: (a, c) => got.push([a, c.length]) });
  const body = async (account, checks) => ({ watcher: account.address, checks, signature: await account.signMessage({ message: JSON.stringify(checks) }) });
  const checks = [{ orderId: randomUUID(), at: Date.now(), ok: false, reason: "timeout" }];
  assert.equal(await accept(await body(good, checks)), 503);
  watchers = [good.address.toLowerCase()];
  assert.equal(await accept(await body(good, checks)), 200);
  assert.equal(await accept(await body(good, checks)), 200); // a retry is stored once
  assert.equal(await accept(await body(other, checks)), 403);
  assert.equal(await accept({ ...(await body(good, checks)), checks: [{ ...checks[0], ok: true }] }), 401);
  for (const bad of [null, {}, await body(good, []), await body(good, [{ ...checks[0], orderId: "x" }]), await body(good, [{ ...checks[0], at: "1" }])]) {
    assert.equal(await accept(bad), 400);
  }
  const files = readdirSync(logDir);
  const stored = files.flatMap((f) => JSON.parse(readFileSync(join(logDir, f), "utf8")));
  assert.ok(files.every((f) => f.endsWith(".json")));
  assert.deepEqual(stored, [await body(good, checks)]);
  assert.deepEqual(got[0], [good.address.toLowerCase(), 1]);
});

test("the server answers /state, /me with payment, /watcher-log and the stage files", async () => {
  const source = fakeSource();
  const watcher = privateKeyToAccount(generatePrivateKey());
  source.watchers = async () => [watcher.address.toLowerCase(), ...WATCHERS.slice(1)];
  const registry = openRegistry(path(), 150);
  const state = createState({
    env: "rehearsal", registry, source, firstBlock: 0, eventsFile: path(), logDir: path(),
    controlFile: path(), ordersUrl: "http://127.0.0.1:1", now: () => blockMs(source.headBlock),
  });
  const url = await listen(createApp({ registry, origins: ["https://phone.test"], state }));
  const get = (p) => fetch(url + p);

  assert.deepEqual(await (await get("/state")).json(), {
    env: "rehearsal", service: "unknown", bond: null, registered: { count: 0, onchain: 0, capacity: 150 }, outage: null, feed: [],
  });

  const phone = privateKeyToAccount(generatePrivateKey());
  const registration = JSON.stringify({ address: phone.address, signature: await phone.signMessage({ message: registrationMessage(phone.address) }) });
  for (let i = 0; i < 2; i++) await fetch(`${url}/register`, { method: "POST", body: registration });
  downOutage(source);
  source.logs.find((l) => l.type === "Paid").who = phone.address.toLowerCase();
  await state.chain.tick(); await state.chain.tick();
  const me = await (await get(`/me?address=${phone.address}`)).json();
  assert.deepEqual(me.payment, { amount: "0.01", tx: "0x1010" });
  const s = await (await get("/state")).json();
  assert.deepEqual(s.feed.map((f) => [f.seq, f.type, f.name]), [[1, "joined", me.name], [2, "paid", me.name], [3, "paid", null]]);
  assert.equal(s.outage.paid, 2);

  const checks = Array.from({ length: 200 }, () => ({ orderId: randomUUID(), at: Date.now(), ok: false, reason: "no-internet" }));
  const log = { watcher: watcher.address, checks, signature: await watcher.signMessage({ message: JSON.stringify(checks) }) };
  const post = (b) => fetch(`${url}/watcher-log`, { method: "POST", body: JSON.stringify(b) });
  assert.equal((await post(log)).status, 200);
  assert.equal((await post({ ...log, signature: "0x" })).status, 401);

  const page = await get("/stage");
  assert.equal(page.url, `${url}/stage/`);
  assert.match(await page.text(), /Kesinti Kefili/);
  assert.match((await get("/stage/stage.js")).headers.get("content-type"), /javascript/);
  for (const bad of ["/stage/..%2fphone%2fapp.js", "/stage/%2e%2e/%2e%2e/package.json", "/stage/missing.js", "/stage/stage"]) assert.equal((await get(bad)).status, 404);
});
test("only names that we gave out reach the stage", async () => {
  let recent = [];
  const url = await listen(createServer((req, res) => res.end(JSON.stringify(recent))));
  const registry = openRegistry(path(), 150);
  const name = registry.add(addr(1)).name;
  const source = fakeSource();
  const watcher = privateKeyToAccount(generatePrivateKey());
  source.watchers = async () => [watcher.address.toLowerCase()];
  const clock = { t: 1_800_000_000_000 };
  const state = createState({
    env: "stage", registry, source, firstBlock: 0, eventsFile: path(), logDir: path(), controlFile: path(), ordersUrl: url, now: () => clock.t,
  });
  await state.chain.tick(); await state.orders.tick();
  recent = [name, "Kötü Söz 1", "Neşeli Çaydanlık 2"].map((cafe) => ({ orderId: randomUUID(), cafe, item: "cay", at: clock.t }));
  await state.orders.tick();
  for (let i = 0; i < 12; i++) {
    clock.t += 2000;
    const checks = [{ orderId: randomUUID(), at: clock.t, ok: true, reason: null }];
    assert.equal(await state.acceptLog({ watcher: watcher.address, checks, signature: await watcher.signMessage({ message: JSON.stringify(checks) }) }), 200);
    // The order list is read again every second; keep one real order fresh after the start-up wait.
    if (i === 8) { recent = [...recent, ...["Kötü Söz 1", name].map((cafe) => ({ orderId: randomUUID(), cafe, item: "cay", at: clock.t }))]; await state.orders.tick(); }
  }
  assert.ok(state.snapshot().feed.length >= 1);
  assert.ok(state.snapshot().feed.every((f) => f.type === "order" && f.name === name));
});

test("hall witness: /state.witness, POST /witness, and the phones' witness orders stay off the stage", async () => {
  let recent = [];
  const ordersUrl = await listen(createServer((req, res) => res.end(JSON.stringify(recent))));
  const registry = openRegistry(path(), 150);
  const phone = privateKeyToAccount(generatePrivateKey());
  const witnessName = registry.add(phone.address).name;
  const otherName = registry.add(addr(1)).name;
  const clock = { t: 1_800_000_000_000 };
  const source = fakeSource();
  const watcher = privateKeyToAccount(generatePrivateKey());
  source.watchers = async () => [watcher.address.toLowerCase()];
  source.id = 1;
  source.outage = { status: Status.Open, recovered: false, openedAt: BigInt(clock.t / 1000), downVotes: 1, upVotes: 0, customerCount: 2, nextIndex: 0, amountEach: 0n };
  const bond = addr(9);
  const witness = createWitness({ registry, chainId: 10143, contract: bond, now: () => clock.t, log: () => {}, setTimer: () => {} });
  const state = createState({
    env: "stage", registry, source, firstBlock: 0, eventsFile: path(), logDir: path(), controlFile: path(), ordersUrl, witness, now: () => clock.t,
  });
  const url = await listen(createApp({ registry, origins: [], state }));
  await state.chain.tick(); await state.orders.tick();

  const summary = async () => (await (await fetch(`${url}/state`)).json()).witness;
  assert.deepEqual(await summary(), { chainId: 10143, contract: bond, outageId: 1, open: true, total: 0, failed: 0 });

  const orderId = witnessOrderId({ chainId: 10143, contract: bond, outageId: 1, cafe: witnessName });
  const signature = await phone.signMessage({ message: witnessMessage({ chainId: 10143, contract: bond, outageId: 1, orderId, ok: false }) });
  const post = (body) => fetch(`${url}/witness`, { method: "POST", body: JSON.stringify(body) });
  const res = await post({ address: phone.address, outageId: 1, orderId, ok: false, signature });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "accepted" });
  assert.equal((await post({ address: phone.address, outageId: 1, orderId, ok: true, signature })).status, 401);
  assert.deepEqual(await summary(), { chainId: 10143, contract: bond, outageId: 1, open: true, total: 1, failed: 1 });

  // The witness order and a real order reach the order system after the start-up wait; only the real one
  // reaches the stage.
  await state.orders.tick();
  for (let i = 0; i < 12; i++) {
    clock.t += 2000;
    const checks = [{ orderId: randomUUID(), at: clock.t, ok: true, reason: null }];
    assert.equal(await state.acceptLog({ watcher: watcher.address, checks, signature: await watcher.signMessage({ message: JSON.stringify(checks) }) }), 200);
    if (i === 8) {
      recent = [{ orderId, cafe: witnessName, item: "cay", at: clock.t }, { orderId: randomUUID(), cafe: otherName, item: "cay", at: clock.t }];
      await state.orders.tick();
    }
  }
  assert.deepEqual(state.snapshot().feed.map((f) => [f.type, f.name]), [["order", otherName]]);
});

test("without a witness /state has no witness field and POST /witness is refused", async () => {
  const registry = openRegistry(path(), 150);
  const state = createState({ env: "stage", registry, source: fakeSource(), firstBlock: 0, eventsFile: path(), logDir: path(), controlFile: path(), ordersUrl: "http://127.0.0.1:1" });
  const url = await listen(createApp({ registry, origins: [], state }));
  assert.equal("witness" in (await (await fetch(`${url}/state`)).json()), false);
  assert.equal((await fetch(`${url}/witness`, { method: "POST", body: "{}" })).status, 404);
});
