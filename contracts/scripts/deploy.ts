// Deploys a new UptimeBond and records it in deployments.json.
// The deploying wallet (PRIVATE_KEY) becomes the company.
//   BOND_ENV=rehearsal npx hardhat run scripts/deploy.ts --network monadTestnet
import hre from "hardhat";
import path from "node:path";
import {
  addressEnv, bondEnv, CHAIN_ID, connectedChainId, deployArtifact, deploymentsFile, link, mon, monEnv,
  readDeployments, run, verifyOnSourcify, writeDeployment,
} from "./lib";

async function main() {
  const env = bondEnv();
  const server = addressEnv("SERVER_ADDRESS");
  const watchers = [addressEnv("WATCHER_1_ADDRESS"), addressEnv("WATCHER_2_ADDRESS"), addressEnv("WATCHER_3_ADDRESS")];
  const payoutEach = monEnv("PAYOUT_EACH");
  const slashAmount = monEnv("SLASH_AMOUNT");
  const args = [server, watchers, payoutEach, slashAmount] as const;

  // The built-in "hardhat" network disappears when the script ends: almost always a forgotten --network.
  if (hre.network.name === "hardhat") {
    throw new Error("No --network given. Use --network monadTestnet (or --network localhost with npx hardhat node).");
  }
  // Check before sending anything: never replace a recorded contract by accident.
  const chainId = await connectedChainId();
  const file = path.relative(process.cwd(), deploymentsFile(chainId));
  const existing = readDeployments(chainId)[env];
  // REPLACE must name the exact address being replaced, on the command line only (not in .env),
  // so a value left over from a rehearsal can never replace the stage contract.
  const replace = process.env.REPLACE?.trim().toLowerCase();
  if (existing && replace !== existing.uptimeBond.toLowerCase()) {
    throw new Error(
      `${file} already has a ${env} contract (${existing.uptimeBond}). The server and watchers use it, and its bond ` +
        `and registrations stay there. To deploy a new one anyway, run once with REPLACE=${existing.uptimeBond}` +
        (replace ? ` (REPLACE=${process.env.REPLACE} does not match).` : "."),
    );
  }
  if (chainId !== CHAIN_ID) console.log(`Chain ${chainId} is not Monad testnet: recording in ${file}, not deployments.json.`);

  const [company] = await hre.viem.getWalletClients();
  console.log(`Deploying ${env} UptimeBond from company ${company.account.address}`);
  console.log(`  server ${server}\n  watchers ${watchers.join(", ")}`);
  console.log(`  payout ${mon(payoutEach)} each, slash ${mon(slashAmount)}`);

  const { address, receipt } = await deployArtifact("UptimeBond", args);
  // A whole new record: an old witnessLog is dropped, since outage numbers restart at 1 in the new contract.
  writeDeployment(env, { chainId, uptimeBond: address, block: Number(receipt.blockNumber) });
  console.log(`Deployed: ${link("address", address)} (block ${receipt.blockNumber})`);
  console.log(`${file}: ${env} ${existing ? "replaced" : "recorded"}`);
  console.log("Next: the company runs fund.ts, then each watcher runs register-watcher.ts (in this order).");

  if (chainId !== CHAIN_ID) return; // local test chain: nothing to verify
  try {
    await verifyOnSourcify(address, "src/UptimeBond.sol:UptimeBond");
  } catch (err) {
    console.warn(`Verification failed, retry with scripts/verify.ts: ${(err as Error).message}`);
  }
}

run(main);
