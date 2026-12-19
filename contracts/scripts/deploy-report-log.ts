// Deploys ReportLog (#10) once for both environments: it is keyed by the UptimeBond address.
// The publisher is the server wallet, which publishes reports after each payout.
// Usage: npx hardhat run scripts/deploy-report-log.ts --network monadTestnet
// Then put the address in screens/report/config.json ("reportLog") and in the server's REPORT_LOG.
import hre from "hardhat";
import { CHAIN_ID, addressEnv, deployArtifact, link, run, verifyOnSourcify } from "./lib";

run(async () => {
  if (hre.network.name === "hardhat") throw new Error("Pass --network (monadTestnet or localhost).");
  const publisher = addressEnv("SERVER_ADDRESS");
  console.log(`Deploying ReportLog, publisher (server) ${publisher}`);
  const { address } = await deployArtifact("ReportLog", [publisher]);
  console.log(`ReportLog: ${link("address", address)}`);
  const publicClient = await hre.viem.getPublicClient();
  if ((await publicClient.getChainId()) === CHAIN_ID) await verifyOnSourcify(address, "src/ReportLog.sol:ReportLog");
});
