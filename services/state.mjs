// Live information for the stage and the phones: GET /state, the payment in GET /me, POST /watcher-log.
// Everything comes from the chain, the order system or the control's event file. Unknown values stay null.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createPublicClient, formatEther, getAddress, http, keccak256, pad, parseAbi, toHex, verifyMessage } from "viem";
import { monadTestnet } from "viem/chains";
import { reasonOf, Status } from "./chain.mjs";
import { cafeName } from "./registry.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}
function writeJsonFile(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(data));
  renameSync(`${file}.tmp`, file);
}

// ------------------------------------------------------------------ Feed

/** The last 50 events on the stage. Numbers start again after a restart; the stage handles that. */
export function createFeed(size = 50) {
  const items = [];
  let seq = 0;
  return {
    items,
    push(event) {
      items.push({ seq: ++seq, amount: null, tx: null, ...event });
      if (items.length > size) items.shift();
    },
  };
}

// ---------------------------------------------------------------- Orders

const CHECK_MS = 3000; // a watcher waits this long for an answer before it writes the check down
const FULL_BATCH = 200; // a batch this big may have more records waiting behind it
const QUIET_MS = 60_000; // a watcher silent for this long is treated as switched off
const KEEP_MS = 90_000; // an order that could not be cleared by then is never shown

/**
 * Keeps the watchers' test orders off the stage. An order waits until every running watcher has sent the
 * records that would contain it. A watcher sends one batch at a time, so a batch that arrives after another
 * one was also started after it: it contains every check finished before that moment.
 */
export function createOrderFilter({ show, now = Date.now, startedAt = now() }) {
  const tests = new Set();
  const watchers = new Map(); // address -> { lastAt, receivedAt, clearUntil }
  let waiting = [];
  let seen = null; // ids in the last answer of the order system

  function release() {
    const t = now();
    waiting = waiting.filter((o) => !tests.has(o.orderId) && t - o.seenAt < KEEP_MS);
    // After a restart give every running watcher time to report before trusting the list of them.
    if (t - startedAt < 15_000) return;
    const running = [...watchers.values()].filter((w) => t - w.receivedAt < QUIET_MS);
    if (running.length === 0) return;
    const clearUntil = Math.min(...running.map((w) => w.clearUntil));
    waiting.filter((o) => o.seenAt <= clearUntil).forEach(show);
    waiting = waiting.filter((o) => o.seenAt > clearUntil);
  }

  return {
    release,
    addOrders(recent) {
      // Orders from before our start cannot be checked any more.
      const fresh = seen ? recent.filter((o) => !seen.has(o.orderId)) : [];
      seen = new Set(recent.map((o) => o.orderId));
      waiting.push(...fresh.map((o) => ({ ...o, seenAt: now() })));
      release();
    },
    addChecks(address, checks) {
      const t = now();
      for (const c of checks) tests.add(c.orderId);
      for (const id of tests) { if (tests.size <= 5000) break; tests.delete(id); }
      const newest = Math.max(...checks.map((c) => c.at));
      const w = watchers.get(address);
      // The same records again (a retry, or someone replaying an old batch) prove nothing new.
      if (w && newest <= w.lastAt) return release();
      // After a long gap the watcher may have restarted and forgotten some checks: drop what we cannot judge.
      if (!w || t - w.receivedAt > 10_000) waiting = waiting.filter((o) => w && o.seenAt < w.clearUntil);
      const clearUntil = w && checks.length < FULL_BATCH ? w.receivedAt - CHECK_MS : w?.clearUntil ?? -Infinity;
      watchers.set(address, { lastAt: newest, receivedAt: t, clearUntil });
      release();
    },
  };
}

/** Reads the order system every second. It also tells whether the service is up. */
export function createOrdersReader({ url, filter, controlEvents, timeoutMs = 2000 }) {
  let service = "unknown";
  let fails = 0;
  return {
    service: () => service,
    async tick() {
      try {
        const res = await fetch(`${url}/orders/recent`, { signal: AbortSignal.timeout(timeoutMs) });
        const recent = res.ok ? await res.json() : null;
        if (!Array.isArray(recent)) throw new Error(`status ${res.status}`);
        fails = 0;
        service = "up";
        filter.addOrders(recent);
      } catch {
        fails += 1;
        // Never seen running: "down" only if the control says it was stopped, otherwise we do not know.
        const last = controlEvents().at(-1)?.type;
        if (fails >= 2 && (service !== "unknown" || last === "down" || last === "crashed")) service = "down";
        filter.release();
      }
    },
  };
}

