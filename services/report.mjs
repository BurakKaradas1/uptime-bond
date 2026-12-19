// Outage report (#10): from 5 minutes before the outage opened until 5 minutes after the last payment.
// Part 1 is published as soon as the payout ends, part 2 five minutes later. The file goes on the website;
// only its SHA-256 fingerprint goes on chain (ReportLog). Breaking here never touches payouts or screens.
//
// The report holds no IP address and no device data. Customers appear by cafe name only.
import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeAbiParameters, getAddress, getContractAddress, isAddress, parseAbi, parseAbiParameters, verifyMessage } from "viem";

export const REPORT_VERSION = 1;
export const BEFORE_MS = 5 * 60_000;
export const AFTER_MS = 5 * 60_000;
/** Watchers check about once a second; a longer silence is shown as "kayıt yok". */
export const GAP_MS = 5_000;
/** Monad's public RPC refused a 1000-block eth_getLogs and took 90; logs are read in pieces this size. */
export const LOG_CHUNK_BLOCKS = 90;
/** Part 2 is built this long after its window ends, so a node a few blocks behind has caught up. */
export const PART_2_DELAY_MS = 15_000;
/** Start reading logs a few blocks before the one whose time matches the opening, in case several share a second. */
const OPEN_MARGIN_BLOCKS = 20n;
const ZERO_HASH = `0x${"0".repeat(64)}`;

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

export const UPTIME_BOND_READ = parseAbi([
  "struct Outage { uint8 status; bool recovered; uint64 openedAt; uint8 downVotes; uint8 upVotes; uint32 customerCount; uint32 nextIndex; uint256 amountEach; }",
  "function getOutage(uint256 outageId) view returns (Outage)",
  "function isWatcher(address account) view returns (bool)",
]);

