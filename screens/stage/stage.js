// Projector screen. Reads GET /state from the same server every 2 seconds (SPEC.md).
// Missing values are shown as "veri yok", never filled with made-up numbers.
// ?demo=<name> shows a sample state from samples.js for design checks.
import { witnessText } from "./witness.js";

const EXPLORER_TX = "https://testnet.monadvision.com/tx/";
const POLL_MS = 2000;
const STALE_MS = 6000;
const FEED_SIZE = 6;
const PAID_SIZE = 8;
const DRIP_MS = 160; // paid names that arrive in one batch are shown one after another

const $ = (id) => document.getElementById(id);
const seconds = (ms) => `${(ms / 1000).toLocaleString("tr-TR", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} sn`;
const time = (unix) => new Date(unix).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });

function setText(id, value, { missing = "veri yok" } = {}) {
  const el = $(id);
  const has = value !== null && value !== undefined && value !== "";
  const text = has ? String(value) : missing;
  if (el.textContent !== text && el.tagName === "STRONG") replay(el, "bump");
  el.textContent = text;
  el.classList.toggle("nodata", !has && missing === "veri yok");
}
// Restarts a CSS animation class, so a changed value moves once.
function replay(el, cls) {
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}

const CLOSED = ["recovered", "rejected", "expired"];

// The outage the panels should show. A closed outage stays on screen while the service is up;
// once the service goes down again it belongs to the past, so the panels start empty.
function currentOutage(state) {
  const o = state?.outage ?? null;
  return o && state.service === "down" && CLOSED.includes(o.status) ? null : o;
}

// Payout facts of a "down" decision. paid counts successful payments only (#7 to confirm);
// a failed payment is not retried, so the end is known from payoutMs as well.
function payoutOf(o) {
  const noFunds = o.customers > 0 && o.amountEach != null && Number(o.amountEach) === 0;
  const known = o.paid != null && o.customers != null;
  const done = noFunds || o.payoutMs != null || (known && o.paid >= o.customers);
  const missed = known && done && !noFunds ? Math.max(0, o.customers - o.paid) : 0;
  return { noFunds, done, missed };
}

// The sentence at the top tells the hall what is happening right now.
function phaseOf(state) {
  if (!state) return ["offline", "Veri yok", "Sunucuya ulaşılamıyor. Yeniden deniyoruz."];
  const o = currentOutage(state);
  if (o?.status === "open") return ["voting", "Gözcüler oy veriyor", "İkisi aynı şeyi derse karar zincirde çıkar."];
  if (o?.status === "down") {
    if (o.customers === 0) return ["down", "Kesinti onaylandı", "Kayıtlı kafe yoktu, ödeme yapılmadı."];
    const { noFunds, done, missed } = payoutOf(o);
    if (noFunds) return ["down", "Kesinti onaylandı, teminat kalmadı", "Ödenecek para yoktu, kimseye ödeme yapılmadı."];
    if (done && missed > 0) return ["paid", `Ödeme tamamlandı, ${missed} kafeye gitmedi`, "Gitmeyen ödemelerin tutarı müşteri havuzuna döndü."];
    if (done) return ["paid", "Herkese ödendi", "Parayı firmanın teminatı ödedi. Başvuru yok, bekleme yok."];
    return ["paying", "Teminat ödüyor", "Telafi kafelere sırayla gönderiliyor."];
  }
  if (state.service === "down") return ["down", "Sipariş sistemi çöktü", "Gözcüler kontrol ediyor."];
  if (o?.status === "recovered" && state.service === "up") return ["up", "Servis düzeldi", "Gözcüler düzeldiğini zincirde onayladı."];
  if (o?.status === "rejected") return ["up", "Kesinti onaylanmadı", "Gözcülerin çoğu servisin çalıştığını gördü."];
  if (o?.status === "expired") return ["up", "Karar çıkmadı", "60 saniyede karar çıkmadı, kesinti ödemesiz kapandı."];
  if (state.service === "up") return ["up", "Telefonunla okut, kafeni aç", "Kesinti olursa telafi kendiliğinden gelir."];
  return ["unknown", "Servis durumu bilinmiyor", ""];
}

function renderTop(state) {
  const service = state?.service ?? "unknown";
  document.body.dataset.service = service;
  $("service-text").textContent = { up: "Sipariş sistemi çalışıyor", down: "Sipariş sistemi çöktü" }[service] ?? "veri yok";
  $("env").hidden = state?.env !== "rehearsal";
  const [phase, headline, subline] = phaseOf(state);
  document.body.dataset.phase = phase;
  const title = /[.!?]$/.test(headline) ? headline : `${headline}.`;
  if ($("headline").textContent !== title) {
    $("headline").textContent = title;
    replay($("headline"), "swap");
    replay($("subline"), "swap");
  }
  $("subline").textContent = subline;
}

