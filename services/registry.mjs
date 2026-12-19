// Stores registered phones on disk. No IP address, device or personal data is saved.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const FIRST = ["Mavi", "Neşeli", "Köpüklü", "Sıcak", "Turuncu", "Sakin", "Parlak", "Küçük", "Yeşil", "Tatlı", "Uykusuz", "Çalışkan", "Beyaz", "Kıvrak", "Meraklı"];
const SECOND = ["Fincan", "Çaydanlık", "Kahve", "Cezve", "Kurabiye", "Demlik", "Tepsi", "Bardak", "Simit", "Kaşık", "Lokum"];

// The number is unique, so the whole name is unique too.
export const cafeName = (n) => `${FIRST[(n - 1) % FIRST.length]} ${SECOND[(n - 1) % SECOND.length]} ${n}`;

export function openRegistry(file, capacity) {
  let customers = [];
  try {
    customers = JSON.parse(readFileSync(file, "utf8")).customers;
  } catch (error) {
    // Only a missing file means "start empty". A damaged file must not be overwritten.
    if (error.code !== "ENOENT") throw error;
  }
  const byAddress = new Map(customers.map((c) => [c.address, c]));

  const save = (next) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ customers: next }, null, 2));
    renameSync(`${file}.tmp`, file);
  };

  return {
    capacity,
    count: () => customers.length,
    find: (address) => byAddress.get(address.toLowerCase()),
    add(address) {
      const key = address.toLowerCase();
      const existing = byAddress.get(key);
      if (existing) return existing;
      if (customers.length >= capacity) return null;
      const customer = { address: key, name: cafeName(customers.length + 1), onchain: false, registeredAt: new Date().toISOString() };
      const next = [...customers, customer];
      save(next);
      customers = next;
      byAddress.set(key, customer);
      return customer;
    },
  };
}
