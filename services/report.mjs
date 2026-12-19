// Outage report (#10): from 5 minutes before the outage opened until 5 minutes after the last payment.
// Part 1 is published as soon as the payout ends, part 2 five minutes later. The file goes on the website;
// only its SHA-256 fingerprint goes on chain (ReportLog). Breaking here never touches payouts or screens.
//
// The report holds no IP address and no device data. Customers appear by cafe name only.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, parseAbi, verifyMessage } from "viem";

export const REPORT_VERSION = 1;
export const BEFORE_MS = 5 * 60_000;
export const AFTER_MS = 5 * 60_000;
/** Watchers check about once a second; a longer silence is shown as "kayıt yok". */
export const GAP_MS = 5_000;

export const UPTIME_BOND_EVENTS = parseAbi([
  "event OutageOpened(uint256 indexed outageId, address indexed watcher, uint256 customerCount)",
  "event VoteCast(uint256 indexed outageId, address indexed watcher, bool isDown)",
  "event OutageDecided(uint256 indexed outageId, bool isDown, uint256 customerCount, uint256 amountEach)",
  "event OutageExpired(uint256 indexed outageId)",
  "event WatcherSlashed(uint256 indexed outageId, address indexed watcher, uint256 amount)",
  "event Paid(uint256 indexed outageId, address indexed customer, uint256 amount)",
  "event PaymentFailed(uint256 indexed outageId, address indexed customer, uint256 amount)",
  "event RecoveryConfirmed(uint256 indexed outageId)",
]);

export const REPORT_LOG_ABI = parseAbi([
  "function publish(uint256 outageId, uint8 part, bytes32 hash)",
  "function reportHash(uint256 outageId, uint8 part) view returns (bytes32)",
]);

/** Time range a part covers, in ms. Part 1: 5 min before opening → payout end. Part 2: payout end → +5 min. */
export function reportWindow(part, { openedAt, payoutDoneAt }) {
  if (part === 1) return { from: openedAt - BEFORE_MS, to: payoutDoneAt };
  if (part === 2) return { from: payoutDoneAt, to: payoutDoneAt + AFTER_MS };
  throw new Error("part must be 1 or 2");
}

/**
 * When the payout of a "down" outage ended, read from its chain events: the last Paid or PaymentFailed,
 * or the decision itself when there was nobody (or no money) to pay. null while payments are still due.
 */
export function payoutDoneAtFrom(chainEvents) {
  const decided = chainEvents.find((e) => e.type === "OutageDecided" && e.args?.isDown);
  if (!decided) return null;
  const due = BigInt(decided.args.amountEach ?? 0n) === 0n ? 0 : Number(decided.args.customerCount ?? 0);
  const payments = chainEvents.filter((e) => e.type === "Paid" || e.type === "PaymentFailed");
  if (payments.length < due) return null;
  return due === 0 ? decided.at : Math.max(...payments.map((e) => e.at));
}

/** The signed text of a watcher log, as in SPEC.md: JSON.stringify of the checks array. */
export const watcherLogMessage = (checks) => JSON.stringify(checks);

async function verifyBatch(batch) {
  try {
    return await verifyMessage({
      address: batch.watcher,
      message: watcherLogMessage(batch.checks),
      signature: batch.signature,
    });
  } catch {
    return false;
  }
}

/** Times inside [from, to] with no check for longer than GAP_MS, including the edges. */
export function findGaps(times, { from, to }, gapMs = GAP_MS) {
  const sorted = times.filter((t) => t >= from && t <= to).sort((a, b) => a - b);
  const gaps = [];
  let last = from;
  for (const t of sorted) {
    if (t - last > gapMs) gaps.push({ from: last, to: t });
    last = t;
  }
  if (to - last > gapMs) gaps.push({ from: last, to });
  return gaps;
}

/**
 * Builds one part of the report. Pure: same input, same bytes.
 * - watcherLogs: POST /watcher-log bodies (SPEC.md). Whole signed batches that touch the window are kept,
 *   so anyone can check the signatures again; unsigned or wrongly signed batches are left out and counted.
 * - chainEvents: from fetchChainEvents().
 * - companyLog: optional [{ at, text }], shown with the label "firma beyanı".
 * - names: optional { address: cafeName } so customers show by cafe name only.
 */
