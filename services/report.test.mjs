import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { encodeAbiParameters, getContractAddress, parseAbiParameters } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  AFTER_MS,
  LOG_CHUNK_BLOCKS,
  PART_2_DELAY_MS,
  buildReport,
  createReportScheduler,
  findGaps,
  hashReport,
  makeReportPublisher,
  payoutDoneAtFrom,
  publishReport,
  reportWindow,
  serializeReport,
  watcherLogMessage,
} from "./report.mjs";

const OPENED = 1_797_700_000_000;
const PAID = OPENED + 20_000;
const CUSTOMER = "0x00000000000000000000000000000000000a11ce";
const BOND = "0x0000000000000000000000000000000000000b0d";
const REPORT_LOG = "0x00000000000000000000000000000000000001a6";
const ZERO = `0x${"0".repeat(64)}`;

async function signedBatch(account, checks) {
  return { watcher: account.address, checks, signature: await account.signMessage({ message: watcherLogMessage(checks) }) };
}

/** One check a second from `from` to `to`, failing inside [downFrom, downTo). */
function checks(from, to, downFrom = Infinity, downTo = -Infinity) {
  const out = [];
  for (let at = from; at <= to; at += 1000) {
    const down = at >= downFrom && at < downTo;
    out.push({ orderId: `o-${at}`, at, ok: !down, reason: down ? "timeout" : null });
  }
  return out;
}

const chainEvents = [
  { type: "OutageOpened", tx: "0x01", block: 10, logIndex: 0, at: OPENED, args: { watcher: "0x1", customerCount: 1n } },
  { type: "Paid", tx: "0x02", block: 12, logIndex: 0, at: PAID, args: { customer: CUSTOMER, amount: 10_000_000_000_000_000n } },
  { type: "RecoveryConfirmed", tx: "0x03", block: 20, logIndex: 0, at: PAID + 60_000, args: {} },
];

async function sampleInput(extra = {}) {
  const w1 = privateKeyToAccount(generatePrivateKey());
  const from = OPENED - 5 * 60_000;
  return {
    w1,
    input: {
      env: "rehearsal",
      chainId: 10143,
      uptimeBond: BOND,
      outageId: 1,
      part: 1,
      openedAt: OPENED,
      payoutDoneAt: PAID,
      generatedAt: PAID + 1,
      watcherLogs: [await signedBatch(w1, checks(from, PAID, OPENED - 2000, PAID))],
      chainEvents,
      names: { "0x00000000000000000000000000000000000A11CE": "Mavi Fincan 12" },
      ...extra,
    },
  };
}

async function withDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "report-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------- pure

test("windows: part 1 from 5 minutes before opening to payout end, part 2 the next 5 minutes", () => {
  assert.deepEqual(reportWindow(1, { openedAt: OPENED, payoutDoneAt: PAID }), { from: OPENED - 300_000, to: PAID });
  assert.deepEqual(reportWindow(2, { openedAt: OPENED, payoutDoneAt: PAID }), { from: PAID, to: PAID + 300_000 });
  assert.throws(() => reportWindow(3, { openedAt: OPENED, payoutDoneAt: PAID }));
});

test("gaps: silences over 5 seconds, including the edges, are 'kayıt yok'", () => {
  const w = { from: 0, to: 30_000 };
  assert.deepEqual(findGaps([1000, 2000, 3000, 20_000, 21_000], w), [
    { from: 3000, to: 20_000 },
    { from: 21_000, to: 30_000 },
  ]);
  assert.deepEqual(findGaps([], w), [{ from: 0, to: 30_000 }]);
  assert.deepEqual(findGaps([8000], w).at(0), { from: 0, to: 8000 });
});

test("the report keeps signed watcher checks, counts failures and shows customers by cafe name", async () => {
  const { w1, input } = await sampleInput();
  const report = await buildReport({ ...input, watcherAddresses: [w1.address] });
  assert.equal(report.watchers.length, 1);
  const w = report.watchers[0];
  assert.equal(w.watcher, w1.address);
  assert.equal(w.checks, 321); // one a second over 5 min 20 s
  assert.equal(w.failed, 22);
  assert.deepEqual(w.gaps, []);
  assert.equal(report.rejectedBatches, 0);
  assert.deepEqual(report.chain.map((e) => e.type), ["OutageOpened", "Paid"]); // recovery falls after part 1
  assert.equal(report.chain[1].customer, "Mavi Fincan 12");
  assert.equal(report.company, null);
});

