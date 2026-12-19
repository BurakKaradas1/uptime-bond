// Outage report page: shows the report and checks that the file matches the fingerprint on chain.
// Open with ?env=rehearsal&outage=1&part=1 (file under config.reports), or ?src=<report json url> on this site
// or the reports site only: any other address, and anything but http(s), is refused.
// No libraries: SHA-256 comes from the browser, the chain is read with one plain eth_call.

const REPORT_HASH_SELECTOR = "0xbf2ebb17"; // reportHash(address,uint256,uint8)
const EVENT_NAMES = {
  OutageOpened: "Kesinti açıldı",
  VoteCast: "Gözcü oyu",
  OutageDecided: "Karar",
  OutageExpired: "Süre doldu, ödemesiz kapandı",
  WatcherSlashed: "Gözcü cezası",
  Paid: "Ödendi",
  PaymentFailed: "Ödeme başarısız",
  RecoveryConfirmed: "Düzeldi",
};

const $ = (id) => document.getElementById(id);
const time = (ms) => new Date(ms).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 8)}…${a.slice(-4)}` : a ?? "");
const mon = (wei) => `${(Number(BigInt(wei)) / 1e18).toLocaleString("tr-TR", { maximumFractionDigits: 6 })} MON`;

function verdict(state, text, detail = "") {
  const el = $("verdict");
  el.dataset.state = state;
  el.textContent = text;
  if (detail) {
    const small = document.createElement("small");
    small.textContent = detail;
    el.append(small);
  }
}

function row(tbody, cells) {
  const tr = document.createElement("tr");
  for (const cell of cells) {
    const td = document.createElement("td");
    if (cell instanceof Node) td.append(cell);
    else td.textContent = cell;
    tr.append(td);
  }
  tbody.append(tr);
}

function link(href, text) {
  const a = document.createElement("a");
  a.href = href;
  a.textContent = text;
  a.target = "_blank";
  a.rel = "noopener";
  return a;
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return "0x" + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function readOnchain(config, report) {
  const word = (n) => BigInt(n).toString(16).padStart(64, "0");
  const bond = report.uptimeBond.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_call",
    params: [{ to: config.reportLog, data: REPORT_HASH_SELECTOR + bond + word(report.outageId) + word(report.part) }, "latest"],
  });
  // The public RPC often answers 429 in a crowded hall: try the next one in the list.
  for (const rpc of [].concat(config.rpc)) {
    try {
      const res = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body });
      if (!res.ok) continue;
      const { result, error } = await res.json();
      if (!error && typeof result === "string" && /^0x[0-9a-fA-F]{64}$/.test(result)) return result.toLowerCase();
    } catch {
      // next RPC
    }
  }
  throw new Error("rpc");
}

function detail(e) {
  switch (e.type) {
    case "OutageOpened": return `${e.customerCount} kayıtlı kişi`;
    case "VoteCast": return `${short(e.watcher)}: ${e.isDown ? "çöktü" : "çalışıyor"}`;
    case "OutageDecided": return e.isDown ? `Çöktü, kişi başı ${mon(e.amountEach)}` : "Çalışıyor, ödeme yok";
    case "WatcherSlashed": return `${short(e.watcher)}: ${mon(e.amount)}`;
    case "Paid":
    case "PaymentFailed": return `${e.customer}: ${mon(e.amount)}`;
    default: return "";
  }
}

function render(report, config) {
  $("title").textContent = `Kesinti ${report.outageId}, ${report.part}. parça`;
  $("window").textContent =
    `${time(report.window.from)} – ${time(report.window.to)} arası · ${report.env === "stage" ? "sahne" : "prova"}`;
  $("note").textContent = report.note ?? "";
  if (report.part === 2 && typeof report.recovered === "boolean") {
    const r = $("recovery");
    r.dataset.recovered = String(report.recovered);
    r.textContent = report.recovered ? "Servis bu sürede düzeldi." : "Servis bu parçanın sonunda hâlâ düzelmemişti.";
    r.hidden = false;
  }

  const wBody = $("watchers").querySelector("tbody");
  if (report.watchers?.length) {
    for (const w of report.watchers) {
      const gaps = w.gaps.length
        ? w.gaps.map((g) => `${time(g.from)}–${time(g.to)}`).join(", ")
        : "yok";
      const gapCell = document.createElement("span");
      gapCell.textContent = gaps;
      if (w.gaps.length) gapCell.className = "gap";
      row(wBody, [short(w.watcher), String(w.checks), String(w.failed), gapCell]);
    }
  } else {
    row(wBody, ["kayıt yok", "", "", ""]);
  }
  $("rejected").textContent = report.rejectedBatches
    ? `Bozuk, imzası tutmayan veya gözcüye ait olmayan ${report.rejectedBatches} kayıt dışarıda bırakıldı.`
    : "";
  $("watchers").hidden = false;

  const cBody = $("chain").querySelector("tbody");
  if (report.chain?.length) {
    for (const e of report.chain) {
      row(cBody, [time(e.at), EVENT_NAMES[e.type] ?? e.type, detail(e), link(`${config.explorer}/tx/${e.tx}`, short(e.tx))]);
    }
  } else {
    row(cBody, ["", "kayıt yok", "", ""]);
  }
  $("chain").hidden = false;

  if (report.company) {
    const body = $("company").querySelector("tbody");
    for (const l of report.company.log) row(body, [time(l.at), l.text]);
    if (!report.company.log.length) row(body, ["", "kayıt yok"]);
    $("company").hidden = false;
  }
}

/** The report address, or null. Only http(s) on this site or the configured reports site. */
function reportUrl(params, config) {
  const reportsBase = new URL(config.reports, location.href);
  let raw = params.get("src");
  if (raw === null) {
    const env = params.get("env") ?? "stage";
    const outage = params.get("outage");
    const part = params.get("part");
    if (!["rehearsal", "stage"].includes(env) || !/^[1-9][0-9]{0,8}$/.test(outage ?? "") || !/^[12]$/.test(part ?? "")) return null;
    raw = `${env}/outage-${outage}-part-${part}.json`;
    return new URL(raw, reportsBase);
  }
  let url;
  try {
    url = new URL(raw, location.href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.origin !== location.origin && url.origin !== reportsBase.origin) return null;
  return url;
}

/** The env a contract address belongs to, from config.bonds, or null when it is not one of ours. */
function envOf(config, address) {
  for (const [env, bond] of Object.entries(config.bonds ?? {})) {
    if (bond && String(address).toLowerCase() === bond.toLowerCase()) return env;
  }
  return null;
}

async function main() {
  const params = new URLSearchParams(location.search);
  const config = await (await fetch(`config.json?t=${Date.now()}`, { cache: "no-store" })).json();
  const url = reportUrl(params, config);
  if (!url) return verdict("bad", "Geçersiz rapor adresi", "Yalnız bu sitedeki raporlar açılabilir.");
  const src = url.href;
  $("raw").href = src;

  let buffer;
  try {
    const res = await fetch(src, { cache: "no-store" });
    if (!res.ok) throw new Error(res.status);
    buffer = await res.arrayBuffer();
  } catch {
    return verdict("bad", "Rapor bulunamadı", src);
  }

  const hash = await sha256Hex(buffer);
  $("hash").textContent = hash;
  let report;
  try {
    report = JSON.parse(new TextDecoder().decode(buffer));
    render(report, config);
  } catch {
    return verdict("bad", "Rapor okunamadı", "Dosya geçerli bir rapor değil.");
  }

  // Opened by number: the file must be the one the address asks for, not another valid report.
  if (params.get("src") === null) {
    const asked = { env: params.get("env") ?? "stage", outageId: Number(params.get("outage")), part: Number(params.get("part")) };
    if (report.env !== asked.env || report.outageId !== asked.outageId || report.part !== asked.part) {
      return verdict("bad", "Yanlış rapor", "Dosya, adreste istenen kesintiye veya parçaya ait değil.");
    }
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(report.uptimeBond ?? "")) return verdict("bad", "Rapor okunamadı", "Dosyada kontrat adresi yok.");
  const env = envOf(config, report.uptimeBond);
  if (!env) return verdict("bad", "Bilinmeyen kontrat", "Bu rapor bizim prova veya sahne kontratımıza ait değil.");
  if (env !== report.env) return verdict("bad", "Değiştirilmiş", "Dosyadaki ortam, kontratın ortamıyla uyuşmuyor.");
  if (!config.reportLog) return verdict("wait", "Zincir adresi yok", "Parmak izi karşılaştırılamadı: ReportLog adresi ayarlanmamış.");
  let onchain;
  try {
    onchain = await readOnchain(config, report);
  } catch {
    return verdict("wait", "Zincire ulaşılamadı", "Parmak izi şu an karşılaştırılamadı, sayfayı yenileyin.");
  }
  $("onchain").textContent = onchain;
  if (/^0x0{64}$/.test(onchain)) return verdict("wait", "Zincirde parmak izi yok", "Bu parça henüz yayımlanmamış.");
  if (onchain === hash) return verdict("ok", "Doğrulandı", "Dosya, zincire yazılan parmak iziyle birebir aynı.");
  return verdict("bad", "Değiştirilmiş", "Dosya, zincire yazılan parmak iziyle uyuşmuyor.");
}

main().catch(() => verdict("bad", "Rapor açılamadı"));
