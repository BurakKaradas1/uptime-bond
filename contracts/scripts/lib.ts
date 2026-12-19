import fs from "node:fs";
import path from "node:path";
import hre from "hardhat";
import { formatEther, getAddress, parseEther, type Address, type Hash } from "viem";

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
export type Deployment = { chainId: number; uptimeBond: Address; block: number };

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

/** Waits for the receipt and fails loudly on a revert, so value transfers go strictly one at a time. */
export async function confirm(label: string, hash: Hash) {
  const publicClient = await hre.viem.getPublicClient();
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label} reverted: ${link("tx", hash)}`);
  console.log(`${label}: ${link("tx", hash)} (gas ${receipt.gasUsed})`);
  // Monad's reserve balance: an account may go below 10 MON only if it sent nothing in the last 3 blocks.
  // Blocks are ~0.4 s, so a short pause keeps the next value transfer from reverting.
  if (hre.network.name !== "hardhat") await new Promise((r) => setTimeout(r, 2000));
  return receipt;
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
