// Watcher: places an ordinary order every second. After 2 failures in a row it checks its own
// internet and votes "down" on chain. Three copies run on three different networks.
import { randomInt, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cafeName } from "./registry.mjs";

export const Status = { None: 0, Open: 1, Down: 2, Rejected: 3, Expired: 4 };
const VOTE_WINDOW_S = 60; // UptimeBond.VOTE_WINDOW
const DEFAULT_INTERNET_CHECKS = ["https://www.google.com/generate_204", "https://cloudflare.com/cdn-cgi/trace"];
const MAX_PENDING = 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * contract: { nextOutageId(), getOutage(id), vote(id, isDown), confirmRecovery(id) }.
 * Ids are bigint. A failed call throws an error whose `reason` is the contract error name, if known.
 */
export function createWatcher({
  ordersUrl,
  contract,
  address,
  signLog,
  sendLog,
  internetOk,
  now = Date.now,
  log = console.log,
  timeoutMs = 3000,
  chainPollMs = 5000,
  reopenMs = 60_000,
}) {
  let menu = null;
  let fails = 0;
  let oks = 0;
  let offline = false;
  let lastChainRead = -Infinity;
  let lastOpened = -Infinity;
  const voted = new Set();
  const confirmed = new Set();
  const pending = [];

  // A test order looks like any other order: a cafe name, an item from the menu, a fresh uuid.
  const pick = () => ({
    cafe: cafeName(randomInt(1, 151)),
    item: menu?.length ? menu[randomInt(menu.length)].id : "filtre",
  });
  const loadMenu = () => fetch(`${ordersUrl}/menu`, { signal: AbortSignal.timeout(timeoutMs) })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => { if (Array.isArray(data) && data.length) menu = data; }, () => {});

  async function check() {
    const orderId = randomUUID();
    const at = now();
    const result = (ok, reason) => ({ orderId, at, ok, reason });
    try {
      const res = await fetch(`${ordersUrl}/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId, ...pick() }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => null);
      if (res.status !== 200) return result(false, `status ${res.status}`);
      if (data?.orderId !== orderId) return result(false, "mismatch");
      if (!menu) loadMenu();
      return result(true, null);
    } catch (error) {
      return result(false, error.name === "TimeoutError" ? "timeout" : "network");
    }
  }

  // The chain is read at most every chainPollMs, except right when the service state changes.
  const chainDue = (urgent) => urgent || now() - lastChainRead >= chainPollMs;
  async function readChain() {
    lastChainRead = now();
    const nextId = await contract.nextOutageId();
    const id = nextId - 1n;
    if (id === 0n) return { nextId };
    const outage = await contract.getOutage(id);
    const status = Number(outage.status);
    return {
      nextId,
      id,
      open: status === Status.Open && now() / 1000 < Number(outage.openedAt) + VOTE_WINDOW_S,
      downUnrecovered: status === Status.Down && !outage.recovered,
    };
  }

  async function cast(id, isDown) {
    const key = String(id);
    try {
      const tx = await contract.vote(id, isDown);
      voted.add(key);
      log(`voted ${isDown ? "down" : "up"} on outage ${key}: ${tx}`);
      return true;
    } catch (error) {
      if (error.reason === "AlreadyVoted") voted.add(key);
      // Another watcher may have opened or closed the outage first: read again on the next poll.
      log(`vote ${isDown ? "down" : "up"} on outage ${key} not sent: ${error.reason ?? error.message}`);
      return false;
    }
  }

  async function onDown(record, urgent) {
    if (!chainDue(urgent)) return;
    if (!(await internetOk())) {
      record.reason = "no-internet";
      if (!offline) log("bağlantım yok: own internet check failed, not voting");
      offline = true;
      return;
    }
    offline = false;
    const s = await readChain();
    if (s.open) {
      if (!voted.has(String(s.id))) await cast(s.id, true);
    } else if (!s.downUnrecovered) {
      // No outage running: open a new one. Do not reopen again and again if ours was rejected.
      if (now() - lastOpened < reopenMs) return;
      lastOpened = now();
      if (!(await cast(s.nextId, true))) lastOpened = -Infinity;
    }
  }

  async function onUp() {
    if (!chainDue(oks === 2 || oks === 3)) return;
    const s = await readChain();
    // Someone else says "down" but our orders pass: vote "up".
    if (s.open && oks >= 2 && !voted.has(String(s.id))) await cast(s.id, false);
    if (s.downUnrecovered && oks >= 3 && !confirmed.has(String(s.id))) {
      try {
        const tx = await contract.confirmRecovery(s.id);
        confirmed.add(String(s.id));
        log(`confirmed recovery of outage ${s.id}: ${tx}`);
      } catch (error) {
        if (error.reason === "AlreadyVoted" || error.reason === "AlreadyRecovered") confirmed.add(String(s.id));
        log(`recovery of outage ${s.id} not sent: ${error.reason ?? error.message}`);
      }
    }
  }

  async function tick() {
    const record = await check();
    if (record.ok) { oks += 1; fails = 0; } else { fails += 1; oks = 0; }
    if (oks === 1 || fails === 1) log(`check ${record.ok ? "ok" : `failed (${record.reason})`}`);
    try {
      if (!record.ok && fails >= 2) await onDown(record, fails === 2);
      else if (record.ok) await onUp();
    } catch (error) {
      log(`chain call failed: ${error.reason ?? error.shortMessage ?? error.message}`);
    }
    pending.push(record);
    if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING);
    return record;
  }

  let flushing = false;
  let flushFailed = false;
  async function flush() {
    if (flushing || pending.length === 0) return;
    flushing = true;
    const checks = pending.slice(0, 200);
    try {
      const signature = await signLog(JSON.stringify(checks));
      await sendLog({ watcher: address, checks, signature });
      // Older records may have been dropped meanwhile; remove exactly the ones that were sent.
      for (const c of checks) {
        const i = pending.indexOf(c);
        if (i !== -1) pending.splice(i, 1);
      }
      if (flushFailed) log("watcher log delivered again");
      flushFailed = false;
    } catch (error) {
      if (!flushFailed) log(`watcher log not delivered, will retry: ${error.message}`);
      flushFailed = true;
    } finally {
      flushing = false;
    }
  }

  async function run({ intervalMs = 1000, flushMs = 2000 } = {}) {
    await loadMenu();
    let lastFlush = now();
    for (;;) {
      const started = now();
      await tick();
      if (now() - lastFlush >= flushMs) { lastFlush = now(); flush(); }
      await sleep(Math.max(0, intervalMs - (now() - started)));
    }
  }

  return { tick, flush, run, pending, state: () => ({ fails, oks, offline, voted: [...voted], confirmed: [...confirmed] }) };
}

/** Own internet is fine only if both independent addresses answer. */
export function makeInternetCheck(urls = DEFAULT_INTERNET_CHECKS, timeoutMs = 3000) {
  return async () => {
    const results = await Promise.all(urls.map((url) => fetch(url, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) })
      .then(() => true, () => false)));
    return results.every(Boolean);
  };
}

const ABI = [
  "struct Outage { uint8 status; bool recovered; uint64 openedAt; uint8 downVotes; uint8 upVotes; uint32 customerCount; uint32 nextIndex; uint256 amountEach; }",
  "function nextOutageId() view returns (uint256)",
  "function getOutage(uint256 outageId) view returns (Outage)",
  "function watcherStake(address watcher) view returns (uint256)",
  "function vote(uint256 outageId, bool isDown)",
  "function confirmRecovery(uint256 outageId)",
  ...["NotWatcher", "NotEnoughStake", "OutageInProgress", "WrongOutage", "MustOpenWithDown", "AlreadyVoted",
    "VotingClosed", "NotDown", "AlreadyRecovered"].map((name) => `error ${name}()`),
];

/** Real contract over viem. One transaction at a time; each is simulated first so a losing race costs no gas. */
export async function connectContract({ rpcUrl, privateKey, address, chainId }) {
  const { createPublicClient, createWalletClient, http, parseAbi, BaseError } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { monadTestnet } = await import("viem/chains");
  const abi = parseAbi(ABI);
  const account = privateKeyToAccount(privateKey);
  const transport = http(rpcUrl);
  const publicClient = createPublicClient({ chain: monadTestnet, transport });
  const walletClient = createWalletClient({ chain: monadTestnet, transport, account });
  const actual = await publicClient.getChainId();
  if (actual !== chainId) throw new Error(`RPC chain ${actual} is not ${chainId}`);

  const named = (error) => {
    const name = error instanceof BaseError ? error.walk((e) => e?.data?.errorName)?.data?.errorName : undefined;
    return Object.assign(new Error(error.shortMessage ?? error.message), { reason: name });
  };
  const read = (functionName, args = []) => publicClient.readContract({ address, abi, functionName, args });
  let queue = Promise.resolve();
  const write = (functionName, args) => {
    const job = queue.then(async () => {
      try {
        const { request } = await publicClient.simulateContract({ address, abi, functionName, args, account });
        // The simulated request carries only the function; the full abi lets a late revert be named too.
        const hash = await walletClient.writeContract({ ...request, abi });
        const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 30_000 });
        if (receipt.status !== "success") throw new Error(`transaction ${hash} reverted`);
        return hash;
      } catch (error) {
        throw named(error);
      }
    });
    queue = job.catch(() => {});
    return job;
  };

  return {
    account,
    signLog: (text) => account.signMessage({ message: text }),
    watcherStake: () => read("watcherStake", [account.address]),
    nextOutageId: () => read("nextOutageId"),
    getOutage: (id) => read("getOutage", [id]),
    vote: (id, isDown) => write("vote", [id, isDown]),
    confirmRecovery: (id) => write("confirmRecovery", [id]),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = new URL("../", import.meta.url);
  const envFile = fileURLToPath(new URL(".env", root));
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const fail = (message) => { console.error(message); process.exit(1); };

  const { BOND_ENV, RPC_URL, PRIVATE_KEY, ORDERS_URL, SERVER_URL } = process.env;
  if (BOND_ENV !== "rehearsal" && BOND_ENV !== "stage") fail("BOND_ENV must be rehearsal or stage.");
  for (const [name, value] of Object.entries({ RPC_URL, PRIVATE_KEY, ORDERS_URL, SERVER_URL })) {
    if (!value) fail(`${name} is missing. Put it in .env.`);
  }
  let deployment;
  try {
    deployment = JSON.parse(readFileSync(new URL("deployments.json", root), "utf8"))[BOND_ENV];
  } catch (error) {
    fail(`deployments.json could not be read: ${error.message}`);
  }
  if (!deployment?.uptimeBond) fail(`deployments.json has no ${BOND_ENV} contract.`);

  const contract = await connectContract({
    rpcUrl: RPC_URL,
    privateKey: PRIVATE_KEY,
    address: deployment.uptimeBond,
    chainId: deployment.chainId,
  }).catch((error) => fail(`could not connect to the chain: ${error.message}`));
  const stake = await contract.watcherStake().catch(() => null);
  if (stake === 0n) console.warn("warning: this wallet has no watcher stake, votes will be refused");

  const internetChecks = process.env.INTERNET_CHECKS?.split(",");
  const watcher = createWatcher({
    ordersUrl: ORDERS_URL.replace(/\/$/, ""),
    contract,
    address: contract.account.address,
    signLog: contract.signLog,
    internetOk: makeInternetCheck(internetChecks),
    sendLog: async (body) => {
      const res = await fetch(`${SERVER_URL.replace(/\/$/, "")}/watcher-log`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`server answered ${res.status}`);
    },
  });
  console.log(`watcher ${contract.account.address} on ${BOND_ENV}, contract ${deployment.uptimeBond}`);
  await watcher.run();
}
