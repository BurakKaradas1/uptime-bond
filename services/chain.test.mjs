import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { keccak256, parseAbi, parseTransaction } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { connectContract, createWorker, readSettings, Status } from "./chain.mjs";
import { payAll } from "./pay.mjs";
import { openRegistry } from "./registry.mjs";

const dir = mkdtempSync(join(tmpdir(), "uptime-bond-chain-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const SERVER = "0x00000000000000000000000000000000000000AA";
const NOW = 1_800_000_000_000;
const now = () => NOW;
const silent = () => {};
const addr = (n) => `0x${n.toString(16).padStart(40, "0")}`;
let n = 0;
const newFile = () => join(dir, `${++n}.json`);
function registryWith(count, file = newFile()) {
  const registry = openRegistry(file, 150);
  registry.useContract("test:1");
  for (let i = 1; i <= count; i++) registry.add(addr(i));
  return registry;
}

// Follows the rules of UptimeBond.sol. `fail` holds errors thrown by the next calls of a method.
function fakeContract({ capacity = 150, server = SERVER } = {}) {
  const customers = [];
  const outages = [];
  const paid = [];
  const sent = [];
  const fail = {};
  const maybeFail = (name) => { const error = fail[name]?.shift(); if (error) throw error; };
  const revert = (reason) => { throw Object.assign(new Error("reverted"), { reason }); };
  const tx = (name, ...args) => { sent.push([name, ...args]); return { hash: `0x${sent.length}`, block: BigInt(sent.length) }; };
  return {
    customers, outages, paid, sent, fail,
    open: (secondsAgo = 0) => outages.push({ status: Status.Open, openedAt: BigInt(NOW / 1000 - secondsAgo), customerCount: customers.length, nextIndex: 0 }),
    decide: () => { outages.at(-1).status = Status.Down; },
    account: SERVER,
    server: async () => server,
    capacity: async () => BigInt(capacity),
    customerCount: async () => BigInt(customers.length),
    areCustomers: async (list) => { maybeFail("areCustomers"); return list.map((a) => customers.includes(a)); },
    nextOutageId: async () => { maybeFail("nextOutageId"); return BigInt(outages.length + 1); },
    getOutage: async (id) => ({ ...outages[Number(id) - 1] }),
    async registerBatch(list) {
      maybeFail("registerBatch");
      for (const a of list) if (!customers.includes(a) && customers.length < capacity) customers.push(a);
      const result = tx("registerBatch", list.length);
      maybeFail("afterRegisterBatch");
      return result;
    },
    async payBatch(id, max) {
      maybeFail("payBatch");
      const o = outages[Number(id) - 1];
      if (o.status !== Status.Down) revert("NotDown");
      const end = Math.min(o.customerCount, o.nextIndex + Number(max));
      for (; o.nextIndex < end; o.nextIndex++) paid.push([Number(id), customers[o.nextIndex]]);
      const result = tx("payBatch", Number(id));
      maybeFail("afterPayBatch");
      return result;
    },
    async closeExpired(id) {
      maybeFail("closeExpired");
      const o = outages[Number(id) - 1];
      if (o.status !== Status.Open) revert("NotExpired");
      o.status = Status.Expired;
      return tx("closeExpired", Number(id));
    },
  };
}
const worker = (contract, registry, log = silent) => createWorker({ contract, registry, now, log });
const count = (contract, name) => contract.sent.filter(([s]) => s === name).length;

test("writes registrations in batches and marks them on chain", async () => {
  const contract = fakeContract();
  const file = newFile();
  const registry = registryWith(120, file);
  const w = worker(contract, registry);
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual(contract.sent, [["registerBatch", 50], ["registerBatch", 50], ["registerBatch", 20]]);
  assert.equal(registry.waiting().length, 0);
  assert.equal(registry.find(addr(7)).onchain, true);
  assert.equal(openRegistry(file, 150).waiting().length, 0);
  await w.tick();
  assert.equal(contract.sent.length, 3);
});

test("a phone that registers while a batch is being sent is not lost", async () => {
  const contract = fakeContract();
  const registry = registryWith(1);
  const original = contract.registerBatch;
  contract.registerBatch = async (list) => { registry.add(addr(99)); return original(list); };
  const w = worker(contract, registry);
  await w.tick();
  assert.deepEqual(registry.waiting(), [addr(99)]);
  await w.tick();
  assert.deepEqual(registry.waiting(), []);
  assert.equal(registry.find(addr(99)).onchain, true);
});

test("after a restart it does not write again what is already on chain", async () => {
  const contract = fakeContract();
  contract.fail.afterRegisterBatch = [new Error("no receipt")];
  const file = newFile();
  await worker(contract, registryWith(3, file)).tick();
  const registry = openRegistry(file, 150);
  assert.equal(registry.waiting().length, 3);
  await worker(contract, registry).tick();
  assert.equal(registry.waiting().length, 0);
  assert.equal(count(contract, "registerBatch"), 1);
});

test("a new contract gets every registration again, names stay", async () => {
  const file = newFile();
  const registry = registryWith(3, file);
  await worker(fakeContract(), registry).tick();
  const name = registry.find(addr(2)).name;
  const again = openRegistry(file, 150);
  again.useContract("test:1");
  assert.equal(again.waiting().length, 0);
  again.useContract("test:2");
  assert.equal(again.waiting().length, 3);
  const contract = fakeContract();
  await worker(contract, again).tick();
  assert.equal(contract.customers.length, 3);
  assert.equal(again.find(addr(2)).name, name);
});

test("reads a file written before contracts were recorded", () => {
  const file = newFile();
  writeFileSync(file, JSON.stringify({ customers: [{ address: addr(1), name: "Mavi Fincan 1", onchain: false, registeredAt: "x" }] }));
  const registry = openRegistry(file, 150);
  registry.useContract("test:1");
  assert.equal(registry.find(addr(1)).name, "Mavi Fincan 1");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).contract, "test:1");
});

