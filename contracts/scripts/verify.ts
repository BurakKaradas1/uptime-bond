// Verifies the recorded contract's source on Sourcify (shown on the explorer). Sourcify needs no constructor
// arguments: it reads them from the creation transaction.
//   BOND_ENV=rehearsal npx hardhat run scripts/verify.ts --network monadTestnet
import { bondContract, bondEnv, run, verifyOnSourcify } from "./lib";

async function main() {
  const bond = await bondContract(bondEnv());
  await verifyOnSourcify(bond.address, "src/UptimeBond.sol:UptimeBond");
}

run(main);
