// Stores registered phones on disk. No IP address, device or personal data is saved.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const FIRST = ["Mavi", "Neşeli", "Köpüklü", "Sıcak", "Turuncu", "Sakin", "Parlak", "Küçük", "Yeşil", "Tatlı", "Uykusuz", "Çalışkan", "Beyaz", "Kıvrak", "Meraklı"];
const SECOND = ["Fincan", "Çaydanlık", "Kahve", "Cezve", "Kurabiye", "Demlik", "Tepsi", "Bardak", "Simit", "Kaşık", "Lokum"];

// The number is unique, so the whole name is unique too.
export const cafeName = (n) => `${FIRST[(n - 1) % FIRST.length]} ${SECOND[(n - 1) % SECOND.length]} ${n}`;

export function openRegistry(file, capacity) {
  let customers = [];
  let contract; // the contract that the "onchain" values belong to
  try {
    ({ customers, contract } = JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    // Only a missing file means "start empty". A damaged file must not be overwritten.
    if (error.code !== "ENOENT") throw error;
  }
  let byAddress = new Map(customers.map((c) => [c.address, c]));

  // The file is written first: memory never claims something that a restart would forget.
  const save = (next) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ contract, customers: next }, null, 2));
    renameSync(`${file}.tmp`, file);
    customers = next;
    byAddress = new Map(next.map((c) => [c.address, c]));
  };

  return {
    capacity,
    count: () => customers.length,
    /** { address: cafeName } of everyone, for the outage report. */
    names: () => Object.fromEntries(customers.map((c) => [c.address, c.name])),
    find: (address) => byAddress.get(address.toLowerCase()),
    add(address) {
      const key = address.toLowerCase();
      const existing = byAddress.get(key);
      if (existing) return existing;
      if (customers.length >= capacity) return null;
      const customer = { address: key, name: cafeName(customers.length + 1), onchain: false, registeredAt: new Date().toISOString() };
      save([...customers, customer]);
      return customer;
    },
    /** Call once at start. With a new contract everyone has to be written again. */
    useContract(key) {
      if (contract === key) return;
      contract = key;
      save(customers.map((c) => ({ ...c, onchain: false })));
    },
    waiting: () => customers.filter((c) => !c.onchain).map((c) => c.address),
    markOnchain(addresses) {
      if (addresses.length === 0) return;
      const done = new Set(addresses.map((a) => a.toLowerCase()));
      save(customers.map((c) => (done.has(c.address) ? { ...c, onchain: true } : c)));
    },
  };
}