function renderGuarantee(state) {
  const bond = state?.bond;
  setText("bond", bond?.amount != null ? `${bond.amount} MON` : null);
  setText("lock", bond?.lockUntil ? `${time(bond.lockUntil * 1000)}'a kadar kilitli` : "", { missing: "" });
  const reg = state?.registered;
  setText("insured", reg?.onchain ?? null);
  setText("registered", reg ? `${reg.count ?? "?"} kayıt · kontenjan ${reg.capacity ?? "?"}` : "", { missing: "" });
}

function renderOutage(state) {
  const o = currentOutage(state);
  // Only a known calm moment gets the large QR: not while offline, not while the service is down.
  document.body.dataset.outage = state && !o && state.service !== "down" ? "none" : "yes";
  if (o) document.body.dataset.hasOutage = ""; else delete document.body.dataset.hasOutage;
  setText("outage-id", o ? `kesinti #${o.id}` : "", { missing: "" });

  $("watchers").querySelectorAll("li").forEach((li, i) => {
    const vote = o?.votes?.find((v) => v.watcher === i + 1);
    // Only a known service state means the watchers are actually checking.
    let kind = "none", text = state && state.service !== "unknown" ? "Kontrol ediyor" : "veri yok";
    if (vote) [kind, text] = vote.isDown ? ["down", "Çöktü"] : ["up", "Çalışıyor"];
    else if (o?.status === "open") [kind, text] = ["wait", "Bekleniyor"];
    else if (o) [kind, text] = ["none", "Oy vermedi"];
    li.dataset.vote = kind;
    li.querySelector(".vote").textContent = text;
  });
  const voted = o?.votes?.length ?? 0;
  $("votebar").style.width = `${Math.min(100, (100 * voted) / 3)}%`;

  // Hall witness box: hidden when it is off, for another outage, or with fewer than 10 results.
  const witness = o ? witnessText(state?.witness, o.id) : null;
  $("witness").hidden = !witness;
  $("witness-text").textContent = witness ?? "";

  const paying = o && (o.status === "down" || o.status === "recovered");
  const facts = paying ? payoutOf(o) : { noFunds: false, done: false };
  // The right panel: QR while calm, the watchers until money moves, then the payout.
  // Once an outage is closed and the service runs again, the hall needs the QR more than the old result.
  const closedAndUp = o && CLOSED.includes(o.status) && state.service === "up";
  const view = document.body.dataset.outage === "none" || closedAndUp ? "join"
    : paying && o.customers > 0 && !facts.noFunds ? "payout" : "watchers";
  document.body.dataset.view = view;
  const dash = state ? "—" : null; // offline: "veri yok", not an empty dash
  $("paid-of").textContent = paying && o.customers != null ? `/ ${o.customers} kafe` : "";
  if (paying && o.paid != null && o.customers != null) {
    setText("paid", o.paid);
    $("bar").style.width = `${o.customers ? Math.min(100, (100 * o.paid) / o.customers) : 0}%`;
  } else {
    setText("paid", paying ? null : dash);
    $("bar").style.width = "0";
  }
  setText("each", paying && !facts.noFunds && o.amountEach ? `kafe başına ${o.amountEach} MON` : facts.noFunds ? "teminat kalmadı" : "", { missing: "" });

  // Both times come from the server, measured on chain; nothing here is animated.
  const detect = o?.detectMs != null ? seconds(o.detectMs) : o?.status === "open" ? "ölçülüyor" : dash;
  const payout = o?.payoutMs != null ? seconds(o.payoutMs)
    : o?.status === "down" && o.customers > 0 && !facts.done ? "sürüyor" : dash;
  setText("detect", detect);
  setText("payout", payout);

  const lastTx = [...(state?.feed ?? [])].reverse().find((f) => f.tx)?.tx ?? [...(o?.votes ?? [])].reverse().find((v) => v.tx)?.tx;
  $("lasttx").hidden = !lastTx;
  if (lastTx) $("lasttx").href = EXPLORER_TX + lastTx;
}

