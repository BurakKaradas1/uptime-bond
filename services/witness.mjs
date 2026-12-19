// Hall witness (#11). When an outage opens, phones in the hall try one order each and sign the result.
// The server checks each result, keeps one per registered phone, shows the totals on the projector and,
// once the window closes, publishes the evidence file and records its SHA-256 in WitnessLog.
//
// Evidence only: nothing here touches the decision or the payments, and every error is logged, never thrown.
// Turned off with one setting (WITNESS=off): then the server accepts nothing and /state.witness is null,
// so phones do not try and the projector shows no box.
//
// Wiring in the server (#7), roughly:
//   const witness = createWitness({ enabled: process.env.WITNESS !== "off", registry, chainId, contract: uptimeBond,
//     dir: data("witness"), ...witnessLogRecorder({ publicClient, write, address: witnessLog, uptimeBond }) });
//   POST /witness  → const { status, data } = await witness.accept(body, currentOutage); send(status, data)
//   GET /state     → witness.observe(currentOutage); state.witness = witness.summary(currentOutage)
//   stage feed     → leave out orders where witness.isWitnessOrder({ orderId, cafe }), like the watchers' test orders
// where currentOutage is { id, openedAt } of the last outage, whatever its status, or null. openedAt may be in ms
// or in seconds as the contract keeps it (IUptimeBond.Outage.openedAt); both are read the same way.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { isAddress, verifyMessage } from "viem";
import { witnessMessage, witnessOrderId } from "../screens/phone/witness.js";

export const ACCEPT_MS = 120_000; // results are taken for 2 minutes after the outage opened
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ZERO_HASH = `0x${"0".repeat(64)}`;

// When the outage opened, in ms. The contract keeps seconds: any value below 1e12 (ms in 2001, seconds in the
// year 33658) is taken as seconds. Null when it is missing or not a time at all.
export function openedAtMs(outage) {
  const t = Number(outage?.openedAt);
  if (!Number.isFinite(t) || t <= 0) return null;
  return t < 1e12 ? t * 1000 : t;
}

