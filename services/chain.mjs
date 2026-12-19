// Writes registrations to the contract and carries every payout to the end.
// Progress is always read from the contract, never remembered here, so a restart simply continues.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseAbi, BaseError, TransactionNotFoundError } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { monadTestnet } from "viem/chains";

export const Status = { None: 0, Open: 1, Down: 2, Rejected: 3, Expired: 4 };
const VOTE_WINDOW_S = 60; // UptimeBond.VOTE_WINDOW
const REGISTER_BATCH = 50;
const PAY_BATCH = 25;
const REPLACE_TRIES = 5;
const MAX_FEE_FACTOR = 4n; // a replacement never offers more than this times the current fee
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Only the short text: the long one contains the RPC address, which may hold an access key.
export const reasonOf = (error) => error.reason ?? error.shortMessage ?? error.message;

/**
 * Pays decided outages and closes expired ones.
 * contract: { nextOutageId(), getOutage(id, block?), payBatch(id, max), closeExpired(id) }.
 * Writes return { hash, block }. Reading at that block avoids an RPC node that is a little behind.
 * onPayoutDone(id): optional, called when a "down" outage has nobody left to pay. It may be called again for
 * the same outage, for example after a restart. It is not awaited and its errors never stop payments.
 */
export function createSettler({ contract, onPayoutDone, now = Date.now, log = console.log }) {
  let from = 1n; // every outage before this one is finished
  let busy = false; // an outage is being voted on or paid
  let seen = 1n; // nextOutageId at the start of the last pass

  async function payoutDone(id) {
    try {
      await onPayoutDone?.(id);
    } catch (error) {
      log(`outage ${id}: onPayoutDone failed: ${reasonOf(error)}`);
    }
  }

  // Returns true when nothing is left to pay or to wait for.
  async function settleOne(id) {
    let outage = await contract.getOutage(id);
    if (Number(outage.status) === Status.Open) {
      if (now() / 1000 < Number(outage.openedAt) + VOTE_WINDOW_S) return false;
      try {
        const { hash } = await contract.closeExpired(id);
        log(`outage ${id} expired, closed: ${hash}`);
        return true;
      } catch (error) {
        // Our clock is ahead, or a late vote or a new outage changed it first: look again next time.
        if (error.reason === "NotExpired") return false;
        throw error;
      }
    }
    if (Number(outage.status) !== Status.Down) return true;
    while (outage.nextIndex < outage.customerCount) {
      const { hash, block } = await contract.payBatch(id, BigInt(PAY_BATCH));
      outage = await contract.getOutage(id, block);
      log(`outage ${id}: ${outage.nextIndex}/${outage.customerCount} payments processed: ${hash}`);
    }
    payoutDone(id);
    return true;
  }

  /** One pass over the unfinished outages. Returns true when all of them are finished. */
  async function settle() {
    const next = await contract.nextOutageId();
    seen = next;
    // Until this pass has finished, an unfinished outage holds registrations back, also when a step fails below.
    busy = from < next;
    let allDone = true;
    for (let id = from; id < next; id++) {
      if (!(await settleOne(id))) allDone = false;
      else if (allDone) from = id + 1n;
    }
    busy = !allDone;
    return allDone;
  }
  settle.busy = () => busy;
  /** Asks the chain whether an outage began since the last pass. */
  settle.hasNew = async () => (await contract.nextOutageId()) > seen;
  return settle;
}

/**
 * Sends waiting registrations in batches.
 * contract: { server(), account, customerCount(), capacity(), areCustomers(addresses, block?), registerBatch(addresses, giveUp) }.
 * giveUp(): optional, asked while waiting for the receipt. When it says true, the wait ends with block null.
 */
