import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Status, connectContract, createWatcher, hideSecret, parseInternetChecks } from "./watcher.mjs";

// --- A fake order system whose behaviour the test switches.
let mode = "up";
let menuUp = true;
let strictMenu = false; // when on, only items from the menu are accepted, like the real order system
let MENU = [{ id: "latte", name: "Latte", price: 110 }];
const received = [];
const orders = createServer((req, res) => {
  if (req.url === "/menu") {
    if (!menuUp) { res.writeHead(503); return res.end("{}"); }
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(MENU));
  }
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const order = JSON.parse(body);
    received.push({ order, headers: req.headers });
    if (mode === "reset") return req.socket.destroy();
    if (mode === "slow") return setTimeout(() => res.end("{}"), 300);
    if (mode === "error") { res.writeHead(503); return res.end("{}"); }
    if (strictMenu && !MENU.some((m) => m.id === order.item)) { res.writeHead(400); return res.end("{}"); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ orderId: mode === "mismatch" ? crypto.randomUUID() : order.orderId, status: "accepted" }));
  });
});
let ordersUrl;
before(() => new Promise((resolve) => orders.listen(0, "127.0.0.1", () => { ordersUrl = `http://127.0.0.1:${orders.address().port}`; resolve(); })));
after(() => orders.close());

// --- A fake chain that follows the UptimeBond voting rules.
let t;
const now = () => t;
const err = (reason, extra = {}) => Object.assign(new Error(reason), { reason }, extra);
function fakeChain() {
  const chain = { next: 1n, outages: new Map(), votes: new Map(), recoveries: new Map(), reads: 0, calls: [], beforeRead: null };
  const readHook = async () => { chain.reads++; if (chain.beforeRead) await chain.beforeRead(); };
  chain.as = (who) => ({
    async nextOutageId() { await readHook(); return chain.next; },
    async getOutage(id) { return { ...(chain.outages.get(id) ?? { status: 0, recovered: false, openedAt: 0n }) }; },
    async vote(id, isDown) {
      chain.calls.push({ who, fn: "vote", id, isDown });
      const nowS = BigInt(Math.floor(t / 1000));
      if (id === chain.next) {
        if (!isDown) throw err("MustOpenWithDown");
        const prev = chain.outages.get(id - 1n);
        if (prev?.status === Status.Open && nowS < prev.openedAt + 60n) throw err("OutageInProgress");
        if (prev?.status === Status.Down && !prev.recovered) throw err("OutageInProgress");
        chain.next += 1n;
        chain.outages.set(id, { status: Status.Open, recovered: false, openedAt: nowS, down: 0, up: 0 });
      }
      const o = chain.outages.get(id);
      if (!o) throw err("WrongOutage");
      if (o.status !== Status.Open || nowS >= o.openedAt + 60n) throw err("VotingClosed");
      const key = `${id}:${who}`;
      if (chain.votes.has(key)) throw err("AlreadyVoted");
      chain.votes.set(key, isDown);
      if (isDown) o.down++; else o.up++;
      if (o.down >= 2) o.status = Status.Down;
      else if (o.up >= 2) o.status = Status.Rejected;
      return `0xvote${id}${who}`;
    },
    async confirmRecovery(id) {
      chain.calls.push({ who, fn: "confirmRecovery", id });
      const o = chain.outages.get(id);
      if (o?.status !== Status.Down) throw err("NotDown");
      if (o.recovered) throw err("AlreadyRecovered");
      const key = `${id}:${who}`;
      if (chain.recoveries.has(key)) throw err("AlreadyVoted");
      chain.recoveries.set(key, true);
      if ([...chain.recoveries.keys()].filter((k) => k.startsWith(`${id}:`)).length >= 2) o.recovered = true;
      return `0xrecover${id}${who}`;
    },
  });
  return chain;
}

