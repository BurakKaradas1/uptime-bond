// Measures what a 100-customer payout really costs, on a separate throwaway contract
// (never the rehearsal or stage one). Sends everything from one wallet (PRIVATE_KEY), which plays
// company, server and watcher 1. Watchers 2 and 3 are fresh keys kept only in memory.
//   npx hardhat run scripts/measure-payout.ts --network monadTestnet
// Costs roughly: 100 × MEASURE_PAYOUT + two small watcher top-ups + gas. Prints a table for issue #5.
import hre from "hardhat";
import { createWalletClient, custom, parseEther, type Hash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { confirm, deployArtifact, mon, run } from "./lib";

const CUSTOMERS = Number(process.env.MEASURE_CUSTOMERS ?? 100);
const PAYOUT = parseEther(process.env.MEASURE_PAYOUT ?? "0.0001");
const SLASH = parseEther("0.0001");
const WATCHER_GAS_MONEY = parseEther(process.env.MEASURE_WATCHER_GAS ?? "0.05");

type Row = { step: string; gasUsed: bigint; gasLimit: bigint; price: bigint };

async function main() {
  const publicClient = await hre.viem.getPublicClient();
  const [me] = await hre.viem.getWalletClients();
  const rows: Row[] = [];
  const start = await publicClient.getBalance({ address: me.account.address });

  async function track(step: string, hash: Hash) {
    const receipt = await confirm(step, hash);
    const tx = await publicClient.getTransaction({ hash });
    rows.push({ step, gasUsed: receipt.gasUsed, gasLimit: tx.gas, price: receipt.effectiveGasPrice });
  }

  const ephemeral = [privateKeyToAccount(generatePrivateKey()), privateKeyToAccount(generatePrivateKey())];
  const asEphemeral = ephemeral.map((account) =>
    createWalletClient({ account, chain: me.chain, transport: custom(hre.network.provider) }),
  );

  const deployed = await deployArtifact("UptimeBond", [
    me.account.address,
    [me.account.address, ephemeral[0].address, ephemeral[1].address],
    PAYOUT,
    SLASH,
  ]);
  const deployTx = await publicClient.getTransaction({ hash: deployed.hash }); // mined by now
  rows.push({ step: "deploy", gasUsed: deployed.receipt.gasUsed, gasLimit: deployTx.gas, price: deployed.receipt.effectiveGasPrice });
  const bond = await hre.viem.getContractAt("UptimeBond", deployed.address);

  const lock = BigInt(Math.floor(Date.now() / 1000) + 3600);
  await track("fundBond", await bond.write.fundBond([lock], { value: PAYOUT * BigInt(CUSTOMERS) }));

  const stake = await bond.read.minWatcherStake();
  for (const e of ephemeral) {
    await confirm("top up watcher", await me.sendTransaction({ to: e.address, value: stake + WATCHER_GAS_MONEY }));
  }
  await track("registerWatcher", await bond.write.registerWatcher({ value: stake }));
  for (const w of asEphemeral) {
    const hash = await w.writeContract({ address: bond.address, abi: bond.abi, functionName: "registerWatcher", value: stake });
    await confirm("registerWatcher (temp)", hash);
  }

  // Never-used addresses, like the audience's fresh phone wallets.
  const customers = Array.from({ length: CUSTOMERS }, () => privateKeyToAccount(generatePrivateKey()).address);
  await track(`registerBatch(${CUSTOMERS})`, await bond.write.registerBatch([customers]));

  await track("vote (opens outage)", await bond.write.vote([1n, true]));
  const decide = await asEphemeral[0].writeContract({
    address: bond.address,
    abi: bond.abi,
    functionName: "vote",
    args: [1n, true],
  });
  await track("vote (decides)", decide);

  await track(`payBatch(${CUSTOMERS})`, await bond.write.payBatch([1n, BigInt(CUSTOMERS)]));
  const paid = (await bond.read.getOutage([1n])).nextIndex;

  const spent = start - (await publicClient.getBalance({ address: me.account.address }));
  console.log(`\nThrowaway contract ${bond.address}, ${paid}/${CUSTOMERS} customers processed.`);
  console.log("Monad charges gas limit × price, not gas used.\n");
  console.log("| Step | Gas used | Gas limit | Charged |");
  console.log("|---|---|---|---|");
  for (const r of rows) {
    console.log(`| ${r.step} | ${r.gasUsed} | ${r.gasLimit} | ${mon(r.gasLimit * r.price)} |`);
  }
  console.log(`\nGas price paid: ${Number(rows[0].price) / 1e9} gwei`);
  console.log(`Wallet spent in total (payouts, watcher top-ups and gas): ${mon(spent)}`);
}

run(main);
