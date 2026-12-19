// Tops up the server and the three watchers from the company wallet, one transfer at a time.
// A wallet that already has its target is skipped, so running it twice sends nothing extra.
//   npx hardhat run scripts/distribute.ts --network monadTestnet
// Targets in MON: SERVER_TOPUP (default 1.5: registrations and payouts are paid in gas by the server),
// WATCHER_TOPUP (default: 5 slashes of stake + 0.5 for gas).
import hre from "hardhat";
import { formatEther, parseEther } from "viem";
import { addressEnv, confirm, mon, monEnv, run } from "./lib";

async function main() {
  if (hre.network.name === "hardhat") throw new Error("No --network given. Use --network monadTestnet.");
  const slash = monEnv("SLASH_AMOUNT");
  const serverTarget = parseEther(process.env.SERVER_TOPUP ?? "1.5");
  const watcherTarget = process.env.WATCHER_TOPUP ? parseEther(process.env.WATCHER_TOPUP) : slash * 5n + parseEther("0.5");
  const targets = [
    ["server", addressEnv("SERVER_ADDRESS"), serverTarget],
    ["watcher 1", addressEnv("WATCHER_1_ADDRESS"), watcherTarget],
    ["watcher 2", addressEnv("WATCHER_2_ADDRESS"), watcherTarget],
    ["watcher 3", addressEnv("WATCHER_3_ADDRESS"), watcherTarget],
  ] as const;

  const [company] = await hre.viem.getWalletClients();
  const publicClient = await hre.viem.getPublicClient();
  const balance = (address: `0x${string}`) => publicClient.getBalance({ address });

  const needed = (await Promise.all(targets.map(async ([, a, t]) => { const b = await balance(a); return b < t ? t - b : 0n; })))
    .reduce((x, y) => x + y, 0n);
  const have = await balance(company.account.address);
  console.log(`Company ${company.account.address}: ${mon(have)}, top-ups need ${mon(needed)} plus gas`);
  if (needed > have) throw new Error(`Not enough MON on the company wallet: get ${formatEther(needed - have)} more from the faucet.`);

  for (const [name, address, target] of targets) {
    const b = await balance(address);
    if (b >= target) {
      console.log(`${name} ${address}: ${mon(b)}, already enough`);
      continue;
    }
    await confirm(`top up ${name}`, await company.sendTransaction({ to: address, value: target - b }));
    console.log(`${name} ${address}: ${mon(await balance(address))}`);
  }
  console.log(`Company left: ${mon(await balance(company.account.address))}`);
}

run(main);
