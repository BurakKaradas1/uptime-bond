// Deploys a WitnessLog (#11, #31) for the UptimeBond recorded for BOND_ENV and adds its address to that record
// in deployments.json. Outage numbers start at 1 in every UptimeBond, so each one gets its own WitnessLog, and
// deploy.ts drops the witnessLog field when it records a new UptimeBond.
// The recorder is the server wallet, read from that UptimeBond's server(): the wallet that sends the record after
// each outage is the one the contract already knows, never an address from a .env that may belong to another one.
//   BOND_ENV=rehearsal npx hardhat run scripts/deploy-witness-log.ts --network monadTestnet
// A recorded witnessLog is replaced only with REPLACE=<its exact address> on the command line, as in deploy.ts.
import hre from "hardhat";
import path from "node:path";
import { getAddress } from "viem";
import {
  bondEnv, CHAIN_ID, connectedChainId, deployArtifact, deploymentsFile, link, readDeployments, run,
  verifyOnSourcify, writeDeployment,
} from "./lib";

async function main() {
  if (hre.network.name === "hardhat") {
    throw new Error("No --network given. Use --network monadTestnet (or --network localhost with npx hardhat node).");
  }
  const env = bondEnv();
  const chainId = await connectedChainId();
  const file = path.relative(process.cwd(), deploymentsFile(chainId));
  const record = readDeployments(chainId)[env];
  if (!record?.uptimeBond) throw new Error(`${file} has no ${env} UptimeBond. Run deploy.ts first.`);
  if (record.chainId !== chainId) throw new Error(`${file} says ${env} is on chain ${record.chainId}, but this network is chain ${chainId}.`);
  const replace = process.env.REPLACE?.trim().toLowerCase();
  if (record.witnessLog && replace !== record.witnessLog.toLowerCase()) {
    throw new Error(
      `${file} already has a ${env} witnessLog (${record.witnessLog}). To deploy a new one anyway, run once with ` +
        `REPLACE=${record.witnessLog}` + (replace ? ` (REPLACE=${process.env.REPLACE} does not match).` : "."),
    );
  }

  const bond = await hre.viem.getContractAt("UptimeBond", record.uptimeBond);
  const recorder = getAddress(await bond.read.server());
  const given = process.env.SERVER_ADDRESS?.trim();
  if (given && getAddress(given) !== recorder) {
    console.log(`Note: SERVER_ADDRESS (${given}) is not this contract's server; using server() = ${recorder}.`);
  }
  console.log(`Deploying WitnessLog for ${env} UptimeBond ${record.uptimeBond}, recorder = its server() ${recorder}`);
  const { address } = await deployArtifact("WitnessLog", [recorder, record.uptimeBond]);
  const log = await hre.viem.getContractAt("WitnessLog", address);
  const bound = getAddress(await log.read.uptimeBond());
  if (bound !== getAddress(record.uptimeBond)) throw new Error(`WitnessLog ${address} reads uptimeBond ${bound}, expected ${record.uptimeBond}`);
  const writer = getAddress(await log.read.recorder());
  if (writer !== recorder) throw new Error(`WitnessLog ${address} reads recorder ${writer}, expected ${recorder}`);
  writeDeployment(env, { ...record, witnessLog: address });
  console.log(`WitnessLog: ${link("address", address)}, uptimeBond() = ${bound}, recorder() = ${writer}`);
  console.log(`${file}: ${env} witnessLog ${record.witnessLog ? "replaced" : "recorded"}`);

  if (chainId !== CHAIN_ID) return;
  try {
    await verifyOnSourcify(address, "src/WitnessLog.sol:WitnessLog");
  } catch (err) {
    console.warn(`Verification failed, retry with scripts/verify.ts: ${(err as Error).message}`);
  }
}

run(main);