export const REPORT_LOG_ABI = parseAbi([
  "function publish(address bond, uint256 outageId, uint8 part, bytes32 hash)",
  "function reportHash(address bond, uint256 outageId, uint8 part) view returns (bytes32)",
  "error NotPublisher()",
  "error InvalidPart()",
  "error EmptyHash()",
  "error AlreadyPublished()",
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  // payBatch emits one Paid per customer even when the amount is 0, so every customer is due an event;
  // only an outage with nobody registered ends at the decision itself.
  const due = Number(decided.args.customerCount ?? 0);
  const payments = chainEvents.filter((e) => e.type === "Paid" || e.type === "PaymentFailed");
  if (payments.length < due) return null;
  return due === 0 ? decided.at : Math.max(...payments.map((e) => e.at));
}

/** The signed text of a watcher log, as in SPEC.md: JSON.stringify of the checks array. */
export const watcherLogMessage = (checks) => JSON.stringify(checks);

/** Shape check before anything reads a field: one broken batch must not stop the whole report. */
export function isWellFormedBatch(batch) {
  return (
    batch !== null &&
    typeof batch === "object" &&
    typeof batch.watcher === "string" &&
    isAddress(batch.watcher, { strict: false }) &&
    typeof batch.signature === "string" &&
    Array.isArray(batch.checks) &&
    batch.checks.length > 0 &&
    batch.checks.every(
      (c) =>
        c !== null &&
        typeof c === "object" &&
        typeof c.orderId === "string" &&
        typeof c.at === "number" &&
        Number.isFinite(c.at) &&
        typeof c.ok === "boolean",
    )
  );
}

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
 *   so anyone can check the signatures again. Counts and gaps use each orderId once, because a watcher resends
 *   a batch it got no answer for. Malformed, unsigned, wrongly signed and non-watcher batches are left out
 *   and counted by reason.
 * - watcherAddresses: the contract's watchers; a batch from any other address is refused, and each of them gets
 *   a row even when it sent nothing (then its whole window is a gap). Omit only in tests.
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
  watcherAddresses = null,
  chainEvents = [],
  companyLog = null,
  names = {},
}) {
  const window = reportWindow(part, { openedAt, payoutDoneAt });
  const inWindow = (t) => t >= window.from && t <= window.to;
  const allowed = watcherAddresses ? new Set(watcherAddresses.map((a) => a.toLowerCase())) : null;

  const byWatcher = new Map();
  const rejected = { malformed: 0, notWatcher: 0, badSignature: 0 };
  for (const batch of Array.isArray(watcherLogs) ? watcherLogs : []) {
    if (!isWellFormedBatch(batch)) {
      rejected.malformed += 1;
      continue;
    }
    if (!batch.checks.some((c) => inWindow(c.at))) continue;
    if (allowed && !allowed.has(batch.watcher.toLowerCase())) {
      rejected.notWatcher += 1;
      continue;
    }
    if (!(await verifyBatch(batch))) {
      rejected.badSignature += 1;
      continue;
    }
    const key = getAddress(batch.watcher);
    if (!byWatcher.has(key)) byWatcher.set(key, []);
    byWatcher.get(key).push({ checks: batch.checks, signature: batch.signature });
  }

  // A watcher that sent nothing at all still gets its row: its silence is part of the report.
  for (const a of watcherAddresses ?? []) {
    const key = getAddress(a);
    if (!byWatcher.has(key)) byWatcher.set(key, []);
  }

  const watchers = [...byWatcher.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([watcher, batches]) => {
      batches.sort((a, b) => a.checks[0].at - b.checks[0].at || a.signature.localeCompare(b.signature));
      // One check per orderId: a resent batch must not count twice.
      const unique = new Map();
      for (const c of batches.flatMap((b) => b.checks)) if (!unique.has(c.orderId)) unique.set(c.orderId, c);
      const all = [...unique.values()];
      const checks = all.filter((c) => inWindow(c.at));
      return {
        watcher,
        checks: checks.length,
        failed: checks.filter((c) => !c.ok).length,
        gaps: findGaps(all.map((c) => c.at), window),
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
    rejectedBatches: rejected.malformed + rejected.notWatcher + rejected.badSignature,
    rejected,
    missingWatchers: watchers.every((w) => w.checks === 0) ? "kayıt yok" : null,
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

/** First block whose timestamp is at or after `seconds`, between `low` and the latest block. */
export async function firstBlockAtOrAfter(publicClient, seconds, low) {
  let lo = BigInt(low);
  let hi = await publicClient.getBlockNumber();
  const at = async (n) => (await publicClient.getBlock({ blockNumber: n })).timestamp;
  if ((await at(hi)) < BigInt(seconds)) return hi;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if ((await at(mid)) < BigInt(seconds)) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

/**
 * Reads every UptimeBond event of one outage, with block times in ms.
 * Starts near the block that opened the outage (found by its time, not by scanning from deployment)
 * and asks for at most LOG_CHUNK_BLOCKS blocks per request, which Monad's public RPC accepts.
 * With `part`, it stops once the payout is complete on chain and the blocks read reach the end of that part's
 * window (the payout end, or five minutes after it for part 2), instead of reading on to the latest block.
 */
export async function fetchChainEvents({ publicClient, uptimeBond, fromBlock, outageId, part = null, chunk = LOG_CHUNK_BLOCKS, pauseMs = 50 }) {
  const outage = await publicClient.readContract({
    address: uptimeBond,
    abi: UPTIME_BOND_READ,
    functionName: "getOutage",
    args: [BigInt(outageId)],
  });
  if (Number(outage.status) === 0) return []; // never opened

  const openBlock = await firstBlockAtOrAfter(publicClient, outage.openedAt, fromBlock);
  let start = openBlock - OPEN_MARGIN_BLOCKS;
  if (start < BigInt(fromBlock)) start = BigInt(fromBlock);
  const latest = await publicClient.getBlockNumber();

  const times = new Map();
  const timeOf = async (n) => {
    if (!times.has(n)) times.set(n, Number((await publicClient.getBlock({ blockNumber: n })).timestamp) * 1000);
    return times.get(n);
  };
  const toEvents = async (list) => {
    const out = [];
    for (const log of list) {
      const { outageId: _id, ...args } = log.args;
      out.push({ type: log.eventName, tx: log.transactionHash, block: Number(log.blockNumber), logIndex: log.logIndex, at: await timeOf(log.blockNumber), args });
    }
    return out;
  };

  const logs = [];
  for (let from = start; from <= latest; from += BigInt(chunk)) {
    const to = from + BigInt(chunk) - 1n > latest ? latest : from + BigInt(chunk) - 1n;
    logs.push(
      ...(await publicClient.getContractEvents({
        address: uptimeBond,
        abi: UPTIME_BOND_EVENTS,
        fromBlock: from,
        toBlock: to,
        args: { outageId: BigInt(outageId) },
        strict: true,
      })),
    );
    if (pauseMs) await sleep(pauseMs); // the public RPC allows about 20 requests a second, shared with others
    if (part !== null && logs.some((l) => l.eventName === "OutageDecided")) {
      const paidAt = payoutDoneAtFrom(await toEvents(logs));
      if (paidAt !== null && (await timeOf(to)) >= paidAt + (part === 2 ? AFTER_MS : 0)) return toEvents(logs);
    }
  }
  if (part === 2) {
    // The node may be a few blocks behind: a part 2 read before the chain reaches its window end would miss the
    // last events (and maybe the recovery). Throw, so the scheduler tries again a little later.
    const paidAt = payoutDoneAtFrom(await toEvents(logs));
    if (paidAt !== null && (await timeOf(latest)) < paidAt + AFTER_MS) {
      throw new Error(`the chain has not reached the end of part 2 yet (block ${latest})`);
    }
  }
  return toEvents(logs);
}

/**
 * The three watchers fixed in the UptimeBond constructor, read from its deployment transaction: the contract keeps
 * them private and the list never changes. The deployment is found in deployment.block by sender and nonce.
 */
export async function watchersFromDeployment({ publicClient, uptimeBond, block }) {
  const { transactions } = await publicClient.getBlock({ blockNumber: BigInt(block), includeTransactions: true });
  const tx = transactions.find(
    (t) => t.to == null && getContractAddress({ from: t.from, nonce: BigInt(t.nonce) }).toLowerCase() === uptimeBond.toLowerCase(),
  );
  if (!tx) throw new Error(`no deployment of ${uptimeBond} in block ${block}`);
  // constructor(address server, address[] watchers, uint256 payoutEach, uint256 slashAmount): the encoded
  // arguments are the last 8 words of the input (4 head words, the array length and 3 addresses).
  const args = `0x${tx.input.slice(-8 * 64)}`;
  const [, watchers] = decodeAbiParameters(parseAbiParameters("address, address[], uint256, uint256"), args);
  return watchers.map((w) => getAddress(w));
}

/** The fingerprint already on chain for this part, or null. */
export async function readPublishedHash({ publicClient, reportLog, uptimeBond, outageId, part }) {
  const hash = await publicClient.readContract({
    address: reportLog,
    abi: REPORT_LOG_ABI,
    functionName: "reportHash",
    args: [uptimeBond, BigInt(outageId), part],
  });
  return hash === ZERO_HASH ? null : hash;
}

export const reportFileName = (outageId, part) => `outage-${outageId}-part-${part}.json`;
const isAlreadyPublished = (error) => /AlreadyPublished/.test(`${error?.shortMessage ?? ""} ${error?.message ?? ""}`);

const exists = (file) => access(file).then(() => true, () => false);
/** Where a file waits until the chain accepts its hash: named by that hash, so a later run can still find it. */
const pendingName = (file, hash) => `${file}.${hash.slice(2, 18)}.pending`;

/**
 * A part already on chain whose file is missing: an earlier run sent the hash but stopped before moving the file
 * into place (an RPC error while waiting for the receipt, a restart). Its file waits under the hash's name.
 */
async function adoptPending(file, onchain) {
  if (await exists(file)) return true;
  const pending = pendingName(file, onchain);
  if (!(await exists(pending))) return false;
  if (hashReport(await readFile(pending)) !== onchain) return false;
  await rename(pending, file);
  return true;
}

/**
 * Publishes one part. A part already on chain is never rewritten: its file is kept, or moved into place from where
 * an interrupted run left it. The new file waits under a name made from its hash and moves into place only after
 * the chain accepted that hash, so the published file always matches the fingerprint; if sending fails it stays
 * there for the next run. Without a way to send, the file gets an ".unpublished" name instead.
 *
 * Sending: pass `write` to use the server's own transaction queue (the publisher is the server wallet, and two
 * senders on one wallet fight over nonces). It takes { address, abi, functionName, args } and must resolve only
 * once the transaction is mined successfully (to its hash, or to { hash }), and throw otherwise. walletClient is
 * for a wallet nothing else uses, such as the command line below.
 */
export async function publishReport({ report, dir, write = null, walletClient = null, publicClient = null, reportLog = null }) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, reportFileName(report.outageId, report.part));
  const key = { publicClient, reportLog, uptimeBond: report.uptimeBond, outageId: report.outageId, part: report.part };
  const already = async (onchain) => ({ file, hash: onchain, tx: null, alreadyPublished: true, fileMissing: !(await adoptPending(file, onchain)) });

  if (publicClient && reportLog) {
    const onchain = await readPublishedHash(key);
    if (onchain) return already(onchain);
  }

  const bytes = serializeReport(report);
  const hash = hashReport(bytes);
  if ((!write && !walletClient) || !reportLog) {
    const draft = file.replace(/\.json$/, ".unpublished.json");
    await writeFile(draft, bytes);
    return { file: draft, hash, tx: null, alreadyPublished: false };
  }

  const pending = pendingName(file, hash);
  await writeFile(pending, bytes);
  const call = { address: reportLog, abi: REPORT_LOG_ABI, functionName: "publish", args: [report.uptimeBond, BigInt(report.outageId), report.part, hash] };
  let tx;
  try {
    if (write) {
      const sent = await write(call);
      tx = typeof sent === "string" ? sent : sent?.hash ?? null;
    } else {
      tx = await walletClient.writeContract(call);
      const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
      if (receipt.status !== "success") throw new Error(`publish ${tx} reverted`);
    }
  } catch (error) {
    // The hash may be on chain anyway (lost answer): keep the waiting file, the next run moves it into place.
    if (!isAlreadyPublished(error)) throw error;
    // Another run won the slot between our read and our write.
    const onchain = await readPublishedHash(key);
    if (onchain !== hash) await rm(pending, { force: true });
    return already(onchain);
  }
  await rename(pending, file);
  return { file, hash, tx, alreadyPublished: false };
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
  write = null,
  walletClient = null,
  reportLog = null,
  dir,
  getWatcherLogs = async () => [],
  getNames = async () => ({}),
  getCompanyLog = async () => null,
  now = Date.now,
  pauseMs,
}) {
  let watchers = null; // fixed at deployment, read once
  const contractWatchers = async () =>
    (watchers ??= await watchersFromDeployment({ publicClient, uptimeBond: deployment.uptimeBond, block: deployment.block }));

  return async ({ outageId, part, payoutDoneAt }) => {
    const file = path.join(dir, reportFileName(outageId, part));
    if (reportLog) {
      const onchain = await readPublishedHash({ publicClient, reportLog, uptimeBond: deployment.uptimeBond, outageId, part });
      if (onchain) {
        const fileMissing = !(await adoptPending(file, onchain));
        // The scheduler needs the payout end to time part 2, also when part 1 was published before a restart.
        if (payoutDoneAt == null) {
          const events = await fetchChainEvents({
            publicClient,
            uptimeBond: deployment.uptimeBond,
            fromBlock: deployment.block,
            outageId,
            part: 1,
            ...(pauseMs === undefined ? {} : { pauseMs }),
          });
          payoutDoneAt = payoutDoneAtFrom(events);
          if (payoutDoneAt == null) throw new Error(`outage ${outageId} has no finished payout on chain yet`);
        }
        return { file, hash: onchain, tx: null, alreadyPublished: true, fileMissing, payoutDoneAt };
      }
    }
    const chainEvents = await fetchChainEvents({
      publicClient,
      uptimeBond: deployment.uptimeBond,
      fromBlock: deployment.block,
      outageId,
      part,
      ...(pauseMs === undefined ? {} : { pauseMs }),
    });
    const opened = chainEvents.find((e) => e.type === "OutageOpened");
    if (!opened) throw new Error(`outage ${outageId} was not opened on chain`);
    payoutDoneAt ??= payoutDoneAtFrom(chainEvents);
    if (payoutDoneAt == null) throw new Error(`outage ${outageId} has no finished payout on chain yet`);

    const watcherLogs = await getWatcherLogs();
    const report = await buildReport({
      env,
      chainId: deployment.chainId,
      uptimeBond: deployment.uptimeBond,
      outageId,
      part,
      openedAt: opened.at,
      payoutDoneAt,
      generatedAt: now(),
      watcherLogs,
      watcherAddresses: await contractWatchers(),
      chainEvents,
      companyLog: await getCompanyLog(),
      names: await getNames(),
    });
    const result = await publishReport({ report, dir, write, walletClient, publicClient, reportLog });
    return { ...result, payoutDoneAt };
  };
}

/**
 * Publishes part 1 as soon as the payout ends and part 2 AFTER_MS later. The server calls
 * onPayoutDone(outageId) once it has carried the payout to the end; the payout time is read from the chain
 * (pass payoutDoneAt only to override it). Calling it again for the same outage does nothing more.
 * A failed part is retried `attempts` times, `retryMs` apart; after that a later onPayoutDone tries again.
 * Nothing here ever throws, so reporting cannot stop payouts or screens.
 */
export function createReportScheduler({
  publish,
  log = console.log,
  now = Date.now,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  wait = sleep,
  attempts = 3,
  retryMs = 10_000,
}) {
  const running = new Map(); // key -> promise of the current try
  const results = new Map(); // key -> finished result
  const secondScheduled = new Set();

  function run(outageId, part, payoutDoneAt) {
    const key = `${outageId}:${part}`;
    if (results.has(key)) return Promise.resolve(results.get(key));
    if (running.has(key)) return running.get(key);
    const job = (async () => {
      for (let i = 1; i <= attempts; i++) {
        try {
          const result = await publish({ outageId, part, payoutDoneAt });
          log(
            result.alreadyPublished
              ? `report ${key} already on chain: ${result.hash}${result.fileMissing ? " (its file is missing here)" : ""}`
              : `report ${key} published: ${result.hash}${result.tx ? ` (${result.tx})` : ""}`,
          );
          results.set(key, result);
          return result;
        } catch (error) {
          log(`report ${key} not published (try ${i}/${attempts}): ${error.shortMessage ?? error.message}`);
          if (i < attempts) await wait(retryMs);
        }
      }
      return null;
    })().finally(() => running.delete(key));
    running.set(key, job);
    return job;
  }

  async function onPayoutDone(outageId, payoutDoneAt) {
    const id = Number(outageId);
    const first = await run(id, 1, payoutDoneAt);
    if (!secondScheduled.has(id)) {
      const at = payoutDoneAt ?? first?.payoutDoneAt;
      if (at != null) {
        secondScheduled.add(id);
        // A little after the window end, so the chain has usually reached it (part 2 throws and retries if not).
        // If every try fails, a later onPayoutDone schedules part 2 again.
        setTimer(
          () => run(id, 2, at).then((result) => {
            if (!result) secondScheduled.delete(id);
            return result;
          }),
          Math.max(0, at + AFTER_MS + PART_2_DELAY_MS - now()),
        );
      }
    }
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
    try {
      const data = JSON.parse(await readFile(path.join(dir, f), "utf8"));
      batches.push(...(Array.isArray(data) ? data : [data]));
    } catch {
      // A broken file is skipped; the report counts only well-formed batches anyway.
    }
  }
  return batches;
}

/** Cafe names by address from the server's registrations file (services/registry.mjs); empty when it is missing. */
export async function readNames(file) {
  try {
    const { customers = [] } = JSON.parse(await readFile(file, "utf8"));
    return Object.fromEntries(customers.filter((c) => c?.address && c?.name).map((c) => [c.address.toLowerCase(), c.name]));
  } catch {
    return {};
  }
}

// Command line, for rehearsals until the server schedules reports itself:
//   BOND_ENV=rehearsal RPC_URL=... node services/report.mjs --outage 1 --part 1 [--logs data/watcher-logs] [--names data/registrations.json]
// Publishing on chain needs PRIVATE_KEY (the ReportLog publisher) and REPORT_LOG in the environment;
// without them only a ".unpublished" file is written.
async function main() {
  const { parseArgs } = await import("node:util");
  const { createPublicClient, createWalletClient, http } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { monadTestnet } = await import("viem/chains");
  const { values } = parseArgs({
    options: {
      outage: { type: "string" },
      part: { type: "string" },
      "paid-at": { type: "string" },
      logs: { type: "string", default: "data/watcher-logs" },
      out: { type: "string", default: "data/reports" },
      names: { type: "string", default: process.env.DATA_FILE ?? "data/registrations.json" },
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

  const transport = http(process.env.RPC_URL);
  const publicClient = createPublicClient({ chain: monadTestnet, transport });
  const key = process.env.PRIVATE_KEY;
  const reportLog = process.env.REPORT_LOG || null;
  const walletClient = key && reportLog
    ? createWalletClient({ chain: monadTestnet, account: privateKeyToAccount(key), transport })
    : null;
  const publish = makeReportPublisher({
    env,
    deployment: d,
    publicClient,
    walletClient,
    reportLog,
    dir: path.join(values.out, env),
    getWatcherLogs: () => readWatcherLogs(values.logs),
    getNames: () => readNames(values.names),
  });
  const result = await publish({ outageId, part, payoutDoneAt });
  console.log(
    `report: ${result.file}\nsha256: ${result.hash}\n` +
      (result.alreadyPublished ? "already on chain: file and chain left as they were" : `tx: ${result.tx ?? "not published (no PRIVATE_KEY/REPORT_LOG)"}`),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Error: ${error.shortMessage ?? error.message}`);
    process.exitCode = 1;
  });
}