export async function buildReport({
  env,
  chainId,
  uptimeBond,
  outageId,
  part,
  openedAt,
  payoutDoneAt,
  generatedAt,
  watcherLogs = [],
  chainEvents = [],
  companyLog = null,
  names = {},
}) {
  const window = reportWindow(part, { openedAt, payoutDoneAt });
  const inWindow = (t) => t >= window.from && t <= window.to;

  const byWatcher = new Map();
  let rejectedBatches = 0;
  for (const batch of watcherLogs) {
    if (!Array.isArray(batch?.checks) || !batch.checks.some((c) => inWindow(c.at))) continue;
    if (!(await verifyBatch(batch))) {
      rejectedBatches += 1;
      continue;
    }
    const key = getAddress(batch.watcher);
    if (!byWatcher.has(key)) byWatcher.set(key, []);
    byWatcher.get(key).push({ checks: batch.checks, signature: batch.signature });
  }

  const watchers = [...byWatcher.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([watcher, batches]) => {
      batches.sort((a, b) => a.checks[0].at - b.checks[0].at);
      const times = batches.flatMap((b) => b.checks.map((c) => c.at));
      const checks = batches.flatMap((b) => b.checks).filter((c) => inWindow(c.at));
      return {
        watcher,
        checks: checks.length,
        failed: checks.filter((c) => !c.ok).length,
        gaps: findGaps(times, window),
        batches,
      };
    });

  const lowerNames = Object.fromEntries(Object.entries(names).map(([a, n]) => [a.toLowerCase(), n]));
  const nameOf = (address) => lowerNames[String(address).toLowerCase()] ?? "bilinmeyen";
  const chain = chainEvents
    .filter((e) => e.at >= window.from && e.at <= window.to)
    .sort((a, b) => a.block - b.block || a.logIndex - b.logIndex)
    .map(({ type, tx, block, at, args }) => {
      const out = { type, tx, block, at, ...args };
      // Customers by cafe name only, never by address.
      if ("customer" in out) {
        out.customer = nameOf(out.customer);
      }
      return out;
    });

  return {
    version: REPORT_VERSION,
    env,
    chainId,
    uptimeBond,
    outageId,
    part,
    window,
    generatedAt,
    note: "Parmak izi dosyanın sonradan değişmediğini gösterir; içeriğin doğru olduğunu tek başına kanıtlamaz.",
    watchers,
    rejectedBatches,
    missingWatchers: watchers.length === 0 ? "kayıt yok" : null,
    chain,
    // Part 2 says whether the service came back by the end of the window ("düzelmedi" otherwise).
    recovered: chainEvents.some((e) => e.type === "RecoveryConfirmed" && e.at <= window.to),
    company: companyLog ? { label: "firma beyanı", log: companyLog.filter((l) => inWindow(l.at)) } : null,
  };
}

/** The exact bytes that are published and hashed. */
export function serializeReport(report) {
  return JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
}

/** SHA-256 of the file bytes, as 0x-prefixed bytes32 for ReportLog. */
export function hashReport(bytes) {
  return "0x" + createHash("sha256").update(bytes).digest("hex");
}

/** Reads every UptimeBond event of one outage, with block times in ms. */
export async function fetchChainEvents({ publicClient, uptimeBond, fromBlock, outageId }) {
  const logs = await publicClient.getContractEvents({
    address: uptimeBond,
    abi: UPTIME_BOND_EVENTS,
    fromBlock: BigInt(fromBlock),
    args: { outageId: BigInt(outageId) },
    strict: true,
  });
  const times = new Map();
  for (const log of logs) {
    if (!times.has(log.blockNumber)) {
      const block = await publicClient.getBlock({ blockNumber: log.blockNumber });
      times.set(log.blockNumber, Number(block.timestamp) * 1000);
    }
  }
  return logs.map((log) => {
    const { outageId: _id, ...args } = log.args;
    return {
      type: log.eventName,
      tx: log.transactionHash,
      block: Number(log.blockNumber),
      logIndex: log.logIndex,
      at: times.get(log.blockNumber),
      args,
    };
  });
}

/** Writes the file, then its fingerprint on chain. Returns where the file is and the transaction. */
export async function publishReport({ report, dir, walletClient, publicClient, reportLog }) {
  const bytes = serializeReport(report);
  const hash = hashReport(bytes);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `outage-${report.outageId}-part-${report.part}.json`);
  await writeFile(file, bytes);
  let tx = null;
  if (walletClient && reportLog) {
    tx = await walletClient.writeContract({
      address: reportLog,
      abi: REPORT_LOG_ABI,
      functionName: "publish",
      args: [BigInt(report.outageId), report.part, hash],
    });
    await publicClient.waitForTransactionReceipt({ hash: tx });
  }
  return { file, hash, tx };
}

/**
 * Builds and publishes one part from live sources. The server passes its own clients and stores;
 * every source is read when the part is due, so part 2 sees the five minutes after the payout.
 *   getWatcherLogs(): POST /watcher-log bodies the server kept (SPEC.md)
 *   getNames(): { address: cafeName } for customers
 *   getCompanyLog(): optional [{ at, text }]
 */
export function makeReportPublisher({
  env,
  deployment,
  publicClient,
  walletClient = null,
  reportLog = null,
  dir,
  getWatcherLogs = async () => [],
  getNames = async () => ({}),
  getCompanyLog = async () => null,
  now = Date.now,
}) {
  return async ({ outageId, part, payoutDoneAt }) => {
    const chainEvents = await fetchChainEvents({
      publicClient,
      uptimeBond: deployment.uptimeBond,
      fromBlock: deployment.block,
      outageId,
    });
    const opened = chainEvents.find((e) => e.type === "OutageOpened");
    if (!opened) throw new Error(`outage ${outageId} was not opened on chain`);
    payoutDoneAt ??= payoutDoneAtFrom(chainEvents);
    if (payoutDoneAt == null) throw new Error(`outage ${outageId} has no finished payout on chain yet`);
    const report = await buildReport({
      env,
      chainId: deployment.chainId,
      uptimeBond: deployment.uptimeBond,
      outageId,
      part,
      openedAt: opened.at,
      payoutDoneAt,
      generatedAt: now(),
      watcherLogs: await getWatcherLogs(),
      chainEvents,
      companyLog: await getCompanyLog(),
      names: await getNames(),
    });
    const result = await publishReport({ report, dir, walletClient, publicClient, reportLog });
    return { ...result, payoutDoneAt };
  };
}

