import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { registrationMessage } from "./message.js";
import { cafeLook, phoneMode, shortHash } from "./cafe.js";
import { orderOutcome, outageToWitness, witnessKey, witnessMessage, witnessOrderId } from "./witness.js";

const KEY = "uptime-bond-key";
const SEEN_PAYMENT = "uptime-bond-seen-payment"; // only remembers which payment was already celebrated
const EXPLORER_TX = "https://testnet.monadvision.com/tx/";
const $ = (id) => document.getElementById(id);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let me = null;      // last GET /me answer
let state = null;   // last GET /state answer, null when unknown

function show(view, message = "") {
  document.body.dataset.view = view;
  $("message").textContent = message;
}
function showCustomer(data) {
  me = data;
  const look = cafeLook(data.name);
  document.body.style.setProperty("--cafe", look.color);
  document.body.style.setProperty("--cafe-light", look.light);
  $("icon").textContent = look.icon;
  $("name").textContent = data.name;
  $("status").textContent = data.onchain ? "Güvence altındasın" : "Kaydın alındı, zincire yazılacak";
  $("count").textContent = data.count != null ? `${data.count} kafe kayıtlı` : "";
  show("registered");
  render();
}

// Server addresses can change during the day, so config.json is read again every 20 seconds.
let config = null, configAt = 0;
async function getConfig() {
  if (!config || Date.now() - configAt > 20_000) {
    config = await (await fetch(`config.json?t=${Date.now()}`, { cache: "no-store" })).json();
    configAt = Date.now();
  }
  return config;
}
async function call(path, options) {
  const { api } = await getConfig();
  if (!api) throw new Error("no server");
  const res = await fetch(api + path, { ...options, signal: AbortSignal.timeout?.(10_000) });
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

// ---- Outage and payment ----

const ALERTS = {
  calm: null,
  down: ["Sipariş sistemi çöktü", "Gözcüler test siparişiyle kontrol ediyor. Bir şey yapmana gerek yok."],
  voting: ["Gözcüler oy veriyor", "Üç gözcüden ikisi \"çöktü\" derse ödemen otomatik gelir."],
  paying: ["Kesinti onaylandı", "Ödemen yolda. Bu sayfayı açık tut."],
  paid: ["Telafin geldi", "Parayı hizmeti çöken firmanın teminatı ödedi."],
  excluded: ["Bu kesintiye dahil değilsin", "Kaydın kesinti başladıktan sonra tamamlandı. Sonraki kesintiye dahilsin."],
  recovered: ["Servis düzeldi", "Gözcüler sistemin yeniden çalıştığını onayladı."],
};

let allPaidSince = 0;
function render() {
  const o = state?.outage;
  const allPaid = o?.status === "down" && o.customers != null && o.paid != null && o.paid >= o.customers;
  allPaidSince = allPaid ? allPaidSince || Date.now() : 0;
  const mode = phoneMode(state, me, allPaidSince ? Date.now() - allPaidSince : 0);
  document.body.dataset.mode = mode;
  const alert = ALERTS[mode];
  $("alert").hidden = !alert;
  if (alert) [$("alert-title").textContent, $("alert-text").textContent] = alert;

  const payment = me?.payment;
  $("payment").hidden = !payment;
  if (payment) {
    $("pay-amount").textContent = `+${payment.amount} MON`;
    const link = $("pay-tx");
    link.href = EXPLORER_TX + payment.tx;
    link.textContent = `İşlemi gör: ${shortHash(payment.tx)}`;
    let seen = null;
    try { seen = localStorage.getItem(SEEN_PAYMENT); localStorage.setItem(SEEN_PAYMENT, payment.tx); } catch { /* storage blocked */ }
    if (seen !== payment.tx) celebrate();
  }
  renderOrderButton();
}

function celebrate() {
  navigator.vibrate?.([120, 60, 120]);
  const box = $("confetti");
  box.replaceChildren();
  const colors = ["#e39a2d", "#4cd39b", "#fff", "#b3372b", "#12463c"];
  for (let i = 0; i < 60; i++) {
    const piece = document.createElement("i");
    piece.style.left = `${Math.random() * 100}%`;
    piece.style.background = colors[i % colors.length];
    piece.style.animationDelay = `${Math.random() * 0.6}s`;
    piece.style.animationDuration = `${1.8 + Math.random() * 1.4}s`;
    box.append(piece);
  }
  setTimeout(() => box.replaceChildren(), 4000);
}

// ---- Ordering ----
// Orders go straight to the cafe system. When it is down the phone shows the real error.

let menu = null;
let menuFresh = false; // false while the menu on screen is the saved copy, not one just read
let ordering = false;
const MENU_KEY = "uptime-bond-menu"; // last menu read, so the button works when the page opens during an outage
const validMenu = (items) => Array.isArray(items) && items.length > 0 && items.every((it) => it && typeof it.id === "string" && typeof it.name === "string");

function showMenu(items) {
  menu = items;
  const select = $("item");
  const chosen = select.value;
  select.replaceChildren(...items.map((it) => {
    const opt = document.createElement("option");
    opt.value = it.id;
    opt.textContent = it.price != null ? `${it.name} · ${it.price} ₺` : it.name;
    return opt;
  }));
  if (items.some((it) => it.id === chosen)) select.value = chosen;
}

async function loadMenu() {
  try {
    const { orders } = await getConfig();
    if (!orders) throw new Error("no orders server");
    const res = await fetch(`${orders}/menu`, { signal: AbortSignal.timeout?.(5000) });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const items = await res.json();
    if (!validMenu(items)) throw new Error("bad menu");
    showMenu(items);
    menuFresh = true;
    try { localStorage.setItem(MENU_KEY, JSON.stringify(items)); } catch { /* storage blocked */ }
    $("menu-note").textContent = "Menü örnektir, kahve teslim edilmez.";
  } catch {
    menuFresh = false;
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(MENU_KEY)); } catch { /* none or blocked */ }
    if (!menu && validMenu(saved)) showMenu(saved);
    $("menu-note").textContent = menu
      ? "Menü örnektir, kahve teslim edilmez. Sipariş sistemine şu an ulaşılamıyor."
      : "Menü şu an yüklenemedi.";
  }
  renderOrderButton();
}
function renderOrderButton() {
  $("order").disabled = ordering || !menu || !me;
  $("item").disabled = !menu;
}

