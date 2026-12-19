import fs from "node:fs";
import path from "node:path";
import hre from "hardhat";
import { formatEther, getAddress, getContractAddress, parseEther, type Address, type Hash, type Hex } from "viem";

export const CHAIN_ID = 10143;
export const EXPLORER = "https://testnet.monadvision.com";
/** deployments.json lives at the repo root, shared with the server, watchers and screens (see SPEC.md). */
export const DEPLOYMENTS_FILE = path.resolve(__dirname, "..", "..", "deployments.json");
/** Local test chains write here instead (data/ is git-ignored), so a local run never replaces a testnet address. */
export const LOCAL_DEPLOYMENTS_FILE = path.resolve(__dirname, "..", "..", "data", "deployments.local.json");

export const deploymentsFile = (chainId: number) => (chainId === CHAIN_ID ? DEPLOYMENTS_FILE : LOCAL_DEPLOYMENTS_FILE);

export async function connectedChainId() {
  return (await hre.viem.getPublicClient()).getChainId();
}

export type Env = "rehearsal" | "stage";
/** witnessLog belongs to this uptimeBond only (#31): a new UptimeBond starts without one. */
export type Deployment = { chainId: number; uptimeBond: Address; block: number; witnessLog?: Address };

export function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set. See contracts/.env.example.`);
  return value;
}

/** BOND_ENV must be given; there is no default, so a rehearsal never touches the stage contract by mistake. */
export function bondEnv(): Env {
  const env = process.env.BOND_ENV?.trim();
  if (env !== "rehearsal" && env !== "stage") throw new Error("Set BOND_ENV to rehearsal or stage.");
  return env;
}

export function monEnv(name: string): bigint {
  return parseEther(requireEnv(name));
}

export function addressEnv(name: string): Address {
  return getAddress(requireEnv(name));
}

export function readDeployments(chainId: number): Partial<Record<Env, Deployment>> {
  const file = deploymentsFile(chainId);
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function writeDeployment(env: Env, deployment: Deployment) {
  const file = deploymentsFile(deployment.chainId);
  const all = { ...readDeployments(deployment.chainId), [env]: deployment };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(all, null, 2) + "\n");
  return file;
}

/** The recorded contract, after checking that it belongs to the chain we are connected to. */
export async function bondContract(env: Env) {
  const chainId = await connectedChainId();
  const file = path.relative(process.cwd(), deploymentsFile(chainId));
  const d = readDeployments(chainId)[env];
  if (!d) throw new Error(`No ${env} contract in ${file} for chain ${chainId}. Did you forget --network monadTestnet? Otherwise run deploy first.`);
  if (d.chainId !== chainId) throw new Error(`${file} says ${env} is on chain ${d.chainId}, but this network is chain ${chainId}.`);
  return hre.viem.getContractAt("UptimeBond", d.uptimeBond);
}

/**
 * Prints the transaction first, then waits for the receipt and fails loudly on a revert,
 * so value transfers go strictly one at a time. If waiting fails, the hash is already on screen:
 * check it on the explorer before running the script again, or the money may be sent twice.
 */
export async function confirm(label: string, hash: Hash) {
  console.log(`${label} sent: ${link("tx", hash)}`);
  const publicClient = await hre.viem.getPublicClient();
  let receipt;
  try {
    receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  } catch (err) {
    throw new Error(
      `${label}: no receipt yet for ${link("tx", hash)} (${(err as Error).message.split("\n")[0]}). ` +
        "It may still go through. Check it on the explorer before running this script again.",
    );
  }
  if (receipt.status !== "success") throw new Error(`${label} reverted: ${link("tx", hash)}`);
  console.log(`${label} done (gas ${receipt.gasUsed})`);
  // Monad's reserve balance: an account may go below 10 MON only if it sent nothing in the last 3 blocks.
  // Blocks are ~0.4 s, so a short pause keeps the next value transfer from reverting.
  if (hre.network.name !== "hardhat") await new Promise((r) => setTimeout(r, 2000));
  return receipt;
}

/**
 * Deploys from the first wallet. Monad RPC returns null for a transaction not yet in a block, so this never
 * looks the transaction up: it sends, prints the hash and the address the contract will get, then reads the
 * address from the receipt.
 */
export async function deployArtifact(name: string, args: readonly unknown[]) {
  const [wallet] = await hre.viem.getWalletClients();
  const publicClient = await hre.viem.getPublicClient();
  const artifact = await hre.artifacts.readArtifact(name);
  const nonce = await publicClient.getTransactionCount({ address: wallet.account.address, blockTag: "pending" });
  const expected = getContractAddress({ from: wallet.account.address, nonce: BigInt(nonce) });
  const hash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode as Hex, args, nonce });
  console.log(`${name} will be at ${link("address", expected)}`);
  const receipt = await confirm(`deploy ${name}`, hash);
  if (!receipt.contractAddress) throw new Error(`deploy ${name}: the receipt has no contract address (${hash})`);
  return { address: getAddress(receipt.contractAddress), receipt, hash };
}

/** Sourcify only: hardhat-verify tries Etherscan first, which does not know chain 10143 and stops before Sourcify. */
export async function verifyOnSourcify(address: Address, contract: string) {
  await hre.run("verify:sourcify", { address, contract });
}

/** Explorer link on Monad testnet, plain value on a local chain. */
export function link(kind: "tx" | "address", value: string) {
  return hre.network.name === "monadTestnet" ? `${EXPLORER}/${kind}/${value}` : value;
}

export const mon = (wei: bigint) => `${formatEther(wei)} MON`;

/** Runs a script; prints only the message on failure, not a long stack. */
export function run(main: () => Promise<void>) {
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  });
}