test("a full contract is not sent more registrations", async () => {
  const contract = fakeContract({ capacity: 2 });
  const registry = registryWith(3);
  const lines = [];
  const w = worker(contract, registry, (l) => lines.push(l));
  for (let i = 0; i < 4; i++) await w.tick();
  assert.deepEqual(contract.sent, [["registerBatch", 2]]);
  assert.deepEqual(registry.waiting(), [addr(3)]);
  assert.equal(lines.filter((l) => l.includes("full")).length, 1);
});

test("a wallet that is not the server sends no registration but still pays", async () => {
  const contract = fakeContract({ server: addr(5) });
  contract.customers.push(addr(1));
  contract.open(); contract.decide();
  const lines = [];
  const w = worker(contract, registryWith(2), (l) => lines.push(l));
  await w.tick(); await w.tick();
  assert.equal(count(contract, "registerBatch"), 0);
  assert.equal(contract.paid.length, 1);
  assert.equal(lines.filter((l) => l.includes("not the contract's server")).length, 1);
});

test("pays everyone once after the decision, nobody before it", async () => {
  const contract = fakeContract();
  const w = worker(contract, registryWith(60));
  await w.tick(); await w.tick();
  contract.open();
  await w.tick();
  assert.equal(contract.paid.length, 0);
  contract.decide();
  await w.tick();
  assert.equal(count(contract, "payBatch"), 3);
  assert.equal(contract.paid.length, 60);
  assert.equal(new Set(contract.paid.map(([, a]) => a)).size, 60);
  await w.tick();
  assert.equal(count(contract, "payBatch"), 3);
});

test("a restarted server finishes a half-done payout", async () => {
  const contract = fakeContract();
  for (let i = 1; i <= 60; i++) contract.customers.push(addr(i));
  contract.open(); contract.decide();
  contract.fail.afterPayBatch = [new Error("no receipt")];
  await worker(contract, registryWith(0)).tick();
  assert.equal(contract.paid.length, 25);
  await worker(contract, registryWith(0)).tick();
  assert.equal(contract.paid.length, 60);
  assert.equal(new Set(contract.paid.map(([, a]) => a)).size, 60);
});

test("an unpaid older outage is finished even when a newer one is open", async () => {
  const contract = fakeContract();
  contract.customers.push(addr(1), addr(2));
  contract.open(); contract.decide(); contract.open();
  const w = worker(contract, registryWith(0));
  await w.tick();
  assert.deepEqual(contract.paid.map(([id]) => id), [1, 1]);
  contract.decide();
  await w.tick();
  assert.equal(contract.paid.filter(([id]) => id === 2).length, 2);
});