test("no IP, no device data and no customer address in the file", async () => {
  const { input } = await sampleInput();
  const text = serializeReport(await buildReport(input));
  assert.doesNotMatch(text, /a11ce/i);
  assert.doesNotMatch(text, /"ip"|user-?agent|device/i);
});

test("a forged or unsigned batch is left out and counted", async () => {
  const { w1, input } = await sampleInput();
  const other = privateKeyToAccount(generatePrivateKey());
  const forged = await signedBatch(other, checks(OPENED, OPENED + 3000, OPENED, OPENED + 3000));
  forged.watcher = w1.address; // claims to be w1
  const unsigned = { watcher: w1.address, checks: checks(OPENED, OPENED + 1000), signature: "0x" };
  const report = await buildReport({ ...input, watcherLogs: [...input.watcherLogs, forged, unsigned] });
  assert.equal(report.rejected.badSignature, 2);
  assert.equal(report.watchers[0].batches.length, 1);
});

test("review: a validly signed batch from a wallet that is not a contract watcher is refused", async () => {
  const { w1, input } = await sampleInput();
  const stranger = privateKeyToAccount(generatePrivateKey());
  const report = await buildReport({
    ...input,
    watcherLogs: [...input.watcherLogs, await signedBatch(stranger, checks(OPENED, OPENED + 3000))],
    watcherAddresses: [w1.address],
  });
  assert.deepEqual(report.watchers.map((w) => w.watcher), [w1.address]);
  assert.equal(report.rejected.notWatcher, 1);
});

test("review: a broken batch is counted and the report is still built", async () => {
  const { w1, input } = await sampleInput();
  const broken = [
    { checks: [null] },
    null,
    "text",
    { watcher: w1.address, signature: "0x", checks: [{ orderId: "x", at: "soon", ok: true }] },
    { watcher: "not-an-address", signature: "0x", checks: checks(OPENED, OPENED + 1000) },
  ];
  const report = await buildReport({ ...input, watcherLogs: [...broken, ...input.watcherLogs] });
  assert.equal(report.rejected.malformed, 5);
  assert.equal(report.watchers[0].checks, 321);
  const none = await buildReport({ ...input, watcherLogs: { not: "an array" } });
  assert.equal(none.missingWatchers, "kayıt yok");
});

test("review: a resent batch counts each order once", async () => {
  const { w1, input } = await sampleInput();
  const part = checks(OPENED, OPENED + 3000, OPENED, OPENED + 3000);
  const once = await signedBatch(w1, part);
  // The watcher resends the same checks, possibly inside a bigger batch with a new signature.
  const again = await signedBatch(w1, [...part, ...checks(OPENED + 4000, OPENED + 5000)]);
  const report = await buildReport({ ...input, watcherLogs: [...input.watcherLogs, once, once, again] });
  assert.equal(report.watchers[0].checks, 321); // every orderId was already in the first batch
  assert.equal(report.watchers[0].failed, 22);
  assert.equal(report.watchers[0].batches.length, 4); // all signed batches kept for re-checking
});

test("a watcher that went silent shows the gap", async () => {
  const w1 = privateKeyToAccount(generatePrivateKey());
  const from = OPENED - 300_000;
  const { input } = await sampleInput({
    watcherLogs: [await signedBatch(w1, [...checks(from, from + 10_000), ...checks(OPENED, PAID)])],
  });
  const report = await buildReport(input);
  assert.deepEqual(report.watchers[0].gaps, [{ from: from + 10_000, to: OPENED }]);
});

test("no watcher data says 'kayıt yok' instead of inventing numbers", async () => {
  const { input } = await sampleInput({ watcherLogs: [] });
  const report = await buildReport(input);
  assert.deepEqual(report.watchers, []);
  assert.equal(report.missingWatchers, "kayıt yok");
});

test("the company log is labelled 'firma beyanı'", async () => {
  const { input } = await sampleInput({ companyLog: [{ at: OPENED + 1000, text: "db restart" }, { at: 0, text: "old" }] });
  const report = await buildReport(input);
  assert.deepEqual(report.company, { label: "firma beyanı", log: [{ at: OPENED + 1000, text: "db restart" }] });
});

