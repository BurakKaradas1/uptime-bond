import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { outageToWitness, witnessKey, witnessMessage } from "../screens/phone/witness.js";
import { inSuffix, witnessText } from "../screens/stage/witness.js";
import { buildEvidence, createWitness, hashEvidence, serializeEvidence } from "./witness.mjs";

const T0 = 1_797_700_000_000;
const silent = () => {};

function fakeRegistry(addresses) {
  const known = new Set(addresses.map((a) => a.toLowerCase()));
  return { find: (a) => (known.has(a.toLowerCase()) ? { address: a.toLowerCase() } : undefined) };
}
async function phone(account, outageId, ok, extra = {}) {
  const orderId = randomUUID();
  const signature = await account.signMessage({ message: witnessMessage({ outageId, orderId, ok }) });
  return { address: account.address, outageId, orderId, ok, signature, ...extra };
}
function setup({ phones = 3, enabled = true, ...extra } = {}) {
  const accounts = Array.from({ length: phones }, () => privateKeyToAccount(generatePrivateKey()));
  let t = T0;
  const timers = [];
  const witness = createWitness({
    enabled,
    registry: fakeRegistry(accounts.map((a) => a.address)),
    now: () => t,
    log: silent,
    retryMs: 0,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    ...extra,
  });
  return { witness, accounts, timers, outage: { id: 1, openedAt: T0 }, advance: (ms) => { t += ms; } };
}

test("takes one signed result per registered phone and counts the failures", async () => {
  const { witness, accounts, outage } = setup();
  const [a, b, c] = accounts;
  assert.deepEqual((await witness.accept(await phone(a, 1, false), outage)).data, { status: "accepted" });
  await witness.accept(await phone(b, 1, false), outage);
  await witness.accept(await phone(c, 1, true), outage);
  assert.deepEqual(witness.summary(1), { outageId: 1, total: 3, failed: 2 });
  // A second result from the same phone changes nothing, even if it says the opposite.
  assert.deepEqual((await witness.accept(await phone(a, 1, true), outage)).data, { status: "already" });
  assert.deepEqual(witness.summary(1), { outageId: 1, total: 3, failed: 2 });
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
  assert.deepEqual(witness.summary(1), { outageId: 1, total: 0, failed: 0 });
});

test("rejects bad input without throwing", async () => {
  const { witness, accounts, outage } = setup();
  const good = await phone(accounts[0], 1, false);
  for (const [field, value] of [["address", "x"], ["outageId", "1"], ["outageId", 0], ["orderId", "1"], ["ok", "yes"], ["signature", 5]]) {
    assert.equal((await witness.accept({ ...good, [field]: value }, outage)).status, 400, field);
  }
  assert.equal((await witness.accept(null, outage)).status, 400);
  assert.equal((await witness.accept({ ...good, signature: "0x1234" }, outage)).status, 401);
});

test("one setting turns it off: nothing accepted, no summary, nothing published", async () => {
  const { witness, accounts, outage, timers } = setup({ enabled: false });
  assert.equal((await witness.accept(await phone(accounts[0], 1, false), outage)).status, 404);
  assert.equal(witness.summary(1), null);
  witness.observe(outage);
  assert.equal(timers.length, 0);
});

test("publishes the evidence when the window closes, once, and records its hash", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "witness-"));
  try {
    const recorded = [];
    const { witness, accounts, outage, timers, advance } = setup({
      dir,
      record: async (...args) => { recorded.push(args); return "0xtx"; },
      isRecorded: async () => false,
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
    assert.equal(evidence.total, 3);
    assert.equal(evidence.failed, 1);
    // Anyone can check every signature in the file again.
    for (const r of evidence.results) {
      assert.ok(await verifyMessage({ address: r.address, message: witnessMessage({ outageId: 1, orderId: r.orderId, ok: r.ok }), signature: r.signature }));
    }
    assert.deepEqual(await readdir(dir), ["outage-1.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("after a restart it leaves an already recorded outage and its file alone", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "witness-"));
  try {
    let records = 0;
    const { witness, accounts, outage } = setup({ dir, record: async () => { records++; }, isRecorded: async () => true });
    await witness.accept(await phone(accounts[0], 1, false), outage);
    assert.equal(await witness.finalize(1), null);
    assert.equal(records, 0);
    assert.deepEqual(await readdir(dir).catch(() => []), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed record is tried again; the file gets its public name only after it is on chain", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "witness-"));
  try {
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
    assert.deepEqual(await readdir(dir), ["outage-1.json"]);
    assert.equal(lines.filter((l) => l.includes("Too Many Requests")).length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("gives up quietly when the chain keeps failing", async () => {
  const { witness, accounts, outage } = setup({ record: async () => { throw new Error("rpc down"); } });
  await witness.accept(await phone(accounts[0], 1, false), outage);
  assert.equal(await witness.finalize(1), null);
});

test("the evidence file is the same bytes for the same results, in any order", async () => {
  const results = [
    { address: "0xbb", orderId: "2", ok: true, signature: "0x2" },
    { address: "0xaa", orderId: "1", ok: false, signature: "0x1" },
  ];
  const a = serializeEvidence(buildEvidence(1, results));
  const b = serializeEvidence(buildEvidence(1, [...results].reverse()));
  assert.equal(a, b);
  assert.notEqual(hashEvidence(a), hashEvidence(a.replace('"ok": false', '"ok": true')));
});

test("phone: witnesses only an open outage, only when the server has it on, once", () => {
  const open = { env: "stage", witness: { outageId: 4, total: 0, failed: 0 }, outage: { id: 4, status: "open" } };
  assert.equal(outageToWitness(open, null), 4);
  assert.equal(outageToWitness(open, witnessKey(open, 4)), null);
  assert.equal(outageToWitness({ ...open, witness: null }, null), null);
  assert.equal(outageToWitness({ ...open, outage: { id: 4, status: "down" } }, null), null);
  assert.equal(outageToWitness({ ...open, env: "rehearsal" }, witnessKey(open, 4)), 4);
  assert.equal(outageToWitness(null, null), null);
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
