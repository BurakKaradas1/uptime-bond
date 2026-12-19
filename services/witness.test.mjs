import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { orderOutcome, outageToWitness, witnessKey, witnessMessage, witnessOrderId } from "../screens/phone/witness.js";
import { inSuffix, witnessText } from "../screens/stage/witness.js";
import { buildEvidence, createWitness, hashEvidence, openedAtMs, serializeEvidence } from "./witness.mjs";

const T0 = 1_797_700_000_000;
const CHAIN = 10143;
const BOND = "0x00000000000000000000000000000000000b0bd0";
const OTHER_BOND = "0x00000000000000000000000000000000000b0bd1";
const silent = () => {};

// Every test phone gets a cafe name, as the real registry gives one.
const cafeOf = (address) => `Kafe ${address.slice(2, 8).toLowerCase()}`;
function fakeRegistry(addresses) {
  const known = new Set(addresses.map((a) => a.toLowerCase()));
  return { find: (a) => (known.has(a.toLowerCase()) ? { address: a.toLowerCase(), name: cafeOf(a) } : undefined) };
}
async function phone(account, outageId, ok, { chainId = CHAIN, contract = BOND } = {}) {
  const orderId = witnessOrderId({ chainId, contract, outageId, cafe: cafeOf(account.address) });
  const signature = await account.signMessage({ message: witnessMessage({ chainId, contract, outageId, orderId, ok }) });
  return { address: account.address, outageId, orderId, ok, signature };
}
function setup({ phones = 3, enabled = true, accounts, ...extra } = {}) {
  accounts ??= Array.from({ length: phones }, () => privateKeyToAccount(generatePrivateKey()));
  const clock = { t: T0 };
  const timers = [];
  const witness = createWitness({
    enabled,
    registry: fakeRegistry(accounts.map((a) => a.address)),
    chainId: CHAIN,
    contract: BOND,
    now: () => clock.t,
    log: silent,
    retryMs: 0,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    ...extra,
  });
  return { witness, accounts, timers, clock, outage: { id: 1, openedAt: T0 }, advance: (ms) => { clock.t += ms; } };
}
async function withDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "witness-"));
  try { return await fn(dir, path.join(dir, `${CHAIN}-${BOND}`)); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("takes one signed result per registered phone and counts the failures", async () => {
  const { witness, accounts, outage } = setup();
  const [a, b, c] = accounts;
  assert.deepEqual((await witness.accept(await phone(a, 1, false), outage)).data, { status: "accepted" });
  await witness.accept(await phone(b, 1, false), outage);
  await witness.accept(await phone(c, 1, true), outage);
  assert.deepEqual(witness.summary(outage), { chainId: CHAIN, contract: BOND, outageId: 1, open: true, total: 3, failed: 2 });
  // A second result from the same phone changes nothing, even if it says the opposite.
  assert.deepEqual((await witness.accept(await phone(a, 1, true), outage)).data, { status: "already" });
  assert.equal(witness.summary(outage).failed, 2);
});

test("refuses a forged signature, an unknown phone, another outage and a late result", async () => {
  const { witness, accounts, outage, advance } = setup();
  const [a, b] = accounts;
  const forged = await phone(b, 1, false);
  forged.address = a.address;
  assert.equal((await witness.accept(forged, outage)).status, 401);
  // The signed text includes the result: flipping it breaks the signature.
  const flipped = await phone(a, 1, true);
  flipped.ok = false;
  assert.equal((await witness.accept(flipped, outage)).status, 401);
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.equal((await witness.accept(await phone(stranger, 1, false), outage)).status, 403);
  assert.equal((await witness.accept(await phone(a, 2, false), outage)).status, 409);
  assert.equal((await witness.accept(await phone(a, 1, false), null)).status, 409);
  advance(120_001);
  assert.equal((await witness.accept(await phone(a, 1, false), outage)).status, 409);
  assert.equal(witness.summary(outage).total, 0);
});

test("a signature made for another contract or chain is refused (a rehearsal result replayed on stage)", async () => {
  const { witness, accounts, outage } = setup();
  assert.equal((await witness.accept(await phone(accounts[0], 1, false, { contract: OTHER_BOND }), outage)).status, 401);
  assert.equal((await witness.accept(await phone(accounts[0], 1, false, { chainId: 31337 }), outage)).status, 401);
  assert.equal((await witness.accept(await phone(accounts[0], 1, false), outage)).status, 200);
});

test("rejects bad input without throwing", async () => {
  const { witness, accounts, outage } = setup();
  const good = await phone(accounts[0], 1, false);
  for (const [field, value] of [["address", "x"], ["outageId", "1"], ["outageId", 0], ["orderId", "1"], ["ok", "yes"], ["signature", 5]]) {
    assert.equal((await witness.accept({ ...good, [field]: value }, outage)).status, 400, field);
  }
  assert.equal((await witness.accept(null, outage)).status, 400);
  // Any other order id: the stage would not know to leave that order out.
  const other = { ...good, orderId: randomUUID() };
  other.signature = await accounts[0].signMessage({ message: witnessMessage({ chainId: CHAIN, contract: BOND, outageId: 1, orderId: other.orderId, ok: false }) });
  assert.equal((await witness.accept(other, outage)).status, 400);
  assert.equal((await witness.accept({ ...good, signature: "0x1234" }, outage)).status, 401);
});

test("one setting turns it off: nothing accepted, no summary, nothing published", async () => {
  const { witness, accounts, outage, timers } = setup({ enabled: false, chainId: undefined, contract: undefined });
  assert.equal((await witness.accept(await phone(accounts[0], 1, false), outage)).status, 404);
  assert.equal(witness.summary(outage), null);
  witness.observe(outage);
  assert.equal(timers.length, 0);
});

test("the window is open for 2 minutes whatever the vote stage is, and closes when the evidence is written", async () => {
  const { witness, outage, advance } = setup();
  assert.equal(witness.summary(outage).open, true);
  advance(119_000);
  assert.equal(witness.summary(outage).open, true);
  await witness.finalize(1);
  assert.equal(witness.summary(outage).open, false);
  assert.equal(witness.summary(null).open, false);
});

test("a result whose signature is checked while the window closes is refused, not half-taken", async () => {
  await withDir(async (dir) => {
    const recorded = [];
    const { witness, accounts, outage } = setup({ dir, record: async (...a) => { recorded.push(a); return "0xtx"; } });
    await witness.accept(await phone(accounts[0], 1, false), outage);
    const body = await phone(accounts[1], 1, false);
    const late = witness.accept(body, outage); // checks the signature (async) ...
    const closing = witness.finalize(1); // ... while the evidence is written
    assert.equal((await late).status, 409);
    await closing;
    assert.equal(recorded[0][1], 1);
    assert.equal(witness.summary(outage).total, 1);
  });
});

test("accepted results survive a restart", async () => {
  await withDir(async (dir) => {
    const first = setup({ dir });
    for (const a of first.accounts) await first.witness.accept(await phone(a, 1, a === first.accounts[0]), first.outage);
    const recorded = [];
    const again = setup({ dir, accounts: first.accounts, record: async (...a) => { recorded.push(a); return "0xtx"; } });
    assert.deepEqual(again.witness.summary(again.outage), { chainId: CHAIN, contract: BOND, outageId: 1, open: true, total: 3, failed: 2 });
    // A phone that was taken before the restart is still counted once.
    assert.deepEqual((await again.witness.accept(await phone(first.accounts[0], 1, false), again.outage)).data, { status: "already" });
    await again.witness.finalize(1);
    assert.deepEqual(recorded[0].slice(0, 3), [1, 3, 2]);
  });
});

test("a half-written last line does not stop the server", async () => {
  await withDir(async (dir, home) => {
    const first = setup({ dir });
    await first.witness.accept(await phone(first.accounts[0], 1, false), first.outage);
    await writeFile(path.join(home, "results.jsonl"), `${await readFile(path.join(home, "results.jsonl"), "utf8")}{"outageId":1,"addr`);
    const again = setup({ dir, accounts: first.accounts });
    assert.equal(again.witness.summary(again.outage).total, 1);
  });
});

test("publishes the evidence when the window closes, once, and records its hash", async () => {
  await withDir(async (dir, home) => {
    const recorded = [];
    const { witness, accounts, outage, timers, advance } = setup({
      dir,
      record: async (...args) => { recorded.push(args); return "0xtx"; },
      recordedHash: async () => null,
    });
    for (const [i, a] of accounts.entries()) await witness.accept(await phone(a, 1, i !== 2), outage);
    advance(30_000);
    witness.observe(outage);
    witness.observe(outage);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 90_000);
    const [result] = await Promise.all([timers[0].fn(), witness.finalize(1)]);
    assert.equal(recorded.length, 1);
    const bytes = await readFile(result.file, "utf8");
    // The third phone said its order did not go through.
    assert.deepEqual(recorded[0], [1, 3, 1, hashEvidence(bytes)]);
    const evidence = JSON.parse(bytes);
    assert.deepEqual([evidence.chainId, evidence.contract, evidence.total, evidence.failed], [CHAIN, BOND, 3, 1]);
    // Anyone can check every signature in the file again.
    for (const r of evidence.results) {
      const message = witnessMessage({ chainId: evidence.chainId, contract: evidence.contract, outageId: 1, orderId: r.orderId, ok: r.ok });
      assert.ok(await verifyMessage({ address: r.address, message, signature: r.signature }));
    }
    assert.deepEqual((await readdir(home)).sort(), ["outage-1.json", "results.jsonl"]);
  });
});