export function createRegistrar({ contract, registry, giveUp, log = console.log }) {
  let allowed = null;
  let saidFull = false;

  return async function register() {
    const waiting = registry.waiting();
    if (waiting.length === 0) return;

    // Some may be on chain already: the server stopped before it could save the result.
    const known = await contract.areCustomers(waiting);
    registry.markOnchain(waiting.filter((_, i) => known[i]));
    const missing = waiting.filter((_, i) => !known[i]);
    if (missing.length === 0) return;

    allowed ??= (await contract.server()).toLowerCase() === contract.account.toLowerCase();
    if (!allowed) throw new Error(`this wallet (${contract.account}) is not the contract's server, registrations cannot be written`);

    // A full contract skips the rest without an error, so sending more would only burn gas.
    const room = Number((await contract.capacity()) - (await contract.customerCount()));
    if (room <= 0) {
      if (!saidFull) log(`the contract is full, ${missing.length} registrations cannot be written`);
      saidFull = true;
      return;
    }
    const batch = missing.slice(0, Math.min(room, REGISTER_BATCH));
    const { hash, block } = await contract.registerBatch(batch, giveUp);
    if (block === null) {
      // It may still be written. After the outage the chain is asked first, so nobody is lost or sent twice.
      log(`an outage began, not waiting for ${batch.length} registrations: ${hash}`);
      return;
    }
    const added = await contract.areCustomers(batch, block);
    const written = batch.filter((_, i) => added[i]);
    registry.markOnchain(written);
    log(`${written.length} registrations written: ${hash}`);
  };
}

/**
 * The server's loop. One step at a time; payments go first. A failed step is tried again on the next round.
 * While an outage is open or being paid, registrations wait: a payment would have to queue behind them,
 * and people who join now are not part of that outage anyway. One that is already on its way is not waited
 * for any longer: if it is stuck, the payment takes its place.
 */
export function createWorker({ contract, registry, onPayoutDone, now, log = console.log, intervalMs = 1000, busyIntervalMs = 500 }) {
  const settle = createSettler({ contract, onPayoutDone, now, log });
  const register = createRegistrar({ contract, registry, giveUp: settle.hasNew, log });
  const steps = { payment: settle, registration: async () => { if (!settle.busy()) await register(); } };
  const lastError = {};
  let stopped = false;

  async function tick() {
    for (const [name, step] of Object.entries(steps)) {
      try {
        await step();
        if (lastError[name]) log(`${name} works again`);
        lastError[name] = null;
      } catch (error) {
        const reason = reasonOf(error);
        if (reason !== lastError[name]) log(`${name} failed, will retry: ${reason}`);
        lastError[name] = reason;
      }
    }
  }
  return {
    tick,
    stop: () => { stopped = true; },
    async run() {
      while (!stopped) {
        await tick();
        await sleep(settle.busy() ? busyIntervalMs : intervalMs);
      }
    },
  };
}

const ABI = parseAbi([
  "struct Outage { uint8 status; bool recovered; uint64 openedAt; uint8 downVotes; uint8 upVotes; uint32 customerCount; uint32 nextIndex; uint256 amountEach; }",
  "function MAX_CUSTOMERS() view returns (uint256)",
  "function server() view returns (address)",
  "function customerCount() view returns (uint256)",
  "function isCustomer(address account) view returns (bool)",
  "function nextOutageId() view returns (uint256)",
  "function getOutage(uint256 outageId) view returns (Outage)",
  "function registerBatch(address[] customers)",
  "function payBatch(uint256 outageId, uint256 maxCount)",
  "function closeExpired(uint256 outageId)",
  ...["NotServer", "NotDown", "NotExpired", "Reentrancy"].map((name) => `error ${name}()`),
]);

// Nodes replace a waiting transaction only when both fees are at least 10% higher. 20% leaves room.
const raise = (fee) => (fee * 12n) / 10n + 1n;
const higher = (a, b) => (a > b ? a : b);
// The node still holds a transaction with this nonce and wants a higher fee. The wording differs between nodes.
const isFeeRefusal = (error) => /underpriced|already known|higher priority/i.test(`${error.details ?? ""} ${error.message}`);

