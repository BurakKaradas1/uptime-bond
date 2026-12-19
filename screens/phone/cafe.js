// Pure helpers for the phone screen: the cafe's sign and what the phone should say right now.

const ICONS = { Fincan: "☕", Çaydanlık: "🫖", Kahve: "☕", Cezve: "☕", Kurabiye: "🍪", Demlik: "🫖", Tepsi: "🍰", Bardak: "🥛", Simit: "🥯", Kaşık: "🥄", Lokum: "🍬" };

// The same name always gives the same color and icon, so a reopened page looks the same.
export function cafeLook(name = "") {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  const hue = h % 360;
  const word = name.split(" ")[1] ?? "";
  return { icon: ICONS[word] ?? "☕", color: `hsl(${hue} 55% 28%)`, light: `hsl(${hue} 60% 92%)` };
}

// What the phone shows, from GET /state and GET /me (SPEC.md).
// Returns one of: calm, down, voting, paying, paid, excluded, recovered.
// A payment, once it came, stays on screen as its own card whatever the mode is.
// allPaidMs: how long the server has said everyone is paid. /me is read less often than /state,
// so a phone waits a few seconds for its own payment before saying it was not on the list.
export function phoneMode(state, me, allPaidMs = 0) {
  const o = state?.outage;
  if (o?.status === "down") {
    if (me?.payment) return "paid";
    if (!me?.onchain) return "excluded";
    // Everyone on the list is paid and this phone still is not: it joined after the outage began.
    if (o.customers != null && o.paid != null && o.paid >= o.customers && allPaidMs > 8000) return "excluded";
    return "paying";
  }
  if (o?.status === "open") return me?.onchain ? "voting" : "excluded";
  if (state?.service === "down") return "down";
  if (o?.status === "recovered" && state?.service === "up") return "recovered";
  return "calm";
}

export const shortHash = (hash) => (hash ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : "");
