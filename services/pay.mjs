// Backup: finishes the payouts from another computer when the server is gone.
//   BOND_ENV=stage node services/pay.mjs
// Any wallet with gas money works. Nobody is paid twice, even if the server is still running:
// the contract keeps the queue. Use a different wallet than a running server, or their transactions collide.
import { fileURLToPath } from "node:url";
import { connectContract, createSettler, loadSettings, reasonOf } from "./chain.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs until every outage is paid or closed. Gives up after `maxFails` failures in a row. */
export async function payAll({ contract, now, log = console.log, waitMs = 2000, maxFails = 10 }) {
  const settle = createSettler({ contract, now, log });
  let fails = 0;
  let saidWaiting = false;
  for (;;) {
    try {
      if (await settle()) return true;
      fails = 0;
      if (!saidWaiting) log("an outage is still being voted on, waiting");
      saidWaiting = true;
    } catch (error) {
      fails += 1;
      log(`failed (${fails}/${maxFails}): ${reasonOf(error)}`);
      if (fails >= maxFails) return false;
    }
    await sleep(waitMs);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const settings = loadSettings();
    const contract = connectContract(settings);
    console.log(`paying on ${settings.name}, contract ${settings.address}, wallet ${contract.account}`);
    const done = await payAll({ contract });
    console.log(done ? "nothing left to pay" : "stopped, payments are NOT finished; run again");
    if (!done) process.exitCode = 1;
  } catch (error) {
    console.error(reasonOf(error));
    process.exitCode = 1;
  }
}
