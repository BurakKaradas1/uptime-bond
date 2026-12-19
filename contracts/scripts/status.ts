// Prints the recorded contract's state and, if given, wallet balances. Sends nothing.
//   BOND_ENV=rehearsal npx hardhat run scripts/status.ts --network monadTestnet
import hre from "hardhat";
import { getAddress } from "viem";
import { bondContract, bondEnv, link, mon, run } from "./lib";

async function main() {
  const env = bondEnv();
  const bond = await bondContract(env);
  const publicClient = await hre.viem.getPublicClient();
  const [company, server, bondAmount, lockUntil, pool, reserved, customers, nextId, payout, slash] = await Promise.all([
    bond.read.company(),
    bond.read.server(),
    bond.read.bond(),
    bond.read.lockUntil(),
    bond.read.customerPool(),
    bond.read.reserved(),
    bond.read.customerCount(),
    bond.read.nextOutageId(),
    bond.read.payoutEach(),
    bond.read.slashAmount(),
  ]);
  console.log(`${env}: ${link("address", bond.address)}`);
  console.log(`  bond ${mon(bondAmount)}, locked until ${lockUntil ? new Date(Number(lockUntil) * 1000).toISOString() : "not funded"}`);
  console.log(`  customer pool ${mon(pool)}, reserved ${mon(reserved)}`);
  console.log(`  customers ${customers}/150, next outage id ${nextId}`);
  console.log(`  payout ${mon(payout)} each, slash ${mon(slash)}`);
  console.log(`  full payouts the bond covers now: ${customers ? (bondAmount + pool) / (payout * customers) : "no customers yet"}`);

  const wallets: [string, string | undefined][] = [
    ["company", company],
    ["server", server],
    ["watcher 1", process.env.WATCHER_1_ADDRESS],
    ["watcher 2", process.env.WATCHER_2_ADDRESS],
    ["watcher 3", process.env.WATCHER_3_ADDRESS],
  ];
  for (const [name, addr] of wallets) {
    if (!addr) continue;
    const a = getAddress(addr);
    const stake = name.startsWith("watcher") ? `, stake ${mon(await bond.read.watcherStake([a]))}` : "";
    console.log(`  ${name} ${a}: balance ${mon(await publicClient.getBalance({ address: a }))}${stake}`);
  }
}

run(main);