test("same input gives the same bytes; one changed character changes the fingerprint", async () => {
  const { input } = await sampleInput();
  const a = serializeReport(await buildReport(input));
  const b = serializeReport(await buildReport(input));
  assert.equal(a, b);
  const hash = hashReport(a);
  assert.match(hash, /^0x[0-9a-f]{64}$/);
  assert.notEqual(hashReport(a.replace("Mavi Fincan 12", "Mavi Fincan 13")), hash);
});

test("part 1 says not recovered yet; part 2 says whether the service came back", async () => {
  const { input } = await sampleInput();
  assert.equal((await buildReport(input)).recovered, false);
  assert.equal((await buildReport({ ...input, part: 2 })).recovered, true);
  const noRecovery = input.chainEvents.filter((e) => e.type !== "RecoveryConfirmed");
  assert.equal((await buildReport({ ...input, part: 2, chainEvents: noRecovery })).recovered, false);
});

test("payout end time comes from the chain: last payment, or the decision when nobody is paid", () => {
  const decided = (customerCount, amountEach) => ({ type: "OutageDecided", at: OPENED + 3000, args: { isDown: true, customerCount, amountEach } });
  const paid = (at) => ({ type: "Paid", at, args: {} });
  assert.equal(payoutDoneAtFrom([decided(2n, 1n), paid(OPENED + 5000), { type: "PaymentFailed", at: OPENED + 6000, args: {} }]), OPENED + 6000);
  assert.equal(payoutDoneAtFrom([decided(2n, 1n), paid(OPENED + 5000)]), null);
  assert.equal(payoutDoneAtFrom([decided(0n, 0n)]), OPENED + 3000);
  // review 3: amount 0 still emits one Paid per customer, so the payout is not over at the decision
  assert.equal(payoutDoneAtFrom([decided(2n, 0n)]), null);
  assert.equal(payoutDoneAtFrom([decided(2n, 0n), paid(OPENED + 5000), paid(OPENED + 7000)]), OPENED + 7000);
  assert.equal(payoutDoneAtFrom([{ type: "OutageDecided", at: 1, args: { isDown: false } }]), null);
});

// ------------------------------------------------------------------------------- chain and files

/**
 * A small fake chain. Block n has timestamp OPENED/1000 + (n - 1000) seconds. It records every getContractEvents
 * range, refuses ranges over LOG_CHUNK_BLOCKS like Monad's public RPC, and runs a fake ReportLog.
 */
const DEPLOYER = "0x00000000000000000000000000000000000dE910";
const DEPLOYED_BOND = getContractAddress({ from: DEPLOYER, nonce: 7n });
const SOME_SERVER = "0x0000000000000000000000000000000000005e57";
/** A deployment transaction like the real one: bytecode, then the encoded constructor arguments. */
function deploymentTx(watchers) {
  const args = encodeAbiParameters(parseAbiParameters("address, address[], uint256, uint256"), [SOME_SERVER, watchers, 5n, 10n]);
  return [
    { to: "0x0000000000000000000000000000000000000001", from: DEPLOYER, nonce: 6, input: "0x1234" },
    { to: null, from: DEPLOYER, nonce: 7, input: `0x6080604052${args.slice(2)}` },
  ];
}

