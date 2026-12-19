// Hall witness (#11). When an outage opens, phones in the hall try one order each and sign the result.
// The server checks each result, keeps one per registered phone, shows the totals on the projector and,
// once the window closes, publishes the evidence file and records its SHA-256 in WitnessLog.
//
// Evidence only: nothing here touches the decision or the payments, and every error is logged, never thrown.
// Turned off with one setting (WITNESS=off): then the server accepts nothing and /state.witness is null,
// so phones do not try and the projector shows no box.
//
// Wiring in the server (#7), roughly:
//   const witness = createWitness({ enabled: process.env.WITNESS !== "off", registry, dir, record, isRecorded });
//   POST /witness  → const { status, data } = await witness.accept(body, currentOutage); send(status, data)
//   GET /state     → witness.observe(currentOutage); state.witness = witness.summary(currentOutage?.id)
// where currentOutage is { id, openedAt } (openedAt in ms) or null.
import { createHash } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { isAddress, verifyMessage } from "viem";
import { witnessMessage } from "../screens/phone/witness.js";

export const ACCEPT_MS = 120_000; // results are taken for 2 minutes after the outage opened
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
];

/** The evidence file: every accepted, signed result, sorted, so anyone can check each signature again. */
export function buildEvidence(outageId, results) {
  const sorted = [...results].sort((a, b) => a.address.localeCompare(b.address));
  return {
    version: 1,
    outageId,
    note: "Salon tanığı: her telefon kendi sipariş denemesini imzaladı. Yalnız kanıttır, karara ve ödemeye etkisi yoktur.",
    message: "Kesinti Kefili tanik\\nkesinti <outageId>\\nsiparis <orderId>\\n<gecti|gecmedi>",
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
  dir = null,
  record = null, // async (outageId, total, failed, hash) => tx hash
  isRecorded = null, // async (outageId) => boolean
  acceptMs = ACCEPT_MS,
  retries = 3,
  retryMs = 10_000,
  now = Date.now,
  log = console.log,
  setTimer = (fn, ms) => setTimeout(fn, ms),
}) {
  const outages = new Map(); // outageId -> Map(address -> result)
  const scheduled = new Set();
  const finished = new Map(); // outageId -> { hash, tx } | null

  const resultsOf = (id) => {
    if (!outages.has(id)) outages.set(id, new Map());
    return outages.get(id);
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
      if (!outage || outage.id !== outageId || now() - outage.openedAt > acceptMs) return { status: 409, data: { error: "outage" } };
      const customer = registry.find(address);
      if (!customer) return { status: 403, data: { error: "unknown" } };
      const valid = await verifyMessage({ address, message: witnessMessage({ outageId, orderId, ok }), signature }).catch(() => false);
      if (!valid) return { status: 401, data: { error: "signature" } };
      const results = resultsOf(outageId);
      // One result per phone: the first one stays, a repeat (a retry after a lost answer) changes nothing.
      if (results.has(customer.address)) return { status: 200, data: { status: "already" } };
      results.set(customer.address, { address: customer.address, orderId, ok, signature });
      return { status: 200, data: { status: "accepted" } };
    } catch (error) {
      log(`witness result not taken: ${error.message}`);
      return { status: 500, data: { error: "server" } };
    }
  }

  /** For /state: null when the witness is off, so phones and the projector leave it alone. */
  function summary(outageId) {
    if (!enabled) return null;
    if (outageId == null) return { outageId: null, total: 0, failed: 0 };
    const results = [...resultsOf(outageId).values()];
    return { outageId, total: results.length, failed: results.filter((r) => !r.ok).length };
  }

  /** The server calls this with the current outage; the evidence is published when the window closes. */
  function observe(outage) {
    if (!enabled || !outage || scheduled.has(outage.id)) return;
    scheduled.add(outage.id);
    setTimer(() => finalize(outage.id), Math.max(0, outage.openedAt + acceptMs - now()));
  }

  /** Writes the evidence file and records it on chain. Never throws; tries again a few times. Runs once per outage. */
  const running = new Map();
  function finalize(outageId) {
    if (!running.has(outageId)) running.set(outageId, finalizeOnce(outageId));
    return running.get(outageId);
  }
  async function finalizeOnce(outageId) {
    const results = [...resultsOf(outageId).values()];
    if (results.length === 0) {
      log(`witness ${outageId}: no results, nothing to record`);
      finished.set(outageId, null);
      return null;
    }
    const evidence = buildEvidence(outageId, results);
    const bytes = serializeEvidence(evidence);
    const hash = hashEvidence(bytes);
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        // Already on chain (a restarted server): leave the published file as it is.
        if (isRecorded && (await isRecorded(outageId))) {
          log(`witness ${outageId}: already recorded on chain, file left as it is`);
          finished.set(outageId, null);
          return null;
        }
        let file = null;
        if (dir) {
          await mkdir(dir, { recursive: true });
          file = path.join(dir, `outage-${outageId}.json`);
          await writeFile(`${file}.tmp`, bytes);
        }
        const tx = record ? await record(outageId, evidence.total, evidence.failed, hash) : null;
        // The file takes its public name only once its hash is on chain (or when there is no chain).
        if (file) await rename(`${file}.tmp`, file);
        log(`witness ${outageId}: ${evidence.failed}/${evidence.total} failed, ${hash}${tx ? ` (${tx})` : ""}`);
        const result = { hash, tx, file, total: evidence.total, failed: evidence.failed };
        finished.set(outageId, result);
        return result;
      } catch (error) {
        log(`witness ${outageId} not recorded (try ${attempt}/${retries}): ${error.shortMessage ?? error.message}`);
        if (attempt < retries) await sleep(retryMs);
      }
    }
    finished.set(outageId, null);
    return null;
  }

  return { enabled, accept, summary, observe, finalize };
}

/**
 * WitnessLog over viem. Pass `write` to send through the server's own transaction queue (one wallet,
 * one nonce sequence); otherwise a wallet client is used directly.
 */
export function witnessLogRecorder({ publicClient, walletClient = null, write = null, address }) {
  return {
    isRecorded: async (outageId) => {
      const r = await publicClient.readContract({ address, abi: WITNESS_LOG_ABI, functionName: "resultOf", args: [BigInt(outageId)] });
      return /[1-9a-f]/i.test(r.evidenceHash.slice(2));
    },
    record: async (outageId, total, failed, hash) => {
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
