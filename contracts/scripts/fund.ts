// The company locks the bond (or adds to it). Run with the company's PRIVATE_KEY.
//   BOND_ENV=rehearsal BOND_AMOUNT=3 LOCK_HOURS=12 npx hardhat run scripts/fund.ts --network monadTestnet
import { bondContract, bondEnv, confirm, mon, monEnv, requireEnv, run } from "./lib";

async function main() {
  const bond = await bondContract(bondEnv());
  const amount = monEnv("BOND_AMOUNT");
  const hours = Number(requireEnv("LOCK_HOURS"));
  if (!(hours > 0)) throw new Error("LOCK_HOURS must be a positive number");

  const current = await bond.read.lockUntil();
  const wanted = BigInt(Math.floor(Date.now() / 1000 + hours * 3600));
  const lockUntil = wanted > current ? wanted : current; // the lock can only grow
  await confirm("fundBond", await bond.write.fundBond([lockUntil], { value: amount }));
  console.log(`Bond: ${mon(await bond.read.bond())}, locked until ${new Date(Number(lockUntil) * 1000).toISOString()}`);
}

run(main);
