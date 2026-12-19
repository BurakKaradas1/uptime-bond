// Deploys a new UptimeBond and records it in deployments.json.
// The deploying wallet (PRIVATE_KEY) becomes the company.
//   BOND_ENV=rehearsal npx hardhat run scripts/deploy.ts --network monadTestnet
import hre from "hardhat";
import { addressEnv, bondEnv, CHAIN_ID, link, mon, monEnv, writeDeployment, run } from "./lib";

async function main() {
  const env = bondEnv();
  const server = addressEnv("SERVER_ADDRESS");
  const watchers = [addressEnv("WATCHER_1_ADDRESS"), addressEnv("WATCHER_2_ADDRESS"), addressEnv("WATCHER_3_ADDRESS")];
  const payoutEach = monEnv("PAYOUT_EACH");
  const slashAmount = monEnv("SLASH_AMOUNT");
  const args = [server, watchers, payoutEach, slashAmount] as const;

  const [company] = await hre.viem.getWalletClients();
  console.log(`Deploying ${env} UptimeBond from company ${company.account.address}`);
  console.log(`  server ${server}\n  watchers ${watchers.join(", ")}`);
  console.log(`  payout ${mon(payoutEach)} each, slash ${mon(slashAmount)}`);

  const publicClient = await hre.viem.getPublicClient();
  const { contract, deploymentTransaction } = await hre.viem.sendDeploymentTransaction("UptimeBond", [...args]);
  const receipt = await publicClient.waitForTransactionReceipt({ hash: deploymentTransaction.hash });
  if (receipt.status !== "success") throw new Error("Deployment reverted");

  const chainId = await publicClient.getChainId();
  writeDeployment(env, { chainId, uptimeBond: contract.address, block: Number(receipt.blockNumber) });
  console.log(`Deployed: ${link("address", contract.address)} (block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
  console.log(`deployments.json: ${env} updated`);
  console.log("Next: the company runs fund.ts, then each watcher runs register-watcher.ts (in this order).");

  if (chainId !== CHAIN_ID) return; // local test chain: nothing to verify
  try {
    await hre.run("verify:verify", { address: contract.address, constructorArguments: [...args] });
  } catch (err) {
    console.warn(`Verification failed, retry with scripts/verify.ts: ${(err as Error).message}`);
  }
}

run(main);
