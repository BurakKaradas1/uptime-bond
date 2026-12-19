// Creates the five test-only wallets (company, server, three watchers) without anyone seeing a key.
// Each key is written straight into its own git-ignored file and never printed; only addresses are shown.
// Run it yourself, once, in contracts/:   node scripts/new-wallets.mjs
// An existing wallet file is never overwritten. An existing .env keeps its key and settings; only its
// *_ADDRESS lines are set to the wallets that exist now.
//
//   .env            company wallet + public addresses + amounts: deploy.ts, fund.ts, distribute.ts, status.ts
//   .env.server     give to whoever runs the server (#4)
//   .env.watcher-1  give each watcher file to the machine that runs that watcher (#3)
//   .env.watcher-2
//   .env.watcher-3
// Hand these files over privately (USB stick, in person). Never in chat, issues, PRs or AI tools.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RPC_URL = "https://testnet-rpc.monad.xyz";
const roles = [
  { role: "company", file: ".env" },
  { role: "server", file: ".env.server" },
  { role: "watcher-1", file: ".env.watcher-1" },
  { role: "watcher-2", file: ".env.watcher-2" },
  { role: "watcher-3", file: ".env.watcher-3" },
];

function readKey(file) {
  const match = readFileSync(file, "utf8").match(/^PRIVATE_KEY=(0x[0-9a-fA-F]{64})\s*$/m);
  return match ? match[1] : null;
}

const addresses = {};
const created = [];
for (const { role, file } of roles) {
  const full = path.join(dir, file);
  let key = existsSync(full) ? readKey(full) : null;
  if (existsSync(full) && !key) {
    console.error(`${file} exists but has no PRIVATE_KEY line. Fix or move it, then run again.`);
    process.exit(1);
  }
  if (!key) {
    key = generatePrivateKey();
    created.push({ role, file, key });
  }
  addresses[role] = privateKeyToAccount(key).address;
}

const publicLines = [
  `COMPANY_ADDRESS=${addresses.company}`,
  `SERVER_ADDRESS=${addresses.server}`,
  `WATCHER_1_ADDRESS=${addresses["watcher-1"]}`,
  `WATCHER_2_ADDRESS=${addresses["watcher-2"]}`,
  `WATCHER_3_ADDRESS=${addresses["watcher-3"]}`,
].join("\n");

for (const { role, file, key } of created) {
  const body =
    role === "company"
      ? `# Company wallet (test only). Never commit, never paste this key anywhere.
PRIVATE_KEY=${key}
RPC_URL=${RPC_URL}
BOND_ENV=rehearsal

# Public addresses of the other wallets
${publicLines}

# Amounts in MON (see issue #5 for the budget)
PAYOUT_EACH=0.005
SLASH_AMOUNT=0.05
BOND_AMOUNT=2.25
LOCK_HOURS=12
`
      : `# ${role} wallet (test only). Never commit, never paste this key anywhere.
PRIVATE_KEY=${key}
RPC_URL=${RPC_URL}
BOND_ENV=rehearsal
`;
  writeFileSync(path.join(dir, file), body, { mode: 0o600, flag: "wx" });
}

// A .env that was already there (filled by hand, or kept while another wallet file was replaced) must point at
// the wallets that exist now, or distribute.ts and deploy.ts would use old or empty addresses.
// Runs after the wallet files are written, so an address never names a key that was not saved.
const updated = [];
if (!created.some((c) => c.role === "company")) {
  const envFile = path.join(dir, ".env");
  const before = readFileSync(envFile, "utf8");
  let text = before;
  for (const line of publicLines.split("\n")) {
    const name = line.slice(0, line.indexOf("="));
    const re = new RegExp(`^${name}=[^\\r\\n]*`, "m");
    if (re.test(text)) {
      if (text.match(re)[0] !== line) updated.push(name);
      text = text.replace(re, line);
    } else {
      updated.push(name);
      text = (text === "" || text.endsWith("\n") ? text : text + "\n") + line + "\n";
    }
  }
  if (text !== before) writeFileSync(envFile, text);
}

console.log(created.length ? `Created: ${created.map((c) => c.file).join(", ")}` : "No new wallet: all files already exist.");
if (updated.length) console.log(`Updated in .env: ${updated.join(", ")}`);
console.log("Addresses (public, safe to share):");
for (const { role } of roles) console.log(`  ${role.padEnd(10)} ${addresses[role]}`);
console.log(`
Next: get test MON from the Monad testnet faucet for the company address above.
Then: npx hardhat run scripts/distribute.ts --network monadTestnet  (tops up the other four from the company).`);
