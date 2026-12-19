// Simulates many phones through the public address. Use only before real registrations begin.
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { registrationMessage } from "../screens/phone/message.js";

const [api, count = "140", origin = "https://burakkaradas1.github.io"] = process.argv.slice(2);
const phones = await Promise.all(Array.from({ length: Number(count) }, async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  return { address: account.address, signature: await account.signMessage({ message: registrationMessage(account.address) }) };
}));
async function run(label, request) {
  const started = performance.now();
  const results = await Promise.all(phones.map(async (phone) => {
    const t = performance.now();
    const status = await request(phone).then(async (res) => { await res.arrayBuffer(); return res.status; }, (error) => error.cause?.code ?? error.name);
    return { status, ms: performance.now() - t };
  }));
  const times = results.map((r) => r.ms).sort((a, b) => a - b);
  const statuses = {};
  for (const r of results) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
  console.log(label, statuses, `median ${Math.round(times[times.length >> 1])} ms, slowest ${Math.round(times.at(-1))} ms, total ${Math.round(performance.now() - started)} ms`);
}
const signal = () => AbortSignal.timeout(20_000);
await run("register", (p) => fetch(`${api}/register`, { method: "POST", signal: signal(), headers: { origin, "content-type": "application/json" }, body: JSON.stringify(p) }));
for (const round of [1, 2, 3]) await run(`refresh ${round}`, (p) => fetch(`${api}/me?address=${p.address}`, { signal: signal(), headers: { origin } }));