let internet;
function watcher(chain, who = "a", extra = {}) {
  return createWatcher({
    ordersUrl,
    contract: chain.as(who),
    address: who,
    signLog: async () => "0xsig",
    sendLog: async () => {},
    internetOk: async () => internet,
    now,
    log: () => {},
    timeoutMs: 100,
    ...extra,
  });
}
// One check per simulated second; chain work is awaited so the tests stay in step.
async function ticks(w, n) {
  const out = [];
  for (let i = 0; i < n; i++) { out.push(await w.tick()); await w.settle(); t += 1000; }
  return out;
}
async function together(list, n) {
  for (let i = 0; i < n; i++) {
    await Promise.all(list.map((w) => w.tick()));
    await Promise.all(list.map((w) => w.settle()));
    t += 1000;
  }
}
const votes = (chain, who) => chain.calls.filter((c) => c.fn === "vote" && (!who || c.who === who));
const recoveries = (chain) => chain.calls.filter((c) => c.fn === "confirmRecovery");

beforeEach(() => {
  mode = "up"; menuUp = true; strictMenu = false; MENU = [{ id: "latte", name: "Latte", price: 110 }]; received.length = 0; internet = true; t = 1_797_700_000_000;
});

test("each check is an ordinary order with a fresh orderId that must come back", async () => {
  const w = watcher(fakeChain());
  const [a, b] = await ticks(w, 2);
  assert.equal(a.ok, true);
  assert.equal(a.reason, null);
  assert.notEqual(a.orderId, b.orderId);
  assert.deepEqual(Object.keys(received[0].order), ["orderId", "cafe", "item"]);
  assert.match(received[0].order.cafe, /^\S+ \S+ \d+$/);
  assert.equal(received[0].headers.origin, undefined);
  assert.deepEqual(Object.keys(a), ["orderId", "at", "ok", "reason"]);
});

test("a wrong orderId, an error, a timeout or a closed connection is a failure", async () => {
  const w = watcher(fakeChain(), "a", { chainPollMs: 1e9 });
  for (const [m, reason] of [["mismatch", "mismatch"], ["error", "status 503"], ["slow", "timeout"], ["reset", "network"]]) {
    mode = m;
    const [r] = await ticks(w, 1);
    assert.equal(r.ok, false, m);
    assert.equal(r.reason, reason, m);
  }
});

test("one failure does not vote, the second opens a new outage, later failures do not vote again", async () => {
  const chain = fakeChain();
  const w = watcher(chain);
  mode = "error";
  await ticks(w, 1);
  assert.equal(votes(chain).length, 0);
  await ticks(w, 1);
  assert.deepEqual(votes(chain).map(({ id, isDown }) => [id, isDown]), [[1n, true]]);
  await ticks(w, 10);
  assert.equal(votes(chain).length, 1);
});

test("does not vote when its own internet is broken, and says so in its log", async () => {
  const chain = fakeChain();
  const w = watcher(chain);
  internet = false;
  mode = "reset";
  await ticks(w, 2);
  assert.equal(votes(chain).length, 0);
  assert.equal(w.pending.at(-1).reason, "no-internet");
  assert.equal(w.state().offline, true);
});

test("says 'no internet' also when the chain cannot be reached either", async () => {
  const chain = fakeChain();
  const lines = [];
  const w = watcher(chain, "a", { log: (l) => lines.push(l) });
  internet = false;
  mode = "reset";
  // With the whole internet gone, the RPC fails too.
  chain.beforeRead = async () => { throw new Error("fetch failed"); };
  await ticks(w, 6);
  assert.equal(votes(chain).length, 0);
  assert.ok(w.pending.some((c) => c.reason === "no-internet"), "a signed record says no-internet");
  assert.equal(w.state().offline, true);
  assert.ok(lines.some((l) => l.startsWith("bağlantım yok")));
  // Internet back, service still down: it votes, and records stop saying no-internet.
  internet = true;
  chain.beforeRead = null;
  await ticks(w, 2);
  assert.equal(votes(chain).length, 1);
  assert.equal(w.state().offline, false);
  assert.equal(w.pending.at(-1).reason === "no-internet", false);
});

