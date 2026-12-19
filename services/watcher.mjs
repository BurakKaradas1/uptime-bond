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
const MENU_REFRESH_MS = 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * contract: { nextOutageId(), getOutage(id), vote(id, isDown), confirmRecovery(id) }.
 * Ids are bigint. A failed call throws an error whose `reason` is the contract error name, if known,
 * and whose `sent` is true when the transaction went out but its result is unknown.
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
  let menuAt = -Infinity;
  let menuLoading = null;
  let fails = 0;
  let oks = 0;
  let offline = false;
  let urgent = false;
  let chainJob = null;
  let lastChainRead = -Infinity;
  let lastOpened = -Infinity;
  const voted = new Set();
  const confirmed = new Set();
  const pending = [];

  const keep = (record) => {
    pending.push(record);
    if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING);
  };

  // The menu is read again after a failed order and every minute, so a changed menu never looks like an outage.
  function refreshMenu() {
    menuLoading ??= fetch(`${ordersUrl}/menu`, { signal: AbortSignal.timeout(timeoutMs) })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (Array.isArray(data) && data.length) { menu = data; menuAt = now(); }
      }, () => {})
      .finally(() => { menuLoading = null; });
    return menuLoading;
  }

  // A test order looks like any other order: a cafe name, an item from the menu, a fresh uuid.
  const pick = () => ({
    cafe: cafeName(randomInt(1, 151)),
    item: menu?.length ? menu[randomInt(menu.length)].id : "filtre",
  });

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
      return result(true, null);
    } catch (error) {
      return result(false, error.name === "TimeoutError" ? "timeout" : "network");
    }
  }

  // A vote is sent only right after a fresh check that agrees with it, never on an older result.
  // `online` is passed when the internet was just checked and found broken.
  async function freshCheck(expectOk, online) {
    online ??= expectOk ? true : await internetOk();
    const record = await check();
    if (!online && !record.ok) record.reason = "no-internet";
    keep(record);
    if (!online) {
      if (!offline) log("bağlantım yok: own internet check failed, not voting");
      offline = true;
      return false;
    }
    offline = false;
    if (record.ok !== expectOk) log(`fresh check ${record.ok ? "passed" : "failed"}, vote not sent`);
    return record.ok === expectOk;
  }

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
      status,
      open: status === Status.Open && now() / 1000 < Number(outage.openedAt) + VOTE_WINDOW_S,
      downUnrecovered: status === Status.Down && !outage.recovered,
    };
  }

  /** Returns "ok", "failed" (surely not on chain) or "unknown" (sent, result not seen). */
  async function cast(id, isDown) {
    const key = String(id);
    const word = isDown ? "down" : "up";
    try {
      const tx = await contract.vote(id, isDown);
      voted.add(key);
      log(`voted ${word} on outage ${key}: ${tx}`);
      return "ok";
    } catch (error) {
      if (error.reason === "AlreadyVoted") voted.add(key);
      // Another watcher may have opened or closed the outage first: read again on the next poll.
      log(`vote ${word} on outage ${key} not confirmed: ${error.reason ?? error.message}`);
      return error.sent ? "unknown" : "failed";
    }
  }

  async function onDown() {
    // Own internet first: with it gone the chain read fails too, and the signed record must say why.
    if (!(await internetOk())) {
      lastChainRead = now(); // keep the usual pace: no extra checks while offline
      await freshCheck(false, false);
      return;
    }
    const s = await readChain();
    let target;
    if (s.open) {
      if (voted.has(String(s.id))) return;
      target = s.id;
    } else if (s.downUnrecovered) {
      return; // already decided, waiting for recovery
    } else {
      // Only after a rejected outage wait before opening again: a wrong "down" is slashed.
      if (s.status === Status.Rejected && now() - lastOpened < reopenMs) return;
      target = s.nextId;
    }
    if (!(await freshCheck(false))) return;
    const opening = target === s.nextId;
    if (opening) lastOpened = now();
    const result = await cast(target, true);
    // Keep the wait if the vote may be on chain; drop it only when it surely is not.
    if (opening && result === "failed") lastOpened = -Infinity;
  }

  async function onUp() {
    const s = await readChain();
    const needUp = s.open && !voted.has(String(s.id)) && oks >= 2;
    const needRecovery = s.downUnrecovered && !confirmed.has(String(s.id)) && oks >= 3;
    if (!needUp && !needRecovery) return;
    if (!(await freshCheck(true))) return;
    // Someone else says "down" but our orders pass: vote "up".
    if (needUp) await cast(s.id, false);
    if (needRecovery) {
      try {
        const tx = await contract.confirmRecovery(s.id);
        confirmed.add(String(s.id));
        log(`confirmed recovery of outage ${s.id}: ${tx}`);
      } catch (error) {
        if (["AlreadyVoted", "AlreadyRecovered"].includes(error.reason)) confirmed.add(String(s.id));
        log(`recovery of outage ${s.id} not confirmed: ${error.reason ?? error.message}`);
      }
    }
  }

  // One chain job at a time, apart from the checks: a slow RPC never stops the checks or their log.
  // The chain is read at most every chainPollMs, except right when the service state changes.
  function kickChain() {
    if (chainJob) return;
    if (!(urgent || now() - lastChainRead >= chainPollMs)) return;
    if (fails < 2 && oks < 1) return;
    urgent = false;
    chainJob = (fails >= 2 ? onDown() : onUp())
      .catch((error) => log(`chain call failed: ${error.reason ?? error.message}`))
      .finally(() => { chainJob = null; });
  }

  async function tick() {
    const record = await check();
    if (record.ok) { oks += 1; fails = 0; } else { fails += 1; oks = 0; }
    if (oks === 1 || fails === 1) log(`check ${record.ok ? "ok" : `failed (${record.reason})`}`);
    if (fails === 2 || oks === 2 || oks === 3) urgent = true;
    keep(record);
    if (!menu || !record.ok || now() - menuAt >= MENU_REFRESH_MS) refreshMenu();
    kickChain();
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
    await refreshMenu();
    let lastFlush = now();
    for (;;) {
      const started = now();
      await tick();
      if (now() - lastFlush >= flushMs) { lastFlush = now(); flush(); }
      await sleep(Math.max(0, intervalMs - (now() - started)));
    }
  }

  return {
    tick,
    flush,
    run,
    pending,
    /** Waits for the running chain job and menu load (for tests). */
    settle: async () => { await chainJob; await menuLoading; },
    state: () => ({ fails, oks, offline, voted: [...voted], confirmed: [...confirmed], menu }),
  };
}

