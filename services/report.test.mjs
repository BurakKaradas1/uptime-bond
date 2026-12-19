import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  AFTER_MS,
  buildReport,
  createReportScheduler,
  makeReportPublisher,
  payoutDoneAtFrom,
  findGaps,
  hashReport,
  publishReport,
  reportWindow,
  serializeReport,
  watcherLogMessage,
} from "./report.mjs";

const OPENED = 1_797_700_000_000;
const PAID = OPENED + 20_000;
const CUSTOMER = "0x00000000000000000000000000000000000a11ce";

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
      uptimeBond: "0x0000000000000000000000000000000000000b0d",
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
  const report = await buildReport(input);
  assert.equal(report.watchers.length, 1);
  const w = report.watchers[0];
  assert.equal(w.watcher, w1.address);
  assert.equal(w.checks, 321); // one a second over 5 min 20 s
  assert.equal(w.failed, 22);
  assert.deepEqual(w.gaps, []);
  assert.equal(report.rejectedBatches, 0);
  // Only part-1 events; RecoveryConfirmed falls after the window.
  assert.deepEqual(report.chain.map((e) => e.type), ["OutageOpened", "Paid"]);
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
  assert.equal(report.rejectedBatches, 2);
  assert.equal(report.watchers[0].batches.length, 1);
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
  const tampered = a.replace("Mavi Fincan 12", "Mavi Fincan 13");
  assert.notEqual(hashReport(tampered), hash);
});

