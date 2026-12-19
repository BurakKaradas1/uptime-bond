// Verifies the recorded contract's source on the explorer (Sourcify), using the same settings as deploy.
//   BOND_ENV=rehearsal npx hardhat run scripts/verify.ts --network monadTestnet
import hre from "hardhat";
import { bondContract, bondEnv, run } from "./lib";

async function main() {
  const bond = await bondContract(bondEnv());
  const [server, payoutEach, slashAmount] = await Promise.all([
    bond.read.server(),
    bond.read.payoutEach(),
    bond.read.slashAmount(),
  ]);
  const watchers = [process.env.WATCHER_1_ADDRESS, process.env.WATCHER_2_ADDRESS, process.env.WATCHER_3_ADDRESS];
  if (watchers.some((w) => !w)) throw new Error("Set WATCHER_1..3_ADDRESS as at deploy time.");
  await hre.run("verify:verify", {
    address: bond.address,
    constructorArguments: [server, watchers, payoutEach, slashAmount],
  });
}

run(main);