/** Events written by control.mjs: [{ type: "up" | "down" | "crashed", at }]. */
export function readControlEvents(file) {
  let text;
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  return text.split("\n").flatMap((line) => {
    try { return line ? [JSON.parse(line)] : []; } catch { return []; } // a half-written last line
  });
}

// ----------------------------------------------------------- Watcher logs

const validCheck = (c) => c !== null && typeof c === "object" && typeof c.orderId === "string" && UUID.test(c.orderId)
  && Number.isSafeInteger(c.at) && c.at > 0 && typeof c.ok === "boolean"
  && (c.reason === null || (typeof c.reason === "string" && c.reason.length <= 100));

/** Checks and stores POST /watcher-log bodies. Returns an HTTP status. One file per watcher and minute. */
export function createWatcherLog({ dir, getWatchers, onChecks, now = Date.now }) {
  return async function accept(body) {
    const { watcher, checks, signature } = body ?? {};
    if (typeof watcher !== "string" || !Array.isArray(checks) || checks.length === 0 || checks.length > FULL_BATCH || !checks.every(validCheck)) return 400;
    const watchers = getWatchers();
    if (!watchers) return 503; // not read from the contract yet; the watcher tries again
    const address = watcher.toLowerCase();
    if (!watchers.includes(address)) return 403;
    const valid = await verifyMessage({ address: watcher, message: JSON.stringify(checks), signature }).catch(() => false);
    if (!valid) return 401;

    const file = join(dir, `${new Date(now()).toISOString().slice(0, 16).replaceAll(":", "-")}-${address.slice(2, 10)}.json`);
    const saved = readJsonFile(file, []);
    if (!saved.some((b) => b.signature === signature)) writeJsonFile(file, [...saved, { watcher, checks, signature }]);
    onChecks(address, checks);
    return 200;
  };
}

// ----------------------------------------------------------------- Chain

const LOG_RANGE = 100n; // the public RPC refuses more blocks in one call
const CHUNKS_PER_TICK = 10;
const OLD_MS = 10 * 60_000;
const STATUS_NAMES = { [Status.Open]: "open", [Status.Down]: "down", [Status.Rejected]: "rejected", [Status.Expired]: "expired" };

/**
 * Follows the contract. Found events are saved, so a restart does not read the whole chain again.
 * source: { head(), block(n), read(n), events(from, to), watchers() }, see connectSource.
 */
