import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { registrationMessage } from "./message.js";

const KEY = "uptime-bond-key";
const $ = (id) => document.getElementById(id);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function show(view, message = "") {
  document.body.dataset.view = view;
  $("message").textContent = message;
}
function showCustomer({ name, onchain, count }) {
  $("name").textContent = name;
  $("status").textContent = onchain ? "Güvence altındasın" : "Kaydın alındı, zincire yazılacak";
  $("count").textContent = `${count} kafe kayıtlı`;
  show("registered");
}

// The server address can change during the day, so it is read again before each call.
async function call(path, options) {
  const config = await (await fetch(`config.json?t=${Date.now()}`, { cache: "no-store" })).json();
  if (!config.api) throw new Error("no server");
  const res = await fetch(config.api + path, { ...options, signal: AbortSignal.timeout?.(10_000) });
  return { status: res.status, data: await res.json() };
}

function loadAccount() {
  const key = localStorage.getItem(KEY);
  return key ? privateKeyToAccount(key) : null;
}
function createAccount() {
  const key = generatePrivateKey();
  localStorage.setItem(KEY, key);
  if (localStorage.getItem(KEY) !== key) throw new Error("storage");
  navigator.storage?.persist?.().catch(() => {});
  return privateKeyToAccount(key);
}

async function register() {
  $("join").disabled = true;
  try {
    let account;
    try { account = loadAccount() ?? createAccount(); } catch {
      return show("start", "Tarayıcın kayıt saklamaya izin vermiyor. Sayfayı gizli sekmede değil, Chrome veya Safari'de aç.");
    }
    const signature = await account.signMessage({ message: registrationMessage(account.address) });
    const { status, data } = await call("/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: account.address, signature }),
    });
    if (status === 200) return showCustomer(data);
    if (status === 409) return show("full");
    show("start", status === 429 ? "Şu an çok yoğun. Bir dakika sonra tekrar dene." : "Kayıt yapılamadı. Tekrar dene.");
  } catch {
    show("start", "Sunucuya ulaşılamadı. İnternetini kontrol edip tekrar dene.");
  } finally {
    $("join").disabled = false;
  }
}

async function refresh(account) {
  const { status, data } = await call(`/me?address=${account.address}`);
  if (status === 200) showCustomer(data);
  else if (status === 404) await register();
}

$("join").addEventListener("click", register);

async function main() {
  let account = null;
  try { account = loadAccount(); } catch { /* storage blocked: handled when joining */ }
  if (!account) show("start");
  for (;;) {
    try { account ??= loadAccount(); } catch { /* same as above */ }
    if (account && !document.hidden && document.body.dataset.view !== "full" && !$("join").disabled) {
      try {
        await refresh(account);
        $("offline").hidden = true;
      } catch {
        if (document.body.dataset.view === "loading") show("start", "Sunucuya ulaşılamadı. Tekrar deniyoruz.");
        $("offline").hidden = document.body.dataset.view !== "registered";
      }
    }
    await wait(8000 + Math.random() * 4000);
  }
}
main();