function fakeChain({ events = [], watchers = [], latest = 1300n, deployBlock = 1n, failPublish = 0, contractWatchers = null } = {}) {
  const deployedWatchers = contractWatchers ?? [...watchers, ...["0x00000000000000000000000000000000000000f1", "0x00000000000000000000000000000000000000f2", "0x00000000000000000000000000000000000000f3"]].slice(0, 3);
  const ts = (n) => BigInt(OPENED / 1000) + n - 1000n;
  const hashes = new Map();
  const chain = {
    ranges: [],
    published: [],
    async getBlockNumber() {
      return latest;
    },
    async getBlock({ blockNumber, includeTransactions }) {
      if (includeTransactions) return { timestamp: ts(blockNumber), transactions: blockNumber === deployBlock ? deploymentTx(deployedWatchers) : [] };
      return { timestamp: ts(blockNumber) };
    },
    async getContractEvents({ args, fromBlock, toBlock }) {
      if (toBlock - fromBlock + 1n > BigInt(LOG_CHUNK_BLOCKS)) throw new Error("block range too large");
      chain.ranges.push([fromBlock, toBlock]);
      return events
        .filter((e) => e.args.outageId === args.outageId && e.blockNumber >= fromBlock && e.blockNumber <= toBlock)
        .map((e, i) => ({ ...e, logIndex: i, transactionHash: `0x${e.blockNumber.toString(16)}` }));
    },
    async readContract({ functionName, args }) {
      if (functionName === "getOutage") {
        const open = events.find((e) => e.eventName === "OutageOpened" && e.args.outageId === args[0]);
        return open ? { status: 1, openedAt: ts(open.blockNumber) } : { status: 0, openedAt: 0n };
      }
      if (functionName === "isWatcher") return watchers.map((w) => w.toLowerCase()).includes(args[0].toLowerCase());
      if (functionName === "reportHash") return hashes.get(args.join(":")) ?? ZERO;
      throw new Error(`unexpected read ${functionName}`);
    },
    async waitForTransactionReceipt() {
      return { status: "success" };
    },
    deployBlock,
  };
  chain.wallet = {
    async writeContract({ args }) {
      if (failPublish > 0) {
        failPublish -= 1;
        throw new Error("429 Too Many Requests");
      }
      const [bond, id, part, hash] = args;
      const key = [bond, id, part].join(":");
      if (hashes.has(key)) throw new Error('The contract function "publish" reverted. Error: AlreadyPublished()');
      hashes.set(key, hash);
      chain.published.push(key);
      return `0xtx${chain.published.length}`;
    },
  };
  chain.setHash = (bond, id, part, hash) => hashes.set([bond, BigInt(id), part].join(":"), hash);
  return chain;
}

function outageEvents(w) {
  return [
    { eventName: "OutageOpened", blockNumber: 1000n, args: { outageId: 1n, watcher: w, customerCount: 1n } },
    { eventName: "OutageDecided", blockNumber: 1003n, args: { outageId: 1n, isDown: true, customerCount: 1n, amountEach: 5n } },
    { eventName: "Paid", blockNumber: 1020n, args: { outageId: 1n, customer: CUSTOMER, amount: 5n } },
  ];
}

const deployment = (chain) => ({ chainId: 10143, uptimeBond: DEPLOYED_BOND, block: Number(chain.deployBlock) });

test("review: events are read in pieces the RPC accepts, starting near the opening, not at deployment", async () => {
  const w1 = privateKeyToAccount(generatePrivateKey());
  const chain = fakeChain({ events: outageEvents(w1.address), watchers: [w1.address] });
  await withDir(async (dir) => {
    const publish = makeReportPublisher({ env: "stage", deployment: deployment(chain), publicClient: chain, dir, pauseMs: 0 });
    const result = await publish({ outageId: 1, part: 1 });
    assert.equal(result.payoutDoneAt, OPENED + 20_000); // block 1020 is 20 s after block 1000
    assert.ok(chain.ranges.every(([a, b]) => b - a + 1n <= BigInt(LOG_CHUNK_BLOCKS)));
    assert.ok(chain.ranges[0][0] >= 980n && chain.ranges[0][0] <= 1000n, `started at ${chain.ranges[0][0]}`);
    assert.ok(chain.ranges.at(-1)[1] >= 1020n); // read past the last payment
  });
});

test("reading stops at the end of the part's window instead of the latest block", async () => {
  const w1 = privateKeyToAccount(generatePrivateKey());
  const chain = fakeChain({ events: outageEvents(w1.address), latest: 5000n }); // paid at block 1020
  await withDir(async (dir) => {
    const publish = makeReportPublisher({ env: "stage", deployment: deployment(chain), publicClient: chain, dir, pauseMs: 0 });
    await publish({ outageId: 1, part: 1 });
    assert.ok(chain.ranges.at(-1)[1] < 1200n, `part 1 read up to ${chain.ranges.at(-1)[1]}`);
    chain.ranges.length = 0;
    await publish({ outageId: 1, part: 2 });
    const end = chain.ranges.at(-1)[1]; // five minutes after block 1020 is block 1320
    assert.ok(end >= 1320n && end < 1500n, `part 2 read up to ${end}`);
  });
});