test("files are kept apart per contract, so a new contract's outage 1 starts empty", async () => {
  await withDir(async (dir) => {
    const first = setup({ dir });
    await first.witness.accept(await phone(first.accounts[0], 1, false), first.outage);
    const other = setup({ dir, accounts: first.accounts, contract: OTHER_BOND });
    assert.equal(other.witness.summary(other.outage).total, 0);
    assert.equal(other.witness.summary(other.outage).contract, OTHER_BOND);
  });
});

test("when the record went through but its answer was lost, the retry publishes the file instead of giving up", async () => {
  await withDir(async (dir, home) => {
    let onChain = null;
    const { witness, accounts, outage } = setup({
      dir,
      recordedHash: async () => onChain,
      record: async (_id, _t, _f, hash) => { onChain = hash; throw new Error("receipt timeout"); },
    });
    await witness.accept(await phone(accounts[0], 1, false), outage);
    const result = await witness.finalize(1);
    assert.equal(result.hash, onChain);
    assert.deepEqual((await readdir(home)).sort(), ["outage-1.json", "results.jsonl"]);
  });
});

test("after a restart an outage already on chain gets its file back; another hash leaves it alone", async () => {
  await withDir(async (dir, home) => {
    const first = setup({ dir });
    await first.witness.accept(await phone(first.accounts[0], 1, false), first.outage);
    const bytes = serializeEvidence(buildEvidence({ chainId: CHAIN, contract: BOND, outageId: 1 }, [...(await readFile(path.join(home, "results.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l))]));
    let records = 0;
    const same = setup({ dir, accounts: first.accounts, record: async () => { records++; }, recordedHash: async () => hashEvidence(bytes) });
    assert.ok(await same.witness.finalize(1));
    assert.equal(records, 0);
    assert.equal(await readFile(path.join(home, "outage-1.json"), "utf8"), bytes);
    await rm(path.join(home, "outage-1.json"));
    const other = setup({ dir, accounts: first.accounts, record: async () => { records++; }, recordedHash: async () => `0x${"ab".repeat(32)}` });
    assert.equal(await other.witness.finalize(1), null);
    assert.equal(records, 0);
    assert.deepEqual(await readdir(home), ["results.jsonl"]);
  });
});

test("a failed record is tried again; the file gets its public name only after it is on chain", async () => {
  await withDir(async (dir, home) => {
    let calls = 0;
    const lines = [];
    const { witness, accounts, outage } = setup({
      dir,
      log: (l) => lines.push(l),
      record: async () => { calls++; if (calls < 3) throw new Error("429 Too Many Requests"); return "0xtx"; },
    });
    await witness.accept(await phone(accounts[0], 1, false), outage);
    const result = await witness.finalize(1);
    assert.equal(calls, 3);
    assert.equal(result.tx, "0xtx");
    assert.deepEqual((await readdir(home)).sort(), ["outage-1.json", "results.jsonl"]);
    assert.equal(lines.filter((l) => l.includes("Too Many Requests")).length, 2);
  });
});

test("gives up quietly when the chain keeps failing", async () => {
  const { witness, accounts, outage } = setup({ record: async () => { throw new Error("rpc down"); } });
  await witness.accept(await phone(accounts[0], 1, false), outage);
  assert.equal(await witness.finalize(1), null);
});

test("phones' witness orders are known before their result arrives, so the stage can leave them out", async () => {
  const { witness, accounts, outage } = setup();
  const cafe = cafeOf(accounts[0].address);
  const orderId = witnessOrderId({ chainId: CHAIN, contract: BOND, outageId: 1, cafe });
  assert.equal(witness.isWitnessOrder({ orderId, cafe }), false); // no outage seen yet
  witness.observe(outage);
  // The phone's result never came (409, lost): the order is still recognized.
  assert.equal(witness.isWitnessOrder({ orderId, cafe }), true);
  assert.equal(witness.isWitnessOrder({ orderId: randomUUID(), cafe }), false);
  assert.equal(witness.isWitnessOrder({ orderId, cafe: "Başka Kafe 9" }), false);
  assert.equal(witness.isWitnessOrder({ orderId: witnessOrderId({ chainId: CHAIN, contract: OTHER_BOND, outageId: 1, cafe }), cafe }), false);
  assert.equal(witness.isWitnessOrder(undefined), false);
});

test("a witness order id is a fixed, valid uuid-shaped id", () => {
  const at = { chainId: CHAIN, contract: BOND, outageId: 3, cafe: "Mavi Fincan 12" };
  const id = witnessOrderId(at);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(witnessOrderId({ ...at, contract: BOND.toUpperCase().replace("0X", "0x") }), id);
  assert.notEqual(witnessOrderId({ ...at, outageId: 4 }), id);
});

test("when a whole round of tries fails, a later /state read tries again without a restart", async () => {
  await withDir(async (dir, home) => {
    let rpcUp = false;
    let calls = 0;
    const { witness, accounts, outage, advance } = setup({
      dir,
      retries: 2,
      retryLaterMs: 60_000,
      recordedHash: async () => null,
      record: async () => { calls++; if (!rpcUp) throw new Error("429 Too Many Requests"); return "0xtx"; },
    });
    await witness.accept(await phone(accounts[0], 1, false), outage);
    witness.observe(outage);
    advance(120_000);
    assert.equal(await witness.finalize(1), null);
    assert.equal(calls, 2);
    rpcUp = true;
    witness.observe(outage); // too early: nothing yet
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2);
    advance(60_000);
    witness.observe(outage); // the /state read itself starts the new round
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 3);
    const result = await witness.finalize(1); // the round already running
    assert.equal(result.tx, "0xtx");
    assert.deepEqual((await readdir(home)).sort(), ["outage-1.json", "results.jsonl"]);
  });
});

test("openedAt in seconds, as the contract keeps it, opens the same window", async () => {
  const seconds = { id: 1, openedAt: BigInt(T0 / 1000) };
  const { witness, accounts, timers, advance } = setup();
  assert.equal(openedAtMs(seconds), T0);
  assert.equal(openedAtMs({ id: 1, openedAt: T0 }), T0);
  assert.equal(openedAtMs({ id: 1 }), null);
  assert.equal(witness.summary(seconds).open, true);
  assert.equal((await witness.accept(await phone(accounts[0], 1, false), seconds)).status, 200);
  witness.observe(seconds);
  assert.equal(timers[0].ms, 120_000);
  advance(120_001);
  assert.equal(witness.summary(seconds).open, false);
});

test("a failed round is tried again even after a new outage has opened", async () => {
  let rpcUp = false;
  const recorded = [];
  const { witness, accounts, outage, advance, clock } = setup({
    retries: 1,
    retryLaterMs: 60_000,
    recordedHash: async () => null,
    record: async (id) => { if (!rpcUp) throw new Error("429 Too Many Requests"); recorded.push(id); return "0xtx"; },
  });
  await witness.accept(await phone(accounts[0], 1, false), outage);
  witness.observe(outage);
  advance(120_000);
  assert.equal(await witness.finalize(1), null);
  rpcUp = true;
  advance(60_000);
  witness.observe({ id: 2, openedAt: clock.t }); // the server now passes only outage 2
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(recorded, [1]); // started by observe, not by the finalize call below
  assert.equal((await witness.finalize(1)).tx, "0xtx"); // the round already running
});

test("the evidence file is the same bytes for the same results, in any order", async () => {
  const results = [
    { address: "0xbb", orderId: "2", ok: true, signature: "0x2" },
    { address: "0xaa", orderId: "1", ok: false, signature: "0x1" },
  ];
  const at = { chainId: CHAIN, contract: BOND, outageId: 1 };
  const a = serializeEvidence(buildEvidence(at, results));
  const b = serializeEvidence(buildEvidence(at, [...results].reverse()));
  assert.equal(a, b);
  assert.notEqual(hashEvidence(a), hashEvidence(a.replace('"ok": false', '"ok": true')));
});

test("phone: witnesses while the server's window is open, in any vote stage, once per contract and outage", () => {
  const w = { chainId: CHAIN, contract: BOND, outageId: 4, open: true, total: 0, failed: 0 };
  const state = (witness, status = "down") => ({ env: "stage", witness, outage: { id: 4, status } });
  assert.equal(outageToWitness(state(w, "open"), null), 4);
  assert.equal(outageToWitness(state(w, "down"), null), 4); // the second vote came before the phone looked
  assert.equal(outageToWitness(state(w), witnessKey(w)), null);
  assert.equal(outageToWitness(state({ ...w, open: false }), null), null);
  assert.equal(outageToWitness(state(null), null), null);
  // A new contract starts again at outage 1: a phone that witnessed outage 4 of the old one still tries.
  assert.equal(outageToWitness(state({ ...w, contract: OTHER_BOND }), witnessKey(w)), 4);
  assert.equal(outageToWitness(null, null), null);
});

test("phone: only an answer that says something about an outage is signed", () => {
  assert.equal(orderOutcome({ status: 200, accepted: true }), true);
  // 200 that is not the order system's echo, e.g. a Wi-Fi login page: the order system was never reached.
  assert.equal(orderOutcome({ status: 200, accepted: false }), null);
  assert.equal(orderOutcome({ error: true }), false);
  assert.equal(orderOutcome({ status: 502 }), false);
  assert.equal(orderOutcome({ status: 400 }), null);
  assert.equal(orderOutcome({ status: 429 }), null);
});

test("projector: 'X telefonun Y'sinde sipariş geçmedi', hidden under 10 results", () => {
  assert.equal(witnessText({ outageId: 1, total: 40, failed: 37 }, 1), "40 telefonun 37'sinde sipariş geçmedi");
  assert.equal(witnessText({ outageId: 1, total: 12, failed: 12 }, 1), "12 telefonun 12'sinde sipariş geçmedi");
  assert.equal(witnessText({ outageId: 1, total: 20, failed: 0 }, 1), "20 telefonun hepsinde sipariş geçti");
  assert.equal(witnessText({ outageId: 1, total: 9, failed: 9 }, 1), null);
  assert.equal(witnessText({ outageId: 1, total: 40, failed: 37 }, 2), null);
  assert.equal(witnessText(null, 1), null);
  assert.equal(witnessText({ outageId: 1, total: 10, failed: 11 }, 1), null);
  const suffixes = { 1: "1'inde", 3: "3'ünde", 6: "6'sında", 9: "9'unda", 10: "10'unda", 20: "20'sinde", 40: "40'ında", 50: "50'sinde", 60: "60'ında", 100: "100'ünde", 4: "4'ünde", 5: "5'inde", 8: "8'inde", 2: "2'sinde", 7: "7'sinde", 30: "30'unda", 70: "70'inde", 80: "80'inde", 90: "90'ında" };
  for (const [n, s] of Object.entries(suffixes)) assert.equal(inSuffix(Number(n)), s, n);
});

test("after a restart, results of an older outage are recorded even when a newer outage is the current one", async () => {
  await withDir(async (dir) => {
    const first = setup({ dir });
    for (const a of first.accounts) await first.witness.accept(await phone(a, 1, false), first.outage);
    // The server stops before outage 1 is recorded; outage 2 opens after the restart.
    const recorded = [];
    const again = setup({ dir, accounts: first.accounts, recordedHash: async () => null, record: async (...a) => { recorded.push(a); return "0xtx"; } });
    again.advance(10 * 60_000);
    const outage2 = { id: 2, openedAt: again.clock.t };
    again.witness.observe(outage2); // the /state read itself starts outage 1's record
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(recorded.map((r) => r.slice(0, 3)), [[1, 3, 3]]);
    const result = await again.witness.finalize(1); // the round already running
    assert.equal(result.total, 3);
  });
});

test("after a restart, the current outage's open window is not closed early", async () => {
  await withDir(async (dir) => {
    const first = setup({ dir });
    await first.witness.accept(await phone(first.accounts[0], 1, false), first.outage);
    let records = 0;
    const again = setup({ dir, accounts: first.accounts, recordedHash: async () => null, record: async () => { records++; return "0xtx"; } });
    again.advance(30_000);
    again.witness.observe(again.outage);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(records, 0);
    assert.equal(again.witness.summary(again.outage).open, true);
    assert.equal((await again.witness.accept(await phone(first.accounts[1], 1, true), again.outage)).status, 200);
  });
});

test("an outage first seen without an opening time is scheduled once the time arrives", async () => {
  const { witness, accounts, timers, outage, advance } = setup({ recordedHash: async () => null, record: async () => "0xtx" });
  witness.observe({ id: 1 }); // the server knows the id before the opening time
  assert.equal(timers.length, 0);
  witness.observe(outage);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 120_000);
  await witness.accept(await phone(accounts[0], 1, false), outage);
  advance(120_000);
  timers[0].fn();
  assert.equal((await witness.finalize(1)).total, 1);
});

test("after a restart, a read with no outage known yet does not close the current outage's window", async () => {
  await withDir(async (dir) => {
    const first = setup({ dir });
    await first.witness.accept(await phone(first.accounts[0], 1, false), first.outage);
    let records = 0;
    const again = setup({ dir, accounts: first.accounts, recordedHash: async () => null, record: async () => { records++; return "0xtx"; } });
    again.advance(30_000);
    again.witness.observe(null); // the server has not read the chain yet
    again.witness.observe({ id: 1 }); // nor the opening time
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(records, 0);
    assert.equal((await again.witness.accept(await phone(first.accounts[1], 1, true), again.outage)).status, 200);
  });
});
