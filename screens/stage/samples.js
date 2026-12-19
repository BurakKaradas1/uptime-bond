// Sample /state answers from SPEC.md, one per screen state. Used only with ?demo=<name>.
// These are for design checks; the live screen never shows them.
const now = Date.now();
const tx = (n) => `0x${String(n).repeat(64).slice(0, 64)}`;
const names = ["Mavi Fincan 1", "Neşeli Çaydanlık 2", "Köpüklü Kahve 3", "Sıcak Cezve 4", "Turuncu Kurabiye 5", "Sakin Demlik 6", "Parlak Tepsi 7", "Küçük Bardak 8", "Yeşil Simit 9", "Tatlı Kaşık 10", "Uykusuz Lokum 11", "Çalışkan Fincan 12"];

const base = {
  env: "stage",
  service: "up",
  bond: { amount: "3.0", lockUntil: Math.floor(now / 1000) + 6 * 3600 },
  registered: { count: 47, onchain: 45, capacity: 150 },
  outage: null,
  feed: names.slice(0, 6).map((name, i) => ({ seq: i + 1, type: "order", name, amount: null, tx: null, at: now - (6 - i) * 9000 })),
};

const votes = [
  { watcher: 1, isDown: true, tx: tx(1) },
  { watcher: 3, isDown: true, tx: tx(3) },
];
const paidFeed = names.map((name, i) => ({ seq: 20 + i, type: "paid", name, amount: "0.01", tx: tx((i % 9) + 1), at: now - 400 + i * 30 }));

export const samples = {
  up: base,
  outage: { ...base, service: "down", feed: [...base.feed, { seq: 7, type: "order", name: "Meraklı Kaşık 13", amount: null, tx: null, at: now - 1500 }] },
  voting: {
    ...base,
    service: "down",
    outage: { id: 1, status: "open", votes: votes.slice(0, 1), customers: 45, paid: 0, amountEach: "0.01", detectMs: null, payoutMs: null },
    witness: { outageId: 1, total: 31, failed: 29 },
  },
  paying: {
    ...base,
    service: "down",
    outage: { id: 1, status: "down", votes, customers: 45, paid: 30, amountEach: "0.01", detectMs: 3200, payoutMs: null },
    witness: { outageId: 1, total: 40, failed: 37 },
    feed: [...base.feed, ...paidFeed],
  },
  paid: {
    ...base,
    service: "down",
    outage: { id: 1, status: "down", votes, customers: 45, paid: 45, amountEach: "0.01", detectMs: 3200, payoutMs: 1840 },
    feed: [...base.feed, ...paidFeed],
  },
  recovered: {
    ...base,
    service: "up",
    outage: { id: 1, status: "recovered", votes, customers: 45, paid: 45, amountEach: "0.01", detectMs: 3200, payoutMs: 1840 },
    feed: [...paidFeed.slice(-6), ...base.feed.slice(0, 3).map((f, i) => ({ ...f, seq: 40 + i, at: now - 2000 + i * 500 }))],
  },
  rejected: {
    ...base,
    outage: { id: 2, status: "rejected", votes: [{ watcher: 2, isDown: true, tx: tx(2) }, { watcher: 1, isDown: false, tx: tx(4) }, { watcher: 3, isDown: false, tx: tx(5) }], customers: 45, paid: 0, amountEach: "0.01", detectMs: null, payoutMs: null },
  },
  // One payment failed and is not retried: the payout is over at 44 / 45.
  partial: {
    ...base,
    service: "down",
    outage: { id: 1, status: "down", votes, customers: 45, paid: 44, amountEach: "0.01", detectMs: 3200, payoutMs: 1910 },
    feed: [...base.feed, ...paidFeed, { seq: 40, type: "failed", name: "Meraklı Kaşık 13", amount: "0.01", tx: null, at: now }],
  },
  // Bond and customer pool were empty at the decision: amountEach is 0 and nothing is paid.
  nofunds: {
    ...base,
    bond: { amount: "0.0", lockUntil: Math.floor(now / 1000) + 3600 },
    service: "down",
    outage: { id: 3, status: "down", votes, customers: 45, paid: 0, amountEach: "0", detectMs: 3100, payoutMs: null },
  },
  // The service fell again after a recovered outage; no vote yet for the new one.
  second: {
    ...base,
    service: "down",
    outage: { id: 1, status: "recovered", votes, customers: 45, paid: 45, amountEach: "0.01", detectMs: 3200, payoutMs: 1840 },
  },
  nodata: {
    env: null,
    service: "unknown",
    bond: null,
    registered: null,
    outage: null,
    feed: [],
  },
  offline: null, // the server cannot be reached
};