test("tells when a payout is done, and a broken listener does not stop payments", async () => {
  const contract = fakeContract();
  contract.open(); contract.decide(); // nobody registered
  contract.customers.push(addr(1), addr(2));
  contract.open(); contract.outages[0].recovered = true;
  const done = [];
  const lines = [];
  const onPayoutDone = (id) => { done.push([id, contract.paid.length]); throw new Error("listener broke"); };
  const w = createWorker({ contract, registry: registryWith(0), onPayoutDone, now, log: (l) => lines.push(l) });
  await w.tick();
  assert.deepEqual(done, [[1n, 0]]); // the open outage is not reported
  contract.decide();
  await w.tick(); await w.tick();
  assert.deepEqual(done, [[1n, 0], [2n, 2]]);
  assert.equal(lines.filter((l) => l.includes("listener broke")).length, 2);
  assert.ok(!lines.some((l) => l.includes("payment failed")));
});

test("closes an outage only after its voting time is over", async () => {
  const contract = fakeContract();
  contract.open(59);
  const w = worker(contract, registryWith(0));
  await w.tick();
  assert.equal(contract.sent.length, 0);
  contract.outages[0].openedAt -= 1n;
  contract.fail.closeExpired = [Object.assign(new Error("reverted"), { reason: "NotExpired" })];
  await w.tick();
  assert.equal(contract.outages[0].status, Status.Open);
  await w.tick(); await w.tick();
  assert.deepEqual(contract.sent, [["closeExpired", 1]]);
});

test("registrations wait while an outage is open or unpaid", async () => {
  const contract = fakeContract();
  contract.customers.push(addr(50));
  contract.open();
  const registry = registryWith(2);
  const w = worker(contract, registry);
  await w.tick();
  assert.equal(count(contract, "registerBatch"), 0);
  contract.decide();
  contract.fail.payBatch = [new Error("rpc down")];
  await w.tick();
  assert.equal(count(contract, "registerBatch"), 0);
  await w.tick();
  assert.deepEqual(contract.sent.map(([name]) => name), ["payBatch", "registerBatch"]);
  assert.equal(registry.waiting().length, 0);
});

test("registrations also wait while an expired outage cannot be closed yet", async () => {
  const contract = fakeContract();
  contract.customers.push(addr(50));
  contract.open(61);
  contract.fail.closeExpired = [Object.assign(new Error("reverted"), { reason: "NotExpired" })]; // our clock is ahead
  const registry = registryWith(2);
  const w = worker(contract, registry);
  await w.tick();
  assert.equal(count(contract, "registerBatch"), 0);
  await w.tick();
  assert.deepEqual(contract.sent.map(([name]) => name), ["closeExpired", "registerBatch"]);
});

test("registrations wait when the open outage cannot be read", async () => {
  const contract = fakeContract();
  contract.customers.push(addr(50));
  contract.open();
  const getOutage = contract.getOutage;
  let broken = true;
  contract.getOutage = async (id) => { if (broken) throw new Error("rpc down"); return getOutage(id); };
  const w = worker(contract, registryWith(2));
  await w.tick(); await w.tick();
  assert.equal(count(contract, "registerBatch"), 0);
  broken = false;
  contract.decide();
  await w.tick();
  assert.deepEqual(contract.sent.map(([name]) => name), ["payBatch", "registerBatch"]);
});

test("a stuck registration does not hold back the payment of a new outage", async () => {
  const contract = fakeContract();
  contract.customers.push(addr(50));
  const register = contract.registerBatch;
  // Never mined: it ends only when the server gives up waiting.
  contract.registerBatch = async (list, giveUp) => {
    contract.open();
    assert.equal(await giveUp(), true);
    contract.decide();
    contract.registerBatch = register;
    return { hash: "0xstuck", block: null };
  };
  const registry = registryWith(2);
  const w = worker(contract, registry);
  await w.tick();
  assert.equal(registry.waiting().length, 2); // not claimed as written
  await w.tick();
  assert.equal(contract.paid.length, 1);
  assert.equal(registry.waiting().length, 0); // written once the payout is over
});