async function order() {
  if (!menu || !me) return;
  ordering = true;
  renderOrderButton();
  const result = $("order-result");
  result.className = "";
  result.textContent = "Sipariş gönderiliyor…";
  const orderId = crypto.randomUUID();
  try {
    const { res, ok } = await postOrder(orderId, $("item").value);
    if (ok) {
      result.className = "ok";
      result.textContent = "Siparişin alındı. Perdeye bak!";
    } else {
      result.className = "bad";
      result.textContent = `Sipariş geçmedi: sistem hata verdi (${res.status}).`;
    }
  } catch (error) {
    result.className = "bad";
    result.textContent = error?.name === "TimeoutError"
      ? "Sipariş geçmedi: sistem 5 saniyede cevap vermedi."
      : "Sipariş geçmedi: sipariş sistemine bağlanılamadı.";
  } finally {
    ordering = false;
    renderOrderButton();
  }
}

// ---- Hall witness (#11) ----
// When an outage opens, the phone tries one order by itself and signs what happened. Evidence only:
// it changes nothing about the decision or the payment, and any error here is ignored.

const WITNESS_DONE = "uptime-bond-witness"; // the last outage this phone has witnessed
let witnessing = false;

async function postOrder(orderId, item) {
  const { orders } = await getConfig();
  if (!orders) throw new Error("no orders server");
  const res = await fetch(`${orders}/orders`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ orderId, cafe: me.name, item }),
    signal: AbortSignal.timeout?.(5000),
  });
  const data = await res.json().catch(() => null);
  return { res, ok: res.ok && data?.orderId === orderId && data.status === "accepted" };
}