test("joins an outage another watcher opened instead of opening a new one", async () => {
  const chain = fakeChain();
  await chain.as("b").vote(1n, true);
  const w = watcher(chain);
  mode = "error";
  await ticks(w, 2);
  assert.deepEqual(votes(chain, "a").map((v) => v.id), [1n]);
  assert.equal(chain.outages.get(1n).status, Status.Down);
});

test("two watchers voting at the same moment reach a decision without trouble", async () => {
  const chain = fakeChain();
  mode = "error";
  await together([watcher(chain, "a"), watcher(chain, "b")], 2);
  assert.equal(chain.next, 2n);
  assert.equal(chain.outages.get(1n).status, Status.Down);
});

test("a lost race is read again and voted on at the next poll", async () => {
  const chain = fakeChain();
  const original = chain.as;
  let first = true;
  chain.as = (who) => ({ ...original(who), vote: async (...args) => {
    if (first) { first = false; throw err("WrongOutage"); }
    return original(who).vote(...args);
  } });
  const w = watcher(chain);
  mode = "error";
  await ticks(w, 2);
  assert.equal(chain.outages.size, 0);
  await ticks(w, 5);
  assert.equal(chain.outages.get(1n)?.status, Status.Open);
});

test("votes up when another watcher says down but orders pass", async () => {
  const chain = fakeChain();
  await chain.as("b").vote(1n, true);
  const w = watcher(chain);
  await ticks(w, 3);
  assert.deepEqual(votes(chain, "a").map((v) => v.isDown), [false]);
});

test("never votes up on an old result: the service fell while the chain was read", async () => {
  const chain = fakeChain();
  await chain.as("b").vote(1n, true);
  const w = watcher(chain);
  await ticks(w, 1);
  chain.beforeRead = async () => { mode = "error"; };
  await ticks(w, 2);
  assert.deepEqual(votes(chain, "a"), []);
});

test("never votes down on an old result: the service came back while the chain was read", async () => {
  const chain = fakeChain();
  const w = watcher(chain);
  mode = "error";
  await ticks(w, 1);
  chain.beforeRead = async () => { mode = "up"; };
  await ticks(w, 1);
  assert.deepEqual(votes(chain, "a"), []);
});

test("does not reopen again and again after its outage was rejected", async () => {
  const chain = fakeChain();
  const w = watcher(chain);
  mode = "error";
  await ticks(w, 2);
  await chain.as("b").vote(1n, false);
  await chain.as("c").vote(1n, false);
  await ticks(w, 30);
  assert.equal(votes(chain, "a").length, 1);
  await ticks(w, 35);
  assert.equal(chain.next, 3n);
});

test("keeps the wait when the vote went out but its receipt was lost", async () => {
  const chain = fakeChain();
  const original = chain.as;
  chain.as = (who) => ({ ...original(who), vote: async (...args) => {
    await original(who).vote(...args); // it lands on chain...
    throw err(undefined, { sent: true }); // ...but the receipt never comes
  } });
  const w = watcher(chain);
  mode = "error";
  await ticks(w, 2);
  assert.equal(chain.next, 2n);
  await original("b").vote(1n, false);
  await original("c").vote(1n, false);
  await ticks(w, 30);
  assert.equal(chain.next, 2n, "no new outage within the wait");
});

test("opens a second outage at once after a recovered one", async () => {
  const chain = fakeChain();
  const [a, b] = [watcher(chain, "a"), watcher(chain, "b")];
  mode = "error";
  await together([a, b], 2);
  mode = "up";
  await together([a, b], 4);
  assert.equal(chain.outages.get(1n).recovered, true);

  mode = "error";
  await ticks(a, 2);
  assert.equal(chain.next, 3n, "outage 2 opened within 2 seconds");
});

test("confirms recovery after 3 good checks in a row, once", async () => {
  const chain = fakeChain();
  const [a, b] = [watcher(chain, "a"), watcher(chain, "b")];
  mode = "error";
  await together([a, b], 2);
  assert.equal(chain.outages.get(1n).status, Status.Down);

  mode = "up";
  await ticks(a, 2);
  assert.equal(recoveries(chain).length, 0);
  await ticks(a, 1);
  await ticks(a, 20);
  assert.deepEqual(recoveries(chain).map((c) => c.who), ["a"]);
  await ticks(b, 3);
  assert.equal(chain.outages.get(1n).recovered, true);
});