export function createChainReader({ source, file, firstBlock, nameOf, feed, controlEvents, now = Date.now }) {
  const start = BigInt(firstBlock);
  let { next, events } = readJsonFile(file, { next: start, events: [] });
  next = BigInt(next);
  let savedNext = next;
  let watchers = null;
  let view = null;
  let current = null; // { id, openedAt } of the last outage, whatever its status, for the hall witness
  const times = new Map();

  const save = (nextBlock, all) => {
    writeJsonFile(file, { next: String(nextBlock), events: all });
    savedNext = nextBlock;
  };

  async function scan(head) {
    if (head + 1000n < next) { // another chain at the same address, or a local one that started again
      next = start;
      events = [];
    }
    for (let i = 0; i < CHUNKS_PER_TICK && next <= head; i++) {
      const to = next + LOG_RANGE - 1n < head ? next + LOG_RANGE - 1n : head;
      const found = await source.events(next, to);
      const seconds = new Map();
      for (const e of found) {
        if (!seconds.has(e.block)) seconds.set(e.block, (await source.block(BigInt(e.block))).timestamp);
        e.at = seconds.get(e.block) * 1000;
      }
      const all = [...events, ...found];
      if (found.length || to + 1n - savedNext >= 1000n) save(to + 1n, all);
      events = all;
      next = to + 1n;
      for (const e of found) {
        if ((e.type !== "Paid" && e.type !== "PaymentFailed") || now() - e.at > OLD_MS) continue;
        feed.push({ type: e.type === "Paid" ? "paid" : "failed", name: nameOf(e.who), amount: e.amount, tx: e.tx, at: e.at });
      }
    }
  }

  // Block times are whole seconds. The place of a block among those of the same second gives the rest,
  // correct to about one block.
  async function timeOf(number) {
    if (times.has(number)) return times.get(number);
    const n = BigInt(number);
    const { timestamp } = await source.block(n);
    const far = n > 100n ? 100n : n;
    const blockMs = far > 0n ? ((timestamp - (await source.block(n - far)).timestamp) * 1000) / Number(far) : 0;
    let before = 0;
    while (before < 10 && BigInt(before) < n && (await source.block(n - BigInt(before) - 1n)).timestamp === timestamp) before += 1;
    const ms = timestamp * 1000 + Math.min(999, Math.round((before + 0.5) * blockMs));
    times.set(number, ms);
    return ms;
  }

  // From the stop button to the decision. Only when the last thing before the first vote was the button.
  async function detectMs(decided, opened) {
    const openedAt = await timeOf(opened.block);
    const last = controlEvents().filter((e) => e.at <= openedAt + 1000).at(-1);
    if (last?.type !== "down") return null;
    const ms = (await timeOf(decided.block)) - last.at;
    return ms >= 0 ? ms : null; // negative: this computer's clock is wrong
  }

  async function outageView(id, o, complete) {
    const status = Number(o.status);
    const down = status === Status.Down;
    const mine = events.filter((e) => e.id === id);
    const of = (type) => mine.filter((e) => e.type === type);
    const [decided] = of("OutageDecided");
    const [opened] = of("OutageOpened");
    const paid = of("Paid");
    const finished = o.nextIndex >= o.customerCount;
    return {
      id,
      status: down && o.recovered ? "recovered" : STATUS_NAMES[status] ?? null,
      // Until the whole chain is read, a partial count would be a wrong number.
      votes: complete ? of("VoteCast").map((e) => {
        const place = watchers.indexOf(e.who);
        return { watcher: place < 0 ? null : place + 1, isDown: e.isDown, tx: e.tx };
      }) : null,
      customers: o.customerCount,
      paid: complete ? paid.length : null,
      amountEach: down ? formatEther(o.amountEach) : null,
      detectMs: complete && down && decided && opened ? await detectMs(decided, opened).catch(() => null) : null,
      payoutMs: complete && finished && decided && paid.length
        ? await Promise.all([timeOf(paid.at(-1).block), timeOf(decided.block)]).then(([a, b]) => a - b, () => null)
        : null,
    };
  }

  return {
    watchers: () => watchers,
    view: () => view,
    current: () => current,
    async tick() {
      watchers ??= await source.watchers();
      const head = await source.head();
      await scan(head);
      const { bond, lockUntil, id, outage } = await source.read(head);
      current = outage ? { id, openedAt: Number(outage.openedAt) } : null;
      const amount = formatEther(bond);
      view = {
        bond: { amount: amount.includes(".") ? amount : `${amount}.0`, lockUntil: Number(lockUntil) },
        outage: outage ? await outageView(id, outage, next > head) : null,
      };
    },
    /** The phone's last payment. During an unfinished outage only a payment of that outage counts. */
    paymentOf(address) {
      const current = view?.outage;
      const payment = events.findLast((e) => e.type === "Paid" && e.who === address.toLowerCase());
      if (!payment || (current?.status === "down" && payment.id !== current.id)) return null;
      return { amount: payment.amount, tx: payment.tx };
    },
  };
}

const EVENTS = parseAbi([
  "event OutageOpened(uint256 indexed outageId, address indexed watcher, uint256 customerCount)",
  "event VoteCast(uint256 indexed outageId, address indexed watcher, bool isDown)",
  "event OutageDecided(uint256 indexed outageId, bool isDown, uint256 customerCount, uint256 amountEach)",
  "event Paid(uint256 indexed outageId, address indexed customer, uint256 amount)",
  "event PaymentFailed(uint256 indexed outageId, address indexed customer, uint256 amount)",
]);
const VIEWS = parseAbi([
  "struct Outage { uint8 status; bool recovered; uint64 openedAt; uint8 downVotes; uint8 upVotes; uint32 customerCount; uint32 nextIndex; uint256 amountEach; }",
  "function bond() view returns (uint256)",
  "function lockUntil() view returns (uint256)",
  "function nextOutageId() view returns (uint256)",
  "function getOutage(uint256 outageId) view returns (Outage)",
  "function isWatcher(address account) view returns (bool)",
]);
const WATCHERS_SLOT = 7n; // UptimeBond._watchers, private there; the answer is checked with isWatcher