// The witness's own attempt: its result is only signed when it really says something about an outage.
async function witnessOrder(orders, orderId, item) {
  try {
    const res = await fetch(`${orders}/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId, cafe: me.name, item }),
      signal: AbortSignal.timeout?.(5000),
    });
    const data = await res.json().catch(() => null);
    return orderOutcome({ status: res.status, accepted: data?.orderId === orderId && data?.status === "accepted" });
  } catch {
    return orderOutcome({ error: true });
  }
}

async function witness() {
  let done = null;
  try { done = localStorage.getItem(WITNESS_DONE); } catch { /* storage blocked */ }
  const outageId = outageToWitness(state, done);
  // Without a menu there is no real order to try, so nothing is claimed.
  if (outageId == null || witnessing || !me || !menu) return;
  let account = null;
  try { account = loadAccount(); } catch { /* storage blocked */ }
  if (!account) return;
  witnessing = true;
  const w = state.witness;
  const key = witnessKey(w);
  try {
    // The order system's address first: without it nothing is tried, so nothing can be claimed.
    let orders = null;
    try { ({ orders } = await getConfig()); } catch { /* not readable now: try again on the next poll */ }
    if (!orders) return;
    // One order per outage, whatever happens next: a lost answer never makes the phone order again.
    try { localStorage.setItem(WITNESS_DONE, key); } catch { return; /* cannot remember it: do not try */ }
    // Not all phones at the same second: if the service is up after all, a burst of 150 orders must not
    // slow the watchers' checks into a second wrong "down" vote.
    await wait(Math.random() * 5000);
    const orderId = witnessOrderId({ chainId: w.chainId, contract: w.contract, outageId, cafe: me.name });
    const ok = await witnessOrder(orders, orderId, menu[0].id);
    if (ok === null) return; // the order system answered with a refusal: it runs, there is nothing to witness
    const signature = await account.signMessage({ message: witnessMessage({ chainId: w.chainId, contract: w.contract, outageId, orderId, ok }) });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const { status } = await call("/witness", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ address: account.address, outageId, orderId, ok, signature }),
        });
        // Accepted, or refused for good (late, off, not registered): either way, do not try again.
        if (status === 200 || (status >= 400 && status < 500 && status !== 429)) {
          if (status === 200) {
            // The note is made here so the page markup in docs/ stays as it is.
            let note = $("witness");
            if (!note) {
              note = Object.assign(document.createElement("p"), { id: "witness", className: "note" });
              note.setAttribute("aria-live", "polite");
              $("order-result").after(note);
            }
            note.textContent = ok
              ? "Telefonun tanık oldu: deneme siparişi geçti."
              : "Telefonun tanık oldu: deneme siparişi geçmedi. Sonucu imzaladın.";
          }
          return;
        }
      } catch { /* server unreachable: try again */ }
      await wait(2000 + Math.random() * 2000);
    }
  } catch { /* evidence only: never in the way */ } finally {
    witnessing = false;
  }
}

$("join").addEventListener("click", register);
$("order").addEventListener("click", order);

// ---- Loops ----

async function pollState() {
  for (;;) {
    if (!document.hidden && me) {
      try {
        const { status, data } = await call("/state");
        state = status === 200 ? data : null;
      } catch {
        state = null;
      }
      render();
      witness();
    }
    await wait(2000);
  }
}

async function main() {
  let account = null;
  try { account = loadAccount(); } catch { /* storage blocked: handled when joining */ }
  if (!account) show("start");
  loadMenu();
  setInterval(() => { if (!menuFresh && !document.hidden) loadMenu(); }, 15_000);
  pollState();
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
    // While a payment is on its way, ask for it more often.
    const waiting = ["down", "voting", "paying"].includes(document.body.dataset.mode);
    await wait(waiting ? 2500 + Math.random() * 1000 : 8000 + Math.random() * 4000);
  }
}
main();
