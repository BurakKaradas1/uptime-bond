// Projector screen. Reads GET /state from the same server every 2 seconds (SPEC.md).
// Missing values are shown as "veri yok", never filled with made-up numbers.
// ?demo=<name> shows a sample state from samples.js for design checks.
import { witnessText } from "./witness.js";

const EXPLORER_TX = "https://testnet.monadvision.com/tx/";
const POLL_MS = 2000;
const STALE_MS = 6000;
const FEED_SIZE = 14;
const DRIP_MS = 160; // paid names that arrive in one batch are shown one after another

const $ = (id) => document.getElementById(id);
const short = (hash) => (hash ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : "");
const seconds = (ms) => `${(ms / 1000).toLocaleString("tr-TR", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} sn`;
const time = (unix) => new Date(unix).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });

function setText(id, value, { missing = "veri yok" } = {}) {
  const el = $(id);
  const has = value !== null && value !== undefined && value !== "";
  el.textContent = has ? value : missing;
  el.classList.toggle("nodata", !has && missing === "veri yok");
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
  if (o?.status === "open") return ["voting", "Gözcüler oy veriyor", "Üç gözcüden ikisi aynı şeyi derse karar zincirde çıkar."];
  if (o?.status === "down") {
    if (o.customers === 0) return ["down", "Kesinti onaylandı", "Kayıtlı kafe yoktu, ödeme yapılmadı."];
    const { noFunds, done, missed } = payoutOf(o);
    if (noFunds) return ["down", "Kesinti onaylandı, teminat kalmadı", "Ödenecek para yoktu, kimseye ödeme yapılmadı."];
    if (done && missed > 0) return ["paid", `Ödeme tamamlandı, ${missed} kafeye gitmedi`, "Gitmeyen ödemelerin tutarı müşteri havuzuna döndü."];
    if (done) return ["paid", "Herkese ödendi", "Parayı hizmeti çöken firmanın teminatı ödedi."];
    return ["paying", "Kesinti onaylandı, ödeme yapılıyor", "Teminattan her kafeye otomatik ödeme gidiyor."];
  }
  if (state.service === "down") return ["down", "Sipariş sistemi çöktü", "Gözcüler test siparişiyle kontrol ediyor."];
  if (o?.status === "recovered" && state.service === "up") return ["up", "Servis düzeldi", "Gözcüler düzeldiğini zincirde onayladı."];
  if (o?.status === "rejected") return ["up", "Kesinti onaylanmadı", "Gözcülerin çoğu servisin çalıştığını gördü."];
  if (o?.status === "expired") return ["up", "Karar çıkmadı", "60 saniyede karar çıkmadı, kesinti ödemesiz kapandı."];
  if (state.service === "up") return ["up", "Sipariş sistemi çalışıyor", "Telefonundan sipariş ver, perdede görünsün."];
  return ["unknown", "Servis durumu bilinmiyor", ""];
}

function renderTop(state) {
  const service = state?.service ?? "unknown";
  document.body.dataset.service = service;
  $("service-text").textContent = { up: "Çalışıyor", down: "Çöktü", unknown: "veri yok" }[service] ?? "veri yok";
  $("env").hidden = state?.env !== "rehearsal";
  const [phase, headline, subline] = phaseOf(state);
  document.body.dataset.phase = phase;
  $("headline").textContent = headline;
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
    li.querySelector(".tx").textContent = short(vote?.tx);
  });

  // Hall witness box: hidden when it is off, for another outage, or with fewer than 10 results.
  const witness = o ? witnessText(state?.witness, o.id) : null;
  $("witness").hidden = !witness;
  $("witness-text").textContent = witness ?? "";

  const paying = o && (o.status === "down" || o.status === "recovered");
  const facts = paying ? payoutOf(o) : { noFunds: false, done: false };
  const dash = state ? "—" : null; // offline: "veri yok", not an empty dash
  if (paying && o.paid != null && o.customers != null) {
    setText("paid", `${o.paid} / ${o.customers}`);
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
  $("lasttx").textContent = lastTx ? `Son işlem ${short(lastTx)} · ${new URL(EXPLORER_TX).host}` : "";
}

// Feed: new events are queued and shown one by one, so a batch of 30 payments stays readable.
let lastSeq = -1;
const queue = [];
function feedItem(f) {
  const li = document.createElement("li");
  li.className = f.type;
  const name = document.createElement("b");
  name.textContent = f.name ?? "veri yok";
  const right = document.createElement("span");
  right.textContent = {
    order: "sipariş verdi",
    joined: "katıldı",
    paid: f.amount ? `+${f.amount} MON` : "ödendi",
    failed: "ödeme gitmedi",
  }[f.type] ?? f.type;
  li.append(name, right);
  return li;
}
function pushFeed(f) {
  const list = $("feed");
  list.querySelector(".empty")?.remove();
  list.prepend(feedItem(f));
  while (list.children.length > FEED_SIZE) list.lastChild.remove();
}
function renderFeed(state) {
  const feed = state?.feed ?? [];
  const list = $("feed");
  if (lastSeq < 0) {
    // First load: show what is there without replaying it.
    list.replaceChildren(...feed.slice(-FEED_SIZE).reverse().map(feedItem));
    if (!feed.length) list.innerHTML = `<li class="empty">${state ? "Henüz hareket yok" : "veri yok"}</li>`;
    if (state) lastSeq = feed.reduce((m, f) => Math.max(m, f.seq), 0);
    return;
  }
  // A restarted server counts seq from 1 again: start over instead of waiting for the old number.
  if (feed.length && feed.reduce((m, f) => Math.max(m, f.seq), 0) < lastSeq) {
    queue.length = 0;
    lastSeq = -1;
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