/** The real contract over viem, read only. */
export function connectSource({ rpcUrl, address }) {
  const client = createPublicClient({ chain: monadTestnet, transport: http(rpcUrl) });
  const call = (functionName, args = []) => ({ address, abi: VIEWS, functionName, args });
  const many = (contracts, blockNumber) => client.multicall({ contracts, allowFailure: false, deployless: true, batchSize: 0, blockNumber });

  let lastId = 0n;

  return {
    head: () => client.getBlockNumber({ cacheTime: 0 }),
    async block(blockNumber) {
      return { timestamp: Number((await client.getBlock({ blockNumber })).timestamp) };
    },
    async read(blockNumber) {
      // The outage we already know is read in the same call. A second call is needed only for a new one.
      const [bond, lockUntil, next, known] = await many([call("bond"), call("lockUntil"), call("nextOutageId"), call("getOutage", [lastId])], blockNumber);
      const id = next - 1n;
      const outage = id === lastId ? known : (await many([call("getOutage", [id])], blockNumber))[0];
      lastId = id;
      return { bond, lockUntil, id: Number(id), outage: id > 0n ? outage : null };
    },
    async events(fromBlock, toBlock) {
      const logs = await client.getLogs({ address, events: EVENTS, fromBlock, toBlock, strict: true });
      return logs.map((l) => ({
        type: l.eventName,
        id: Number(l.args.outageId),
        tx: l.transactionHash,
        block: Number(l.blockNumber),
        ...(l.args.watcher || l.args.customer ? { who: (l.args.watcher ?? l.args.customer).toLowerCase() } : {}),
        ...(l.args.isDown !== undefined ? { isDown: l.args.isDown } : {}),
        ...(l.args.amount !== undefined ? { amount: formatEther(l.args.amount) } : {}),
      }));
    },
    /** The three watchers in the contract's own order: "Gözcü 1" is the first one given at deployment. */
    async watchers() {
      const first = BigInt(keccak256(pad(toHex(WATCHERS_SLOT))));
      const slots = await Promise.all([0n, 1n, 2n].map((i) => client.getStorageAt({ address, slot: toHex(first + i, { size: 32 }) })));
      const list = slots.map((s) => getAddress(`0x${(s ?? "0x").slice(2).padStart(64, "0").slice(-40)}`));
      const known = await many(list.map((a) => call("isWatcher", [a])));
      if (!known.every(Boolean)) throw new Error("the watchers could not be read from the contract");
      return list.map((a) => a.toLowerCase());
    },
  };
}

// ----------------------------------------------------------------- State

/** Everything the server needs. `run` keeps it up to date; `snapshot` is the GET /state answer. */
/**
 * witness: optional, from createWitness() (#11). Its result count goes into /state.witness, POST /witness reaches
 * it through acceptWitness, and the phones' witness orders stay off the stage feed like the watchers' test orders.
 */
export function createState({ env, registry, source, firstBlock, eventsFile, logDir, controlFile, ordersUrl, witness = null, now = Date.now, log = console.log }) {
  const feed = createFeed();
  const controlEvents = () => readControlEvents(controlFile);
  const chain = createChainReader({
    source, file: eventsFile, firstBlock, feed, controlEvents, now,
    nameOf: (address) => registry.find(address)?.name ?? null,
  });
  // Only names we gave out reach the big screen, so nobody can write their own text on it.
  const registered = (name) => {
    const n = Number(/ (\d+)$/.exec(name)?.[1]);
    return n >= 1 && n <= registry.count() && cafeName(n) === name;
  };
  const filter = createOrderFilter({
    now,
    show: (o) => { if (registered(o.cafe) && !witness?.isWitnessOrder(o)) feed.push({ type: "order", name: o.cafe, at: o.at }); },
  });
  const orders = createOrdersReader({ url: ordersUrl, filter, controlEvents });

  async function loop(name, tick, intervalMs) {
    let last = null;
    for (;;) {
      try {
        await tick();
        if (last) log(`${name} works again`);
        last = null;
      } catch (error) {
        const reason = reasonOf(error);
        if (reason !== last) log(`${name} failed, will retry: ${reason}`);
        last = reason;
      }
      await sleep(intervalMs);
    }
  }

  return {
    chain,
    orders,
    joined: (customer) => feed.push({ type: "joined", name: customer.name, at: now() }),
    paymentOf: chain.paymentOf,
    acceptLog: createWatcherLog({ dir: logDir, getWatchers: chain.watchers, onChecks: filter.addChecks, now }),
    acceptWitness: (body) => (witness ? witness.accept(body, chain.current()) : { status: 404, data: { error: "off" } }),
    snapshot: () => {
      witness?.observe(chain.current());
      return {
        env,
        service: orders.service(),
        bond: chain.view()?.bond ?? null,
        registered: { count: registry.count(), onchain: registry.count() - registry.waiting().length, capacity: registry.capacity },
        outage: chain.view()?.outage ?? null,
        feed: feed.items,
        ...(witness ? { witness: witness.summary(chain.current()) } : {}),
      };
    },
    run() {
      // Three calls per round. The public RPC is shared with the payments and refuses busy callers.
      loop("reading the chain", chain.tick, 2000);
      loop("reading orders", orders.tick, 1000);
    },
  };
}