test("review: the publisher keeps only batches from the contract's watchers, read from its deployment", async () => {
  const w1 = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  const chain = fakeChain({ events: outageEvents(w1.address), watchers: [w1.address] });
  await withDir(async (dir) => {
    const publish = makeReportPublisher({
      env: "stage",
      deployment: deployment(chain),
      publicClient: chain,
      dir,
      pauseMs: 0,
      getWatcherLogs: async () => [
        await signedBatch(w1, checks(OPENED, OPENED + 2000)),
        await signedBatch(stranger, checks(OPENED, OPENED + 2000)),
      ],
      getNames: async () => ({ [CUSTOMER]: "Mavi Fincan 12" }),
    });
    const result = await publish({ outageId: 1, part: 1 });
    const report = JSON.parse(await readFile(result.file, "utf8"));
    // All three watchers from the constructor, the stranger left out.
    assert.equal(report.watchers.length, 3);
    assert.ok(!report.watchers.some((w) => w.watcher === stranger.address));
    assert.equal(report.watchers.find((w) => w.watcher === w1.address).checks, 3);
    assert.equal(report.rejected.notWatcher, 1);
    assert.equal(report.chain.find((e) => e.type === "Paid").customer, "Mavi Fincan 12");
  });
});

test("publisher refuses an outage that never opened or whose payout is not finished", async () => {
  const w = "0x0000000000000000000000000000000000000001";
  const chain = fakeChain({
    events: [
      { eventName: "OutageOpened", blockNumber: 1000n, args: { outageId: 2n, watcher: w, customerCount: 1n } },
      { eventName: "OutageDecided", blockNumber: 1001n, args: { outageId: 2n, isDown: true, customerCount: 1n, amountEach: 5n } },
    ],
  });
  await withDir(async (dir) => {
    const publish = makeReportPublisher({ env: "stage", deployment: deployment(chain), publicClient: chain, dir, pauseMs: 0 });
    await assert.rejects(publish({ outageId: 3, part: 1 }), /not opened on chain/);
    await assert.rejects(publish({ outageId: 2, part: 1 }), /no finished payout/);
  });
});

test("review: publishing moves the file into place only after the chain took its hash", async () => {
  const w1 = privateKeyToAccount(generatePrivateKey());
  const chain = fakeChain({ events: outageEvents(w1.address), watchers: [w1.address] });
  await withDir(async (dir) => {
    const publish = makeReportPublisher({
      env: "stage",
      deployment: deployment(chain),
      publicClient: chain,
      walletClient: chain.wallet,
      reportLog: REPORT_LOG,
      dir,
      pauseMs: 0,
    });
    const first = await publish({ outageId: 1, part: 1 });
    assert.equal(first.alreadyPublished, false);
    const bytes = await readFile(first.file);
    assert.equal(hashReport(bytes), first.hash);
    assert.deepEqual(await readdir(dir), ["outage-1-part-1.json"]); // no temporary file left

    // A rerun (server restart) leaves both the file and the chain as they are.
    const second = await publish({ outageId: 1, part: 1 });
    assert.equal(second.alreadyPublished, true);
    assert.equal(second.hash, first.hash);
    assert.deepEqual(await readFile(first.file), bytes);
    assert.equal(chain.published.length, 1);
  });
});

test("review: losing the race to an earlier run keeps that run's file", async () => {
  const { input } = await sampleInput();
  const report = await buildReport({ ...input, env: "stage" });
  const chain = fakeChain();
  await withDir(async (dir) => {
    const file = path.join(dir, "outage-1-part-1.json");
    await writeFile(file, "earlier run\n");
    // The slot fills between our read and our write.
    const read = chain.readContract;
    let reads = 0;
    chain.readContract = async (q) => {
      if (q.functionName === "reportHash" && reads++ === 0) return ZERO;
      return read(q);
    };
    chain.setHash(BOND, 1, 1, hashReport("earlier run\n"));
    const result = await publishReport({ report, dir, walletClient: chain.wallet, publicClient: chain, reportLog: REPORT_LOG });
    assert.equal(result.alreadyPublished, true);
    assert.equal(await readFile(file, "utf8"), "earlier run\n");
    assert.deepEqual(await readdir(dir), ["outage-1-part-1.json"]);
  });
});

test("without a wallet only an '.unpublished' file is written, never the published name", async () => {
  const { input } = await sampleInput();
  const report = await buildReport(input);
  await withDir(async (dir) => {
    const result = await publishReport({ report, dir });
    assert.equal(result.tx, null);
    assert.equal(path.basename(result.file), "outage-1-part-1.unpublished.json");
    assert.equal(hashReport(await readFile(result.file)), result.hash);
  });
});

// ---------------------------------------------------------------------------------------- scheduler

