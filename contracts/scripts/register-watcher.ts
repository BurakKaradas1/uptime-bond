// A watcher deposits its stake. Each watcher runs this on its own machine with its own PRIVATE_KEY.
// Run it after the company has funded the bond: the watcher's exit date is fixed at this moment.
//   BOND_ENV=rehearsal npx hardhat run scripts/register-watcher.ts --network monadTestnet
import hre from "hardhat";
import { bondContract, bondEnv, confirm, mon, run } from "./lib";

async function main() {
  const bond = await bondContract(bondEnv());
  const [watcher] = await hre.viem.getWalletClients();
  const me = watcher.account.address;
  if (!(await bond.read.isWatcher([me]))) throw new Error(`${me} is not one of this contract's watchers`);
  const lockUntil = await bond.read.lockUntil();
  const registered = (await bond.read.watcherUnlockAt([me])) !== 0n;
  if (!registered && lockUntil <= BigInt(Math.floor(Date.now() / 1000))) {
    throw new Error("No running bond lock. The company must run fund.ts first; then the watchers register.");
  }

  const needed = await bond.read.minWatcherStake();
  const have = await bond.read.watcherStake([me]);
  if (have >= needed) {
    console.log(`Already registered with ${mon(have)}`);
    return;
  }
  await confirm("registerWatcher", await bond.write.registerWatcher({ value: needed - have }));
  console.log(`Stake: ${mon(await bond.read.watcherStake([me]))}`);
}

run(main);