/** Real contract over viem. All transactions go through one queue, each waits for the one before it. */
export function connectContract({ rpcUrl, privateKey, address, chainId, receiptTimeoutMs = 30_000 }) {
  if (chainId !== monadTestnet.id) throw new Error(`deployments.json has chain ${chainId}, expected ${monadTestnet.id}`);
  const account = privateKeyToAccount(privateKey);
  const transport = http(rpcUrl);
  const publicClient = createPublicClient({ chain: monadTestnet, transport });
  const walletClient = createWalletClient({ chain: monadTestnet, transport, account });

  const read = (functionName, args = [], blockNumber) => publicClient.readContract({ address, abi: ABI, functionName, args, blockNumber });

  let nextNonce = 0;
  let last = null; // nonce, fees and hash of the last transaction that was sent, or refused because of its fee

  // A failed read only means "cannot tell", so it counts as still waiting.
  const stillWaiting = (hash) => publicClient.getTransaction({ hash }).then(() => true, (error) => !(error instanceof TransactionNotFoundError));

  async function feesFor(nonce) {
    const { maxFeePerGas, maxPriorityFeePerGas } = await publicClient.estimateFeesPerGas();
    if (last?.nonce !== nonce) return { maxFeePerGas, maxPriorityFeePerGas };
    const raised = {
      maxFeePerGas: higher(maxFeePerGas, raise(last.maxFeePerGas)),
      maxPriorityFeePerGas: higher(maxPriorityFeePerGas, raise(last.maxPriorityFeePerGas)),
    };
    // Every resend raises the fee again, so a transaction that is never mined would make it grow without end.
    // Past the cap we stop replacing and wait: the waiting one is mined, or the normal fee rises to meet it.
    if (raised.maxFeePerGas > maxFeePerGas * MAX_FEE_FACTOR) {
      if (last.hash && (await stillWaiting(last.hash))) {
        throw new Error(`transaction ${nonce} is still waiting; replacing it would cost more than ${MAX_FEE_FACTOR}x the normal fee`);
      }
      // The node dropped it (or we never knew its hash): nothing may hold this nonce any more, so start again
      // from the normal fee. If the node still holds one, it refuses and the fee is raised again, up to the cap.
      last = null;
      return { maxFeePerGas, maxPriorityFeePerGas };
    }
    return raised;
  }

  const minedCount = () => publicClient.getTransactionCount({ address: account.address, blockTag: "latest" });
  // A failed read must not lose a transaction that is already sent, so it only means "not yet".
  const receiptOf = (hash) => publicClient.getTransactionReceipt({ hash }).catch(() => null);

  // Returns null when giveUp() says that something more urgent is waiting.
  async function waitMined({ hash, nonce, replacing, giveUp }) {
    const until = Date.now() + receiptTimeoutMs;
    for (;;) {
      const receipt = await receiptOf(hash);
      if (receipt) return receipt;
      // The earlier transaction may win after all. Then this one is never mined: do not wait for it.
      if (replacing && (await minedCount().catch(() => 0)) > nonce) {
        const late = await receiptOf(hash);
        if (late) return late;
        nextNonce = nonce + 1;
        throw new Error(`an earlier transaction was mined instead of ${hash}`);
      }
      if (giveUp && (await giveUp().catch(() => false))) return null;
      if (Date.now() >= until) throw new Error(`Timed out while waiting for transaction ${hash}`);
      await sleep(Math.min(500, receiptTimeoutMs));
    }
  }

  // A refusal is also how we learn about a stuck transaction from before a restart: raise the fee and try again.
  async function broadcast(request, nonce) {
    let replacing = last?.nonce === nonce;
    for (let attempt = 1; ; attempt++) {
      const fees = await feesFor(nonce);
      try {
        // writeContract also checks that the RPC is on the right chain before it signs.
        const hash = await walletClient.writeContract({ ...request, nonce, ...fees });
        last = { nonce, hash, ...fees };
        return { hash, nonce, replacing };
      } catch (error) {
        if (!isFeeRefusal(error)) throw error;
        // The node still holds the one sent before, so keep its hash.
        last = { nonce, hash: last?.nonce === nonce ? last.hash : undefined, ...fees };
        replacing = true;
        if (attempt >= REPLACE_TRIES) throw error;
      }
    }
  }

  // target: { address, abi, functionName, args }, the UptimeBond or another contract the server wallet writes to.
  async function send(target, giveUp) {
    try {
      // The simulation costs no gas and gives the contract's own error name.
      await publicClient.simulateContract({ ...target, account });
      const gas = await publicClient.estimateContractGas({ ...target, account });
      // Count only mined transactions: if an earlier one is stuck, this one takes its place (with a higher
      // fee) instead of waiting behind it. Both are safe to lose or repeat, because the contract skips what is already done.
      const nonce = Math.max(nextNonce, await minedCount());
      const sent = await broadcast({ ...target, gas: (gas * 12n) / 10n }, nonce);
      const { hash } = sent;
      const receipt = await waitMined({ ...sent, giveUp });
      if (!receipt) return { hash, block: null };
      nextNonce = nonce + 1;
      if (receipt.status !== "success") throw new Error(`transaction ${hash} reverted`);
      return { hash, block: receipt.blockNumber };
    } catch (error) {
      const name = error instanceof BaseError ? error.walk((e) => e?.data?.errorName)?.data?.errorName : undefined;
      throw Object.assign(new Error(error.shortMessage ?? error.message), { reason: name });
    }
  }
  let queue = Promise.resolve();
  const enqueue = (target, giveUp) => {
    const job = queue.then(() => send(target, giveUp));
    queue = job.catch(() => {});
    return job;
  };
  const write = (functionName, args, giveUp) => enqueue({ address, abi: ABI, functionName, args }, giveUp);

  return {
    account: account.address,
    publicClient,
    /**
     * Any contract call from the server wallet (ReportLog, WitnessLog), in the same queue as the payments, so
     * the two never fight over a nonce. Resolves to the hash once mined; the error message ends with the
     * contract's error name when known, such as "AlreadyPublished()".
     */
    writeContract: (target) => enqueue(target).then(({ hash }) => hash, (error) => {
      throw Object.assign(new Error(error.reason ? `${error.message} ${error.reason}()` : error.message), { reason: error.reason });
    }),
    server: () => read("server"),
    capacity: () => read("MAX_CUSTOMERS"),
    customerCount: () => read("customerCount"),
    // One call for the whole list: the public RPC allows only 20 calls a second.
    areCustomers: (addresses, blockNumber) => publicClient.multicall({
      contracts: addresses.map((a) => ({ address, abi: ABI, functionName: "isCustomer", args: [a] })),
      allowFailure: false,
      deployless: true,
      batchSize: 0,
      blockNumber,
    }),
    nextOutageId: () => read("nextOutageId"),
    getOutage: (id, blockNumber) => read("getOutage", [id], blockNumber),
    registerBatch: (addresses, giveUp) => write("registerBatch", [addresses], giveUp),
    payBatch: (id, max) => write("payBatch", [id, max]),
    closeExpired: (id) => write("closeExpired", [id]),
  };
}