test("scheduler: part 1 at once, part 2 five minutes after the payout, each once", async () => {
  const calls = [];
  const timers = [];
  const scheduler = createReportScheduler({
    publish: async (job) => {
      calls.push(job);
      return { hash: "0xabc", tx: null, payoutDoneAt: PAID };
    },
    log: () => {},
    now: () => PAID + 10_000,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
  });
  await scheduler.onPayoutDone(1n);
  await scheduler.onPayoutDone(1n); // seen again on the next poll
  assert.deepEqual(calls, [{ outageId: 1, part: 1, payoutDoneAt: undefined }]);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, AFTER_MS + PART_2_DELAY_MS - 10_000);
  await timers[0].fn();
  assert.deepEqual(calls.at(-1), { outageId: 1, part: 2, payoutDoneAt: PAID });
});

test("review: a failed part is retried, and tried again later if every retry failed", async () => {
  let failures = 2;
  const lines = [];
  const waits = [];
  const scheduler = createReportScheduler({
    publish: async () => {
      if (failures-- > 0) throw new Error("429 Too Many Requests");
      return { hash: "0x1", tx: "0xt", payoutDoneAt: PAID };
    },
    log: (l) => lines.push(l),
    setTimer: () => {},
    wait: async (ms) => waits.push(ms),
  });
  const result = await scheduler.onPayoutDone(5);
  assert.equal(result.hash, "0x1");
  assert.deepEqual(waits, [10_000, 10_000]);
  assert.match(lines[0], /report 5:1 not published \(try 1\/3\): 429/);

  failures = 99;
  const down = createReportScheduler({
    publish: async () => {
      if (failures-- > 96) throw new Error("rpc down");
      return { hash: "0x2", tx: null, payoutDoneAt: PAID };
    },
    log: () => {},
    setTimer: () => {},
    wait: async () => {},
  });
  assert.equal(await down.onPayoutDone(6), null); // three tries, all failed: logged, not thrown
  assert.equal((await down.onPayoutDone(6)).hash, "0x2"); // the next call from the server tries again
});

test("scheduler: an already published part is not sent again", async () => {
  const lines = [];
  const scheduler = createReportScheduler({
    publish: async () => ({ hash: "0x9", tx: null, alreadyPublished: true, payoutDoneAt: PAID }),
    log: (l) => lines.push(l),
    setTimer: () => {},
  });
  await scheduler.onPayoutDone(7);
  assert.match(lines[0], /already on chain/);
});

// ------------------------------------------------------------------------------- second review

test("review 2: a watcher that sent nothing has a row whose whole window is a gap", async () => {
  const w1 = privateKeyToAccount(generatePrivateKey());
  const silent = "0x00000000000000000000000000000000000000f2";
  const { input } = await sampleInput();
  const report = await buildReport({
    ...input,
    watcherLogs: [await signedBatch(w1, checks(OPENED - 300_000, PAID))],
    watcherAddresses: [w1.address, silent],
  });
  const row = report.watchers.find((w) => w.watcher.toLowerCase() === silent);
  assert.equal(row.checks, 0);
  assert.deepEqual(row.gaps, [report.window]);
  assert.equal(report.missingWatchers, null);
  const none = await buildReport({ ...input, watcherLogs: [], watcherAddresses: [w1.address, silent] });
  assert.equal(none.watchers.length, 2);
  assert.equal(none.missingWatchers, "kayıt yok");
});

test("review 2: the hash reached the chain but the answer was lost: the next run moves the file into place", async () => {
  const w1 = privateKeyToAccount(generatePrivateKey());
  const chain = fakeChain({ events: outageEvents(w1.address) });
  let lose = true;
  const write = async (call) => {
    const tx = await chain.wallet.writeContract(call);
    if (lose) {
      lose = false;
      throw new Error("429 Too Many Requests"); // mined, but the receipt never came back
    }
    return tx;
  };
  await withDir(async (dir) => {
    const publish = makeReportPublisher({ env: "stage", deployment: deployment(chain), publicClient: chain, write, reportLog: REPORT_LOG, dir, pauseMs: 0 });
    await assert.rejects(publish({ outageId: 1, part: 1 }), /429/);
    const left = await readdir(dir);
    assert.equal(left.length, 1);
    assert.match(left[0], /^outage-1-part-1\.json\.[0-9a-f]{16}\.pending$/);

    const again = await publish({ outageId: 1, part: 1 });
    assert.equal(again.alreadyPublished, true);
    assert.equal(again.fileMissing, false);
    assert.deepEqual(await readdir(dir), ["outage-1-part-1.json"]);
    assert.equal(hashReport(await readFile(again.file)), again.hash);
    assert.equal(chain.published.length, 1);
  });
});