/**
 * Publishes part 1 as soon as the payout ends and part 2 AFTER_MS later. The server calls
 * onPayoutDone(outageId) once it has carried the payout to the end; the payout time is read from the chain
 * (pass payoutDoneAt only to override it). Calling it again for the same outage does nothing. Each part is tried once per outage;
 * a failure is logged and never thrown, so reporting cannot stop payouts or screens.
 */
export function createReportScheduler({
  publish,
  log = console.log,
  now = Date.now,
  setTimer = (fn, ms) => setTimeout(fn, ms),
}) {
  const started = new Set();
  const results = new Map();

  async function run(outageId, part, payoutDoneAt) {
    const key = `${outageId}:${part}`;
    if (started.has(key)) return results.get(key);
    started.add(key);
    try {
      const result = await publish({ outageId, part, payoutDoneAt });
      log(`report ${key} published: ${result.hash}${result.tx ? ` (${result.tx})` : ""}`);
      results.set(key, result);
    } catch (error) {
      // AlreadyPublished after a restart means the chain already holds this part: nothing to redo.
      log(`report ${key} not published: ${error.shortMessage ?? error.message}`);
      results.set(key, null);
    }
    return results.get(key);
  }

  async function onPayoutDone(outageId, payoutDoneAt) {
    const id = Number(outageId);
    if (started.has(`${id}:1`)) return results.get(`${id}:1`);
    const first = await run(id, 1, payoutDoneAt);
    const at = payoutDoneAt ?? first?.payoutDoneAt ?? now();
    setTimer(() => run(id, 2, at), Math.max(0, at + AFTER_MS - now()));
    return first;
  }

  return { onPayoutDone, run, results };
}

/** Reads watcher log batches saved as JSON files (one POST /watcher-log body, or an array of them, per file). */
export async function readWatcherLogs(dir) {
  let files;
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const batches = [];
  for (const f of files.filter((f) => f.endsWith(".json")).sort()) {
    const data = JSON.parse(await readFile(path.join(dir, f), "utf8"));
    batches.push(...(Array.isArray(data) ? data : [data]));
  }
  return batches;
}

// Command line, for rehearsals until the server schedules reports itself:
//   BOND_ENV=rehearsal RPC_URL=... node services/report.mjs --outage 1 --part 1 [--logs data/watcher-logs]
// Publishing on chain needs PRIVATE_KEY (the ReportLog publisher) and REPORT_LOG in the environment;
// without them only the file is written.
async function main() {
  const { parseArgs } = await import("node:util");
  const { createPublicClient, createWalletClient, http } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { values } = parseArgs({
    options: {
      outage: { type: "string" },
      part: { type: "string" },
      "paid-at": { type: "string" },
      logs: { type: "string", default: "data/watcher-logs" },
      out: { type: "string", default: "data/reports" },
    },
  });
  const env = process.env.BOND_ENV;
  if (env !== "rehearsal" && env !== "stage") throw new Error("Set BOND_ENV to rehearsal or stage.");
  if (!process.env.RPC_URL) throw new Error("Set RPC_URL.");
  const deployments = JSON.parse(await readFile(new URL("../deployments.json", import.meta.url), "utf8"));
  const d = deployments[env];
  if (!d) throw new Error(`No ${env} entry in deployments.json`);

  const outageId = Number(values.outage);
  const part = Number(values.part);
  const payoutDoneAt = values["paid-at"] ? Number(values["paid-at"]) : undefined;
  if (!(outageId > 0) || ![1, 2].includes(part)) throw new Error("Give --outage and --part 1|2 (--paid-at <ms> is optional).");

  const publicClient = createPublicClient({ transport: http(process.env.RPC_URL) });
  const key = process.env.PRIVATE_KEY;
  const reportLog = process.env.REPORT_LOG;
  const walletClient = key && reportLog
    ? createWalletClient({ account: privateKeyToAccount(key), transport: http(process.env.RPC_URL) })
    : null;
  const publish = makeReportPublisher({
    env,
    deployment: d,
    publicClient,
    walletClient,
    reportLog,
    dir: path.join(values.out, env),
    getWatcherLogs: () => readWatcherLogs(values.logs),
  });
  const result = await publish({ outageId, part, payoutDoneAt });
  console.log(`report: ${result.file}\nsha256: ${result.hash}\ntx: ${result.tx ?? "not published (no PRIVATE_KEY/REPORT_LOG)"}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