/** INTERNET_CHECKS: comma separated. Empty means the defaults. SPEC asks for two independent addresses. */
export function parseInternetChecks(value) {
  const urls = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (urls.length === 0) return DEFAULT_INTERNET_CHECKS;
  if (urls.length < 2) throw new Error("INTERNET_CHECKS needs at least two independent addresses");
  for (const url of urls) new URL(url); // throws on a bad address
  return urls;
}

/** Own internet is fine only if every independent address answers. */
export function makeInternetCheck(urls = DEFAULT_INTERNET_CHECKS, timeoutMs = 3000) {
  return async () => {
    const results = await Promise.all(urls.map((url) => fetch(url, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) })
      .then(() => true, () => false)));
    return results.every(Boolean);
  };
}

/** Removes a secret (such as RPC_URL, which may hold an API key) from text that goes to the terminal. */
export function hideSecret(text, secret) {
  let out = String(text);
  if (!secret) return out;
  const forms = new Set([secret]);
  try { forms.add(new URL(secret).href); } catch { /* not a URL */ }
  for (const form of forms) out = out.replaceAll(form, "<RPC_URL>");
  return out;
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

  // viem messages contain the RPC address, which may hold an API key: never pass it on.
  const named = (error, extra = {}) => {
    const name = error instanceof BaseError ? error.walk((e) => e?.data?.errorName)?.data?.errorName : undefined;
    return Object.assign(new Error(hideSecret(error.shortMessage ?? error.message, rpcUrl)), { reason: name }, extra);
  };

  const actual = await publicClient.getChainId().catch((error) => { throw named(error); });
  if (actual !== chainId) throw new Error(`RPC chain ${actual} is not ${chainId}`);

  const read = (functionName, args = []) => publicClient.readContract({ address, abi, functionName, args })
    .catch((error) => { throw named(error); });
  let queue = Promise.resolve();
  const write = (functionName, args) => {
    const job = queue.then(async () => {
      let hash;
      try {
        const { request } = await publicClient.simulateContract({ address, abi, functionName, args, account });
        // The simulated request carries only the function; the full abi lets a late revert be named too.
        hash = await walletClient.writeContract({ ...request, abi });
      } catch (error) {
        throw named(error); // surely not on chain
      }
      let receipt;
      try {
        receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 30_000 });
      } catch (error) {
        throw named(error, { sent: true, hash }); // sent, but its result is unknown
      }
      if (receipt.status !== "success") throw new Error(`transaction ${hash} reverted`);
      return hash;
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
  const { BOND_ENV, RPC_URL, PRIVATE_KEY, ORDERS_URL, SERVER_URL } = process.env;
  const fail = (message) => { console.error(hideSecret(message, RPC_URL)); process.exit(1); };

  if (BOND_ENV !== "rehearsal" && BOND_ENV !== "stage") fail("BOND_ENV must be rehearsal or stage.");
  for (const [name, value] of Object.entries({ RPC_URL, PRIVATE_KEY, ORDERS_URL, SERVER_URL })) {
    if (!value) fail(`${name} is missing. Put it in .env.`);
  }
  let internetChecks;
  try { internetChecks = parseInternetChecks(process.env.INTERNET_CHECKS); } catch (error) { fail(error.message); }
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

  const watcher = createWatcher({
    ordersUrl: ORDERS_URL.replace(/\/$/, ""),
    contract,
    address: contract.account.address,
    signLog: contract.signLog,
    internetOk: makeInternetCheck(internetChecks),
    log: (line) => console.log(hideSecret(line, RPC_URL)),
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