test("review 2: with a write function the publisher sends through it, not through its own wallet", async () => {
  const w1 = privateKeyToAccount(generatePrivateKey());
  const chain = fakeChain({ events: outageEvents(w1.address) });
  const calls = [];
  const write = async (call) => {
    calls.push(call);
    return { hash: await chain.wallet.writeContract(call), block: 1n }; // chain.mjs answers with an object
  };
  await withDir(async (dir) => {
    const publish = makeReportPublisher({ env: "stage", deployment: deployment(chain), publicClient: chain, write, reportLog: REPORT_LOG, dir, pauseMs: 0 });
    const result = await publish({ outageId: 1, part: 1 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].functionName, "publish");
    assert.equal(calls[0].address, REPORT_LOG);
    assert.equal(calls[0].args[0], DEPLOYED_BOND);
    assert.equal(result.tx, "0xtx1");
  });
});

test("review 2: part 2 is refused while the chain has not reached its window end", async () => {
  const w1 = privateKeyToAccount(generatePrivateKey());
  // Paid at block 1020; part 2 ends five minutes later at block 1320, but the node only knows 1200.
  const chain = fakeChain({ events: outageEvents(w1.address), latest: 1200n });
  await withDir(async (dir) => {
    const publish = makeReportPublisher({ env: "stage", deployment: deployment(chain), publicClient: chain, dir, pauseMs: 0 });
    await assert.rejects(publish({ outageId: 1, part: 2 }), /not reached the end of part 2/);
    await publish({ outageId: 1, part: 1 }); // part 1 ends at the payout, which the node has
  });
});

// -------------------------------------------------------------------------------- third review

test("review 3: after a restart, a part 1 already on chain still gives the payout time for part 2", async () => {
  const w1 = privateKeyToAccount(generatePrivateKey());
  const chain = fakeChain({ events: outageEvents(w1.address) });
  await withDir(async (dir) => {
    const options = { env: "stage", deployment: deployment(chain), publicClient: chain, walletClient: chain.wallet, reportLog: REPORT_LOG, dir, pauseMs: 0 };
    await makeReportPublisher(options)({ outageId: 1, part: 1 });
    // A new server process: a new publisher and scheduler, nothing kept in memory.
    const timers = [];
    const scheduler = createReportScheduler({
      publish: makeReportPublisher(options),
      log: () => {},
      now: () => OPENED + 20_000,
      setTimer: (fn, ms) => timers.push({ fn, ms }),
    });
    const first = await scheduler.onPayoutDone(1);
    assert.equal(first.alreadyPublished, true);
    assert.equal(first.payoutDoneAt, OPENED + 20_000);
    assert.equal(timers.length, 1);
  });
});

test("review 3: a part 2 whose tries all failed is scheduled again by a later onPayoutDone", async () => {
  let part2Fails = 3;
  const timers = [];
  const scheduler = createReportScheduler({
    publish: async ({ part }) => {
      if (part === 2 && part2Fails-- > 0) throw new Error("rpc down");
      return { hash: `0x${part}`, tx: null, payoutDoneAt: PAID };
    },
    log: () => {},
    now: () => PAID + 10_000,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    wait: async () => {},
  });
  await scheduler.onPayoutDone(8);
  assert.equal(await timers[0].fn(), null); // three tries, all failed
  await scheduler.onPayoutDone(8);
  assert.equal(timers.length, 2);
  assert.equal((await timers[1].fn()).hash, "0x2");
  await scheduler.onPayoutDone(8);
  assert.equal(timers.length, 2); // published: not scheduled again
});

test("review 3: the command line names cafes from the registrations file", async () => {
  const { readNames } = await import("./report.mjs");
  await withDir(async (dir) => {
    const file = path.join(dir, "registrations.json");
    await writeFile(file, JSON.stringify({ contract: "0x1", customers: [{ address: CUSTOMER, name: "Mavi Fincan 12", onchain: true }] }));
    assert.deepEqual(await readNames(file), { [CUSTOMER]: "Mavi Fincan 12" });
    assert.deepEqual(await readNames(path.join(dir, "missing.json")), {});
  });
});