test("publishReport writes the file whose hash it returns (no chain without a wallet)", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "report-"));
  try {
    const { input } = await sampleInput();
    const report = await buildReport(input);
    const result = await publishReport({ report, dir });
    assert.equal(result.tx, null);
    assert.equal(hashReport(await readFile(result.file)), result.hash);
    assert.match(path.basename(result.file), /^outage-1-part-1\.json$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("part 1 says not recovered yet; part 2 says whether the service came back", async () => {
  const { input } = await sampleInput();
  assert.equal((await buildReport(input)).recovered, false);
  assert.equal((await buildReport({ ...input, part: 2 })).recovered, true);
  const noRecovery = input.chainEvents.filter((e) => e.type !== "RecoveryConfirmed");
  assert.equal((await buildReport({ ...input, part: 2, chainEvents: noRecovery })).recovered, false);
});

test("scheduler: part 1 at once, part 2 five minutes after the payout, each once", async () => {
  const calls = [];
  const timers = [];
  const scheduler = createReportScheduler({
    publish: async (job) => {
      calls.push(job);
      return { hash: "0xabc", tx: null };
    },
    log: () => {},
    now: () => PAID + 10_000,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
  });
  await scheduler.onPayoutDone(1n, PAID);
  await scheduler.onPayoutDone(1n, PAID); // seen again on the next poll
  assert.deepEqual(calls, [{ outageId: 1, part: 1, payoutDoneAt: PAID }]);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, AFTER_MS - 10_000);
  await timers[0].fn();
  assert.deepEqual(calls.at(-1), { outageId: 1, part: 2, payoutDoneAt: PAID });
});

test("scheduler: a failing publish is logged, never thrown", async () => {
  const lines = [];
  const scheduler = createReportScheduler({
    publish: async () => {
      throw new Error("rpc down");
    },
    log: (l) => lines.push(l),
    setTimer: () => {},
  });
  assert.equal(await scheduler.onPayoutDone(2, PAID), null);
  assert.match(lines[0], /report 2:1 not published: rpc down/);
});

function fakeChain(events) {
  return {
    async getContractEvents({ args }) {
      return events
        .filter((e) => e.args.outageId === args.outageId)
        .map((e, i) => ({ ...e, logIndex: i, transactionHash: `0x0${i}` }));
    },
    async getBlock({ blockNumber }) {
      return { timestamp: BigInt(OPENED / 1000) + blockNumber - 10n };
    },
  };
}

test("publisher: reads the chain and the server's stores when the part is due", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "report-"));
  try {
    const w1 = privateKeyToAccount(generatePrivateKey());
    const publicClient = fakeChain([
      { eventName: "OutageOpened", blockNumber: 10n, args: { outageId: 1n, watcher: w1.address, customerCount: 1n } },
      { eventName: "Paid", blockNumber: 12n, args: { outageId: 1n, customer: CUSTOMER, amount: 1n } },
      { eventName: "OutageOpened", blockNumber: 30n, args: { outageId: 2n, watcher: w1.address, customerCount: 0n } },
    ]);
    const publish = makeReportPublisher({
      env: "rehearsal",
      deployment: { chainId: 10143, uptimeBond: "0x0000000000000000000000000000000000000b0d", block: 1 },
      publicClient,
      dir,
      getWatcherLogs: async () => [await signedBatch(w1, checks(OPENED - 1000, OPENED + 2000))],
      getNames: async () => ({ [CUSTOMER]: "Mavi Fincan 12" }),
      now: () => PAID + 1,
    });
    const result = await publish({ outageId: 1, part: 1, payoutDoneAt: PAID });
    const report = JSON.parse(await readFile(result.file, "utf8"));
    assert.equal(report.outageId, 1);
    assert.equal(report.window.from, OPENED - 300_000);
    assert.deepEqual(report.chain.map((e) => [e.type, e.customer]), [["OutageOpened", undefined], ["Paid", "Mavi Fincan 12"]]);
    assert.equal(report.watchers[0].checks, 4);
    await assert.rejects(publish({ outageId: 3, part: 1, payoutDoneAt: PAID }), /not opened on chain/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("payout end time comes from the chain: last payment, or the decision when nobody is paid", () => {
  const decided = (customerCount, amountEach) => ({ type: "OutageDecided", at: OPENED + 3000, args: { isDown: true, customerCount, amountEach } });
  const paid = (at) => ({ type: "Paid", at, args: {} });
  assert.equal(payoutDoneAtFrom([decided(2n, 1n), paid(OPENED + 5000), { type: "PaymentFailed", at: OPENED + 6000, args: {} }]), OPENED + 6000);
  assert.equal(payoutDoneAtFrom([decided(2n, 1n), paid(OPENED + 5000)]), null); // one still due
  assert.equal(payoutDoneAtFrom([decided(0n, 0n)]), OPENED + 3000); // nobody registered
  assert.equal(payoutDoneAtFrom([decided(5n, 0n)]), OPENED + 3000); // no money
  assert.equal(payoutDoneAtFrom([{ type: "OutageDecided", at: 1, args: { isDown: false } }]), null);
});

test("scheduler: given only the outage, part 2 follows the payout time the publisher read", async () => {
  const timers = [];
  const scheduler = createReportScheduler({
    publish: async () => ({ hash: "0x1", tx: null, payoutDoneAt: PAID }),
    log: () => {},
    now: () => PAID + 60_000,
    setTimer: (fn, ms) => timers.push(ms),
  });
  await scheduler.onPayoutDone(4n);
  assert.deepEqual(timers, [AFTER_MS - 60_000]);
});

test("publisher: works out the payout time itself and refuses an unfinished payout", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "report-"));
  try {
    const w = "0x0000000000000000000000000000000000000001";
    const events = [
      { eventName: "OutageOpened", blockNumber: 10n, args: { outageId: 1n, watcher: w, customerCount: 1n } },
      { eventName: "OutageDecided", blockNumber: 11n, args: { outageId: 1n, isDown: true, customerCount: 1n, amountEach: 5n } },
      { eventName: "Paid", blockNumber: 14n, args: { outageId: 1n, customer: CUSTOMER, amount: 5n } },
      { eventName: "OutageOpened", blockNumber: 30n, args: { outageId: 2n, watcher: w, customerCount: 1n } },
      { eventName: "OutageDecided", blockNumber: 31n, args: { outageId: 2n, isDown: true, customerCount: 1n, amountEach: 5n } },
    ];
    const publish = makeReportPublisher({
      env: "stage",
      deployment: { chainId: 10143, uptimeBond: "0x0000000000000000000000000000000000000b0d", block: 1 },
      publicClient: fakeChain(events),
      dir,
    });
    const result = await publish({ outageId: 1, part: 1 });
    assert.equal(result.payoutDoneAt, OPENED + 4000); // block 14 is 4 s after block 10
    const report = JSON.parse(await readFile(result.file, "utf8"));
    assert.equal(report.window.to, OPENED + 4000);
    await assert.rejects(publish({ outageId: 2, part: 1 }), /no finished payout/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