test("a slow chain never stops the checks or their log", { timeout: 5000 }, async () => {
  const chain = fakeChain();
  let release;
  chain.beforeRead = () => new Promise((resolve) => { release = resolve; });
  const w = watcher(chain);
  mode = "error";
  for (let i = 0; i < 5; i++) { await w.tick(); t += 1000; }
  assert.equal(w.pending.length, 5, "every check is logged at once");
  assert.equal(chain.reads, 1, "one chain job at a time");
  chain.beforeRead = null;
  release();
  await w.settle();
});

test("reads the menu again after a failed order, so a menu change is no outage", async () => {
  strictMenu = true;
  menuUp = false;
  const w = watcher(fakeChain(), "a", { chainPollMs: 1e9 });
  const [first] = await ticks(w, 1);
  assert.equal(first.ok, false);
  assert.equal(w.state().menu, null);
  menuUp = true;
  await ticks(w, 1); // fails with the old item, then reads the menu
  const [later] = await ticks(w, 1);
  assert.equal(later.ok, true);
  assert.equal(received.at(-1).order.item, "latte");
});

test("follows a menu that changes after it was read", async () => {
  strictMenu = true;
  const chain = fakeChain();
  const w = watcher(chain);
  await ticks(w, 2);
  assert.deepEqual(w.state().menu.map((m) => m.id), ["latte"]);
  MENU = [{ id: "cay", name: "Çay", price: 25 }];
  await ticks(w, 1); // fails once with the old item, then reads the menu again
  const [next] = await ticks(w, 1);
  assert.equal(next.ok, true);
  assert.equal(received.at(-1).order.item, "cay");
  assert.deepEqual(votes(chain), [], "a menu change is no outage");
});

test("does not read the chain every second", async () => {
  const chain = fakeChain();
  const w = watcher(chain);
  await ticks(w, 20);
  assert.ok(chain.reads <= 6, `${chain.reads} reads in 20 seconds`);
});

test("sends its checks signed, keeps them when the server is not reachable", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  let up = false;
  const sent = [];
  const w = watcher(fakeChain(), account.address, {
    signLog: (text) => account.signMessage({ message: text }),
    sendLog: async (body) => { if (!up) throw new Error("offline"); sent.push(body); },
  });
  await ticks(w, 3);
  await w.flush();
  assert.equal(w.pending.length, 3);

  up = true;
  await w.flush();
  assert.equal(w.pending.length, 0);
  const [body] = sent;
  assert.equal(body.watcher, account.address);
  assert.equal(body.checks.length, 3);
  assert.ok(await verifyMessage({ address: account.address, message: JSON.stringify(body.checks), signature: body.signature }));
});

test("INTERNET_CHECKS: empty means the defaults, one address is refused", () => {
  assert.equal(parseInternetChecks(undefined).length, 2);
  assert.equal(parseInternetChecks("").length, 2);
  assert.equal(parseInternetChecks(" , ").length, 2);
  assert.deepEqual(parseInternetChecks("https://a.test/, https://b.test/"), ["https://a.test/", "https://b.test/"]);
  assert.throws(() => parseInternetChecks("https://a.test/"), /two/);
  assert.throws(() => parseInternetChecks("https://a.test/,not a url"));
});

test("never shows RPC_URL, which may hold an API key", async () => {
  const rpcUrl = "http://127.0.0.1:9/v1/secret-key-123";
  assert.equal(hideSecret(`failed: ${rpcUrl}`, rpcUrl), "failed: <RPC_URL>");
  const error = await connectContract({ rpcUrl, privateKey: generatePrivateKey(), address: "0x0000000000000000000000000000000000000001", chainId: 10143 })
    .then(() => null, (e) => e);
  assert.ok(error, "connecting to a closed port fails");
  assert.ok(!error.message.includes("secret-key-123"), error.message);
});