export const WITNESS_LOG_ABI = [
  {
    type: "function",
    name: "record",
    stateMutability: "nonpayable",
    inputs: [
      { name: "outageId", type: "uint256" },
      { name: "total", type: "uint32" },
      { name: "failed", type: "uint32" },
      { name: "evidenceHash", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "resultOf",
    stateMutability: "view",
    inputs: [{ name: "outageId", type: "uint256" }],
    outputs: [{
      type: "tuple",
      components: [
        { name: "total", type: "uint32" },
        { name: "failed", type: "uint32" },
        { name: "evidenceHash", type: "bytes32" },
        { name: "recordedAt", type: "uint64" },
      ],
    }],
  },
  { type: "function", name: "uptimeBond", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
];

/** The evidence file: every accepted, signed result, sorted, so anyone can check each signature again. */
export function buildEvidence({ chainId, contract, outageId }, results) {
  const sorted = [...results].sort((a, b) => a.address.localeCompare(b.address));
  return {
    version: 1,
    chainId,
    contract: contract.toLowerCase(),
    outageId,
    note: "Salon tanığı: her telefon kendi sipariş denemesini imzaladı. Yalnız kanıttır, karara ve ödemeye etkisi yoktur.",
    message: "Kesinti Kefili tanik\\nzincir <chainId>\\nkontrat <contract>\\nkesinti <outageId>\\nsiparis <orderId>\\n<gecti|gecmedi>",
    total: sorted.length,
    failed: sorted.filter((r) => !r.ok).length,
    results: sorted.map(({ address, orderId, ok, signature }) => ({ address, orderId, ok, signature })),
  };
}
export const serializeEvidence = (evidence) => `${JSON.stringify(evidence, null, 2)}\n`;
export const hashEvidence = (bytes) => `0x${createHash("sha256").update(bytes).digest("hex")}`;

export function createWitness({
  enabled = true,
  registry,
  chainId,
  contract, // the UptimeBond address: results, files and the done-key of phones belong to it
  dir = null, // results are kept here as they come, so a restart loses none; evidence files go here too
  record = null, // async (outageId, total, failed, hash) => tx hash
  recordedHash = null, // async (outageId) => the hash on chain, or null
  acceptMs = ACCEPT_MS,
  retries = 3,
  retryMs = 10_000,
  retryLaterMs = 60_000, // after a whole round of failed tries, the next /state read after this tries again
  now = Date.now,
  log = console.log,
  setTimer = (fn, ms) => setTimeout(fn, ms),
}) {
  if (enabled && (!Number.isInteger(chainId) || typeof contract !== "string" || !isAddress(contract, { strict: false }))) {
    throw new Error("witness needs the chain id and the UptimeBond address");
  }
  const bond = contract?.toLowerCase();
  const home = dir && bond ? path.join(dir, `${chainId}-${bond}`) : null;
  const resultsFile = home && path.join(home, "results.jsonl");
  const outages = new Map(); // outageId -> Map(address -> result)
  const witnessOrders = new Set();
  const scheduled = new Set();
  const noOpeningTime = new Set(); // outages seen without an opening time, so the wait is logged once
  const running = new Map();
  const retryAt = new Map(); // outageId -> when a failed round may be tried again
  const AGAIN = Symbol("again");

  const resultsOf = (id) => {
    if (!outages.has(id)) outages.set(id, new Map());
    return outages.get(id);
  };
  const keep = (r) => {
    const results = resultsOf(r.outageId);
    if (!results.has(r.address)) results.set(r.address, r);
    witnessOrders.add(r.orderId);
  };

  // Results accepted before a restart. A broken last line (power cut while writing) is skipped.
  if (enabled && resultsFile) {
    let text = "";
    try { text = readFileSync(resultsFile, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
    for (const line of text.split("\n")) {
      try { if (line) keep(JSON.parse(line)); } catch { /* half-written line */ }
    }
    // Every outage found on disk waits for its record: the server may have stopped before writing it, and a newer
    // outage may be the current one now. An outage already on chain is only checked, not written again.
    for (const id of outages.keys()) retryAt.set(id, 0);
  }

  const windowOpen = (outage) => {
    const at = openedAtMs(outage);
    return at != null && now() - at <= acceptMs;
  };

  /** Checks one phone's signed result. Returns { status, data } for the HTTP answer. */
  async function accept(body, outage) {
    if (!enabled) return { status: 404, data: { error: "off" } };
    try {
      const { address, outageId, orderId, ok, signature } = body ?? {};
      if (typeof address !== "string" || !isAddress(address, { strict: false })) return { status: 400, data: { error: "address" } };
      if (!Number.isInteger(outageId) || outageId < 1) return { status: 400, data: { error: "outageId" } };
      if (typeof orderId !== "string" || !UUID.test(orderId)) return { status: 400, data: { error: "orderId" } };
      if (typeof ok !== "boolean") return { status: 400, data: { error: "ok" } };
      if (typeof signature !== "string") return { status: 400, data: { error: "signature" } };
      // Only the outage that is running now, and only while its window is open.
      const late = () => !outage || outage.id !== outageId || !windowOpen(outage) || running.has(outageId);
      if (late()) return { status: 409, data: { error: "outage" } };
      const customer = registry.find(address);
      if (!customer) return { status: 403, data: { error: "unknown" } };
      const message = witnessMessage({ chainId, contract: bond, outageId, orderId, ok });
      const valid = await verifyMessage({ address, message, signature }).catch(() => false);
      if (!valid) return { status: 401, data: { error: "signature" } };
      // The order must be the one the stage already leaves out for this phone.
      if (orderId !== witnessOrderId({ chainId, contract: bond, outageId, cafe: customer.name })) return { status: 400, data: { error: "orderId" } };
      // The window may have closed while the signature was checked: then the evidence is already being written.
      if (late()) return { status: 409, data: { error: "outage" } };
      // One result per phone: the first one stays, a repeat (a retry after a lost answer) changes nothing.
      if (resultsOf(outageId).has(customer.address)) return { status: 200, data: { status: "already" } };
      const result = { outageId, address: customer.address, orderId, ok, signature };
      // On disk before the answer: an accepted result survives a restart.
      if (resultsFile) {
        mkdirSync(home, { recursive: true });
        appendFileSync(resultsFile, `${JSON.stringify(result)}\n`);
      }
      keep(result);
      return { status: 200, data: { status: "accepted" } };
    } catch (error) {
      log(`witness result not taken: ${error.message}`);
      return { status: 500, data: { error: "server" } };
    }
  }

  /** For /state: null when the witness is off, so phones and the projector leave it alone. */
  function summary(outage) {
    if (!enabled) return null;
    const id = outage?.id ?? null;
    const results = id == null ? [] : [...resultsOf(id).values()];
    return {
      chainId,
      contract: bond,
      outageId: id,
      open: windowOpen(outage) && !running.has(id),
      total: results.length,
      failed: results.filter((r) => !r.ok).length,
    };
  }

  /**
   * Phones' own witness orders, kept off the stage feed like the watchers' test orders. The id is known before
   * the phone's result arrives, so an order is recognized even if its result is late or never sent.
   */
  const isWitnessOrder = ({ orderId, cafe } = {}) => {
    if (!enabled || typeof orderId !== "string") return false;
    if (witnessOrders.has(orderId)) return true;
    if (typeof cafe !== "string") return false;
    for (const id of scheduled) if (witnessOrderId({ chainId, contract: bond, outageId: id, cafe }) === orderId) return true;
    return false;
  };

  /** The server calls this with the current outage; the evidence is published when the window closes. */
  function observe(outage) {
    // No outage known (yet): after a restart the first reads may come before the server knows the current one,
    // and an outage found on disk may still have its window open. Nothing is closed until the outage is known.
    if (!enabled || !outage) return;
    const opened = openedAtMs(outage);
    // A round that failed (RPC busy) is tried again on a later /state read, without a restart. Every outage
    // waiting for one, not only the current one: a new outage may have opened since.
    for (const [id, at] of retryAt) {
      // The current outage's window may still be open, or its opening time not known yet: its own timer handles it.
      if (id === outage.id && (opened == null || now() < opened + acceptMs)) continue;
      if (now() >= at && !running.has(id)) {
        retryAt.delete(id);
        finalize(id);
      }
    }
    if (scheduled.has(outage.id)) return;
    // Without an opening time the window is not open yet: wait for a read that has it (logged once).
    if (opened == null) {
      if (!noOpeningTime.has(outage.id)) log(`witness ${outage.id}: no opening time yet, waiting for it`);
      noOpeningTime.add(outage.id);
      return;
    }
    scheduled.add(outage.id);
    setTimer(() => finalize(outage.id), Math.max(0, opened + acceptMs - now()));
  }

  /** Writes the evidence file and records it on chain. Never throws; tries again a few times. Runs once per outage. */
  function finalize(outageId) {
    if (!running.has(outageId)) {
      running.set(outageId, finalizeOnce(outageId).then((result) => {
        if (result !== AGAIN) return result;
        running.delete(outageId);
        retryAt.set(outageId, now() + retryLaterMs);
        return null;
      }));
    }
    return running.get(outageId);
  }
  async function finalizeOnce(outageId) {
    const results = [...resultsOf(outageId).values()];
    if (results.length === 0) {
      log(`witness ${outageId}: no results, nothing to record`);
      return null;
    }
    const evidence = buildEvidence({ chainId, contract: bond, outageId }, results);
    const bytes = serializeEvidence(evidence);
    const hash = hashEvidence(bytes);
    const file = home && path.join(home, `outage-${outageId}.json`);
    const publish = async () => {
      if (!file) return;
      await mkdir(home, { recursive: true });
      await writeFile(`${file}.tmp`, bytes);
      await rename(`${file}.tmp`, file);
    };
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const onChain = recordedHash ? await recordedHash(outageId) : null;
        if (onChain && onChain !== ZERO_HASH) {
          // Recorded before: by an earlier try whose answer was lost, or before a restart. The same results give
          // the same bytes, so the file can take its name. Anything else is left as it is.
          if (onChain.toLowerCase() !== hash) {
            log(`witness ${outageId}: chain has another hash (${onChain}), file left as it is`);
            return null;
          }
          await publish();
          log(`witness ${outageId}: already on chain, file published`);
          return { hash, tx: null, file, total: evidence.total, failed: evidence.failed };
        }
        const tx = record ? await record(outageId, evidence.total, evidence.failed, hash) : null;
        // The file takes its public name only once its hash is on chain (or when there is no chain).
        await publish();
        log(`witness ${outageId}: ${evidence.failed}/${evidence.total} failed, ${hash}${tx ? ` (${tx})` : ""}`);
        return { hash, tx, file, total: evidence.total, failed: evidence.failed };
      } catch (error) {
        log(`witness ${outageId} not recorded (try ${attempt}/${retries}): ${error.shortMessage ?? error.message}`);
        if (attempt < retries) await sleep(retryMs);
      }
    }
    log(`witness ${outageId}: will try again in ${Math.round(retryLaterMs / 1000)} s`);
    return AGAIN;
  }

  return { enabled, accept, summary, observe, finalize, isWitnessOrder };
}

/**
 * WitnessLog over viem. Pass `write` to send through the server's own transaction queue (one wallet,
 * one nonce sequence); otherwise a wallet client is used directly. Refuses to record into a WitnessLog
 * that belongs to another UptimeBond.
 */
export function witnessLogRecorder({ publicClient, walletClient = null, write = null, address, uptimeBond }) {
  const read = (functionName, args = []) => publicClient.readContract({ address, abi: WITNESS_LOG_ABI, functionName, args });
  let checked = false;
  const ensureBond = async () => {
    if (checked) return;
    const owner = await read("uptimeBond");
    if (owner.toLowerCase() !== uptimeBond.toLowerCase()) throw new Error(`WitnessLog ${address} belongs to UptimeBond ${owner}, not ${uptimeBond}`);
    checked = true;
  };
  return {
    recordedHash: async (outageId) => {
      await ensureBond();
      return (await read("resultOf", [BigInt(outageId)])).evidenceHash;
    },
    record: async (outageId, total, failed, hash) => {
      await ensureBond();
      const args = [BigInt(outageId), total, failed, hash];
      if (write) return write({ address, abi: WITNESS_LOG_ABI, functionName: "record", args });
      const { request } = await publicClient.simulateContract({ address, abi: WITNESS_LOG_ABI, functionName: "record", args, account: walletClient.account });
      const tx = await walletClient.writeContract({ ...request, abi: WITNESS_LOG_ABI });
      const receipt = await publicClient.waitForTransactionReceipt({ hash: tx, timeout: 30_000 });
      if (receipt.status !== "success") throw new Error(`transaction ${tx} reverted`);
      return tx;
    },
  };
}