test("without a new outage the receipt is waited for", async () => {
  const contract = fakeContract();
  contract.customers.push(addr(50));
  contract.open(); contract.decide(); // an old one, paid in the first step
  const register = contract.registerBatch;
  const answers = [];
  contract.registerBatch = async (list, giveUp) => { answers.push(await giveUp()); return register(list); };
  await worker(contract, registryWith(2)).tick();
  assert.deepEqual(answers, [false]);
});

test("looks more often while an outage is open", async () => {
  const contract = fakeContract();
  contract.customers.push(addr(1));
  contract.open();
  let reads = 0;
  const getOutage = contract.getOutage;
  contract.getOutage = async (id) => { if (++reads === 4) contract.decide(); return getOutage(id); };
  const started = Date.now();
  let paidAfter = null;
  const w = createWorker({
    contract, registry: registryWith(0), now, log: silent, intervalMs: 1000, busyIntervalMs: 5,
    onPayoutDone: () => { paidAfter = Date.now() - started; w.stop(); },
  });
  await w.run();
  assert.equal(contract.paid.length, 1);
  assert.ok(paidAfter < 1000, `paid after ${paidAfter} ms`); // three waits of intervalMs would take 3 seconds
});

test("a payment problem does not stop registrations and is logged once", async () => {
  const contract = fakeContract();
  contract.fail.nextOutageId = [new Error("rpc down"), new Error("rpc down")];
  const registry = registryWith(2);
  const lines = [];
  const w = worker(contract, registry, (l) => lines.push(l));
  await w.tick(); await w.tick(); await w.tick();
  assert.equal(registry.waiting().length, 0);
  assert.equal(lines.filter((l) => l.includes("rpc down")).length, 1);
  assert.ok(lines.includes("payment works again"));
});

test("the backup command waits for the vote, survives an error and pays everyone", async () => {
  const contract = fakeContract();
  for (let i = 1; i <= 30; i++) contract.customers.push(addr(i));
  contract.open();
  contract.fail.payBatch = [new Error("rpc down")];
  const lines = [];
  const log = (l) => { lines.push(l); if (l.includes("waiting")) contract.decide(); };
  assert.equal(await payAll({ contract, now, log, waitMs: 1 }), true);
  assert.equal(contract.paid.length, 30);
  assert.ok(lines.some((l) => l.includes("rpc down")));
});

test("the backup command gives up instead of claiming success", async () => {
  const contract = fakeContract();
  contract.fail.nextOutageId = Array.from({ length: 3 }, () => new Error("rpc down"));
  assert.equal(await payAll({ contract, now, log: silent, waitMs: 1, maxFails: 3 }), false);
});