/** Picks the contract from deployments.json. Throws a readable message when a setting is missing. */
export function readSettings(env, deployments) {
  const { BOND_ENV, RPC_URL, PRIVATE_KEY } = env;
  if (BOND_ENV !== "rehearsal" && BOND_ENV !== "stage") throw new Error("BOND_ENV must be rehearsal or stage.");
  // contracts/scripts/new-wallets.mjs writes the server wallet to contracts/.env.server, but the server reads the
  // .env at the repo root.
  const where = "Put it in the .env at the repo root (copy it from contracts/.env.server).";
  if (!RPC_URL) throw new Error(`RPC_URL is missing. ${where}`);
  // Never print the value itself.
  if (!/^0x[0-9a-fA-F]{64}$/.test(PRIVATE_KEY ?? "")) throw new Error(`PRIVATE_KEY is missing or not a 0x... key. ${where}`);
  const deployment = deployments[BOND_ENV];
  if (!deployment?.uptimeBond) throw new Error(`deployments.json has no ${BOND_ENV} contract.`);
  if (!Number.isSafeInteger(deployment.block)) throw new Error(`deployments.json has no block for the ${BOND_ENV} contract.`);
  return {
    name: BOND_ENV, rpcUrl: RPC_URL, privateKey: PRIVATE_KEY, address: deployment.uptimeBond, chainId: deployment.chainId, block: deployment.block,
    witnessLog: deployment.witnessLog ?? null,
  };
}

/** Settings for the programs: .env and deployments.json at the repo root. */
export function loadSettings() {
  const envFile = fileURLToPath(new URL("../.env", import.meta.url));
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const file = new URL("../deployments.json", import.meta.url);
  return readSettings(process.env, existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
}