// Feed: new events are queued and shown one by one, so a batch of 30 payments stays readable.
let lastSeq = -1;
let paidOutage = null; // the outage whose payments the payout panel lists
const queue = [];
function feedItem(f) {
  const li = document.createElement("li");
  li.className = f.type;
  const dot = document.createElement("span");
  dot.className = "dot";
  const name = document.createElement("b");
  name.textContent = f.name ?? "veri yok";
  const right = document.createElement("span");
  right.textContent = {
    order: "sipariş verdi",
    joined: "katıldı",
    paid: "telafi aldı",
    failed: "ödeme gitmedi",
  }[f.type] ?? f.type;
  li.append(dot, name, right);
  return li;
}
const isPayment = (f) => f.type === "paid" || f.type === "failed";
// The payout panel lists the latest payments by name only; the amount is shown once above.
function paidItem(f) {
  const li = feedItem(f);
  li.lastChild.textContent = f.type === "failed" ? "gitmedi" : "";
  return li;
}
function pushFeed(f) {
  const list = $("feed");
  list.querySelector(".empty")?.remove();
  list.prepend(feedItem(f));
  while (list.children.length > FEED_SIZE) list.lastChild.remove();
  if (isPayment(f) && paidOutage != null) {
    const paid = $("paidlist");
    paid.prepend(paidItem(f));
    while (paid.children.length > PAID_SIZE) paid.lastChild.remove();
  }
}
// Feed events carry no outage number. The current outage's payments are the newest ones, so its
// o.paid successful payments are the last o.paid "paid" events; failures among them are kept too.
// Anything older may belong to an earlier outage and is left out.
function paymentsOf(o, feed) {
  if (!o || !(o.paid > 0)) return [];
  const payments = feed.filter(isPayment);
  let seen = 0, start = 0;
  for (let i = payments.length - 1; i >= 0; i--) {
    if (payments[i].type === "paid" && ++seen === o.paid) { start = i; break; }
  }
  return payments.slice(start);
}
function renderFeed(state) {
  const feed = state?.feed ?? [];
  const list = $("feed");
  // A new outage (or none) starts the payout list empty. A lost connection changes nothing.
  if (state) {
    const id = currentOutage(state)?.id ?? null;
    if (id !== paidOutage) $("paidlist").replaceChildren();
    paidOutage = id;
  }
  if (lastSeq < 0) {
    // First load: show what is there without replaying it.
    list.replaceChildren(...feed.slice(-FEED_SIZE).reverse().map(feedItem));
    $("paidlist").replaceChildren(...paymentsOf(currentOutage(state), feed).slice(-PAID_SIZE).reverse().map(paidItem));
    if (!feed.length) list.innerHTML = `<li class="empty">${state ? "Henüz hareket yok" : "veri yok"}</li>`;
    if (state) lastSeq = feed.reduce((m, f) => Math.max(m, f.seq), 0);
    return;
  }
  // A restarted server counts seq from 1 again: start over instead of waiting for the old number.
  if (feed.length && feed.reduce((m, f) => Math.max(m, f.seq), 0) < lastSeq) {
    queue.length = 0;
    lastSeq = -1;
    $("paidlist").replaceChildren();
    return renderFeed(state);
  }
  for (const f of feed) if (f.seq > lastSeq) { queue.push(f); lastSeq = f.seq; }
}
setInterval(() => { if (queue.length) pushFeed(queue.shift()); }, DRIP_MS);

function render(state) {
  renderTop(state);
  renderGuarantee(state);
  renderOutage(state);
  renderFeed(state);
}

let lastOk = 0;
async function poll() {
  try {
    await pollOnce();
  } finally {
    setTimeout(poll, POLL_MS);
  }
}
async function pollOnce() {
  try {
    const res = await fetch(`/state?t=${Date.now()}`, { cache: "no-store", signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(`status ${res.status}`);
    render(await res.json());
    lastOk = Date.now();
  } catch {
    // A short gap keeps the last good picture; a long one says so instead of pretending.
    if (Date.now() - lastOk > STALE_MS) render(null);
  }
}
function tickClock() {
  const stale = lastOk && Date.now() - lastOk > STALE_MS;
  document.body.classList.toggle("stale", Boolean(stale));
  $("clock").textContent = stale ? `Bağlantı koptu · son veri ${new Date(lastOk).toLocaleTimeString("tr-TR")}` : new Date().toLocaleTimeString("tr-TR");
}

const demo = new URLSearchParams(location.search).get("demo");
if (demo !== null) {
  const { samples } = await import("./samples.js");
  render(demo in samples ? samples[demo] : null);
  $("clock").textContent = `örnek veri: ${demo}`;
} else {
  poll();
  setInterval(tickClock, 1000);
}