// A node with a waiting pool: the same nonce is replaced only when both fees are at least 10% higher.
async function fakeNode(t, { refusal = "replacement transaction underpriced", tip = 2_000_000_000n } = {}) {
  const node = { mining: true, pool: null, mined: [], accepted: [], refused: 0 };
  const hex = (v) => `0x${v.toString(16)}`;
  const mine = () => { if (node.pool) { node.mined.push(node.pool); node.pool = null; } };
  const answers = {
    eth_chainId: () => hex(10143),
    eth_call: () => "0x",
    eth_estimateGas: () => hex(100_000),
    eth_blockNumber: () => hex(node.mined.length + 1),
    eth_maxPriorityFeePerGas: () => hex(tip),
    eth_getBlockByNumber: () => ({ number: "0x1", timestamp: "0x1", baseFeePerGas: hex(100_000_000_000n), transactions: [] }),
    eth_getTransactionCount: () => hex(node.mined.length),
    eth_sendRawTransaction([raw]) {
      const tx = { hash: keccak256(raw), nonce: 0, maxPriorityFeePerGas: 0n, ...parseTransaction(raw) };
      const enough = (field) => tx[field] * 10n >= node.pool[field] * 11n;
      if (node.pool?.nonce === tx.nonce && !(enough("maxFeePerGas") && enough("maxPriorityFeePerGas"))) {
        node.refused += 1;
        throw new Error(refusal);
      }
      node.pool = tx;
      node.accepted.push(tx);
      if (node.mining) mine();
      return tx.hash;
    },
    eth_getTransactionByHash([hash]) {
      const tx = [node.pool, ...node.mined].find((t) => t?.hash === hash);
      if (!tx) return null;
      return {
        hash, nonce: hex(tx.nonce), from: addr(1), to: addr(9), gas: hex(tx.gas ?? 0n), value: "0x0", input: "0x", type: "0x2",
        maxFeePerGas: hex(tx.maxFeePerGas), maxPriorityFeePerGas: hex(tx.maxPriorityFeePerGas), chainId: hex(10143),
        blockHash: null, blockNumber: null, transactionIndex: null, v: "0x0", r: "0x1", s: "0x1", accessList: [],
      };
    },
    eth_getTransactionReceipt([hash]) {
      const i = node.mined.findIndex((tx) => tx.hash === hash);
      return i === -1 ? null : { transactionHash: hash, status: "0x1", blockNumber: hex(i + 1), logs: [] };
    },
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      let reply;
      try {
        if (!answers[method]) throw Object.assign(new Error("method not found"), { code: -32601 });
        reply = { result: answers[method](params) };
      } catch (error) {
        reply = { error: { code: error.code ?? -32000, message: error.message } };
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  node.connect = (privateKey, receiptTimeoutMs = 200) => connectContract({
    rpcUrl: `http://127.0.0.1:${server.address().port}`, privateKey, address: addr(9), chainId: 10143, receiptTimeoutMs,
  });
  return node;
}

test("a payment takes the place of a stuck registration by paying a higher fee", async (t) => {
  const node = await fakeNode(t);
  const contract = node.connect(generatePrivateKey());
  node.mining = false;
  await assert.rejects(contract.registerBatch([addr(1)]), /Timed out/);
  node.mining = true;
  await contract.payBatch(1n, 25n);
  const [stuck, payment] = node.accepted;
  assert.equal(payment.nonce, stuck.nonce);
  assert.equal(node.refused, 0);
  assert.deepEqual(node.mined, [payment]);

  // The next transaction goes back to the normal fee.
  await contract.payBatch(1n, 25n);
  assert.equal(node.mined[1].nonce, 1);
  assert.equal(node.mined[1].maxFeePerGas, stuck.maxFeePerGas);
});

test("gives up waiting for a registration and pays in its place", async (t) => {
  const node = await fakeNode(t);
  const contract = node.connect(generatePrivateKey(), 60_000);
  node.mining = false;
  let asked = 0;
  const sent = await contract.registerBatch([addr(1)], async () => ++asked === 2);
  assert.equal(sent.block, null);
  node.mining = true;
  await contract.payBatch(1n, 25n);
  assert.equal(node.refused, 0);
  assert.deepEqual(node.mined.map((tx) => tx.hash), [node.accepted[1].hash]);
});

test("does not wait for a payment whose place was taken by the earlier transaction", async (t) => {
  const node = await fakeNode(t);
  const contract = node.connect(generatePrivateKey(), 60_000);
  node.mining = false;
  await contract.registerBatch([addr(1)], async () => true);
  const payment = contract.payBatch(1n, 25n);
  payment.catch(() => {});
  while (node.accepted.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  node.mined.push(node.accepted[0]);
  node.pool = null;
  await assert.rejects(payment, /mined instead/);
  node.mining = true;
  await contract.payBatch(1n, 25n);
  assert.deepEqual(node.mined.map((tx) => tx.nonce), [0, 1]);
});

test("a restarted server also replaces the transaction that was stuck before", async (t) => {
  for (const refusal of ["replacement transaction underpriced", "An existing transaction had higher priority"]) {
    const node = await fakeNode(t, { refusal, tip: 0n });
    const key = generatePrivateKey();
    node.mining = false;
    await assert.rejects(node.connect(key).registerBatch([addr(1)]), /Timed out/);
    node.mining = true;
    await node.connect(key).payBatch(1n, 25n);
    assert.equal(node.refused, 1, refusal);
    assert.equal(node.mined.length, 1, refusal);
  }
});

test("another send error is not answered with a higher fee", async (t) => {
  const node = await fakeNode(t, { refusal: "insufficient balance" });
  const key = generatePrivateKey();
  node.mining = false;
  await assert.rejects(node.connect(key).registerBatch([addr(1)]));
  await assert.rejects(node.connect(key).payBatch(1n, 25n));
  assert.equal(node.refused, 1);
});

test("a transaction that is never mined does not make the fee grow without end", async (t) => {
  const node = await fakeNode(t);
  const contract = node.connect(generatePrivateKey());
  node.mining = false;
  let capped = null;
  for (let i = 0; i < 12 && !capped; i++) {
    await contract.registerBatch([addr(1)]).catch((error) => { if (/more than 4x/.test(error.message)) capped = error; });
  }
  assert.ok(capped, "the fee was raised on every try");
  const fees = node.accepted.map((tx) => tx.maxFeePerGas);
  assert.ok(fees.length > 1);
  assert.ok(fees.at(-1) <= fees[0] * 4n, `last fee ${fees.at(-1)}, first ${fees[0]}`);
  // Once the waiting one is mined, the next transaction goes out at the normal fee.
  node.mined.push(node.pool);
  node.pool = null;
  node.mining = true;
  await contract.payBatch(1n, 25n);
  assert.equal(node.mined.at(-1).maxFeePerGas, fees[0]);
});

test("a capped transaction that the node dropped does not block the next writes", async (t) => {
  const node = await fakeNode(t);
  const contract = node.connect(generatePrivateKey());
  node.mining = false;
  let capped = false;
  for (let i = 0; i < 12 && !capped; i++) {
    await contract.registerBatch([addr(1)]).catch((error) => { capped = /more than 4x/.test(error.message); });
  }
  assert.ok(capped, "the cap was not reached");
  const normal = node.accepted[0].maxFeePerGas;
  // The node drops it from its pool without mining it.
  node.pool = null;
  node.mining = true;
  await contract.payBatch(1n, 25n);
  assert.equal(node.mined.length, 1);
  assert.equal(node.mined[0].nonce, 0);
  assert.equal(node.mined[0].maxFeePerGas, normal);
});

test("refuses to start without complete settings and never shows the key", () => {
  const env = { BOND_ENV: "stage", RPC_URL: "http://rpc.test", PRIVATE_KEY: `0x${"1".repeat(64)}` };
  const deployments = { stage: { chainId: 10143, uptimeBond: addr(9), block: 0 } };
  assert.equal(readSettings(env, deployments).address, addr(9));
  assert.throws(() => readSettings({ ...env, BOND_ENV: undefined }, deployments), /BOND_ENV/);
  assert.throws(() => readSettings({ ...env, BOND_ENV: "rehearsal" }, deployments), /no rehearsal contract/);
  assert.throws(() => readSettings({ ...env, RPC_URL: "" }, deployments), /RPC_URL/);
  assert.throws(() => readSettings({ ...env, PRIVATE_KEY: "secret-value" }, deployments), (e) => /PRIVATE_KEY/.test(e.message) && !e.message.includes("secret-value"));
});

test("other contracts (ReportLog, WitnessLog) are written through the same queue and nonces", async (t) => {
  const node = await fakeNode(t);
  const contract = node.connect(generatePrivateKey());
  const other = addr(42);
  const abi = parseAbi(["function publish(address bond, uint256 outageId, uint8 part, bytes32 hash)"]);
  const [, hash] = await Promise.all([
    contract.payBatch(1n, 25n),
    contract.writeContract({ address: other, abi, functionName: "publish", args: [addr(9), 1n, 1, `0x${"ab".repeat(32)}`] }),
  ]);
  assert.deepEqual(node.mined.map((tx) => tx.nonce), [0, 1]);
  assert.equal(node.mined[1].to.toLowerCase(), other);
  assert.equal(hash, node.mined[1].hash);
  assert.ok(contract.publicClient);
});

test("settings carry the WitnessLog address when deployments.json has one", () => {
  const env = { BOND_ENV: "stage", RPC_URL: "http://rpc.test", PRIVATE_KEY: `0x${"1".repeat(64)}` };
  assert.equal(readSettings(env, { stage: { chainId: 10143, uptimeBond: addr(9), block: 0 } }).witnessLog, null);
  assert.equal(readSettings(env, { stage: { chainId: 10143, uptimeBond: addr(9), block: 0, witnessLog: addr(8) } }).witnessLog, addr(8));
});
