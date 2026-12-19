// Hall witness box on the projector (#11): "X telefonun Y'sinde sipariş geçmedi".
// Evidence only: it never changes the decision or the payments. Hidden with fewer than 10 results.
export const MIN_RESULTS = 10;

// The last spoken word of a number (0–999 999), which decides the Turkish suffix.
const ONES = ["sıfır", "bir", "iki", "üç", "dört", "beş", "altı", "yedi", "sekiz", "dokuz"];
const TENS = ["", "on", "yirmi", "otuz", "kırk", "elli", "altmış", "yetmiş", "seksen", "doksan"];
function lastWord(n) {
  if (n === 0) return ONES[0];
  if (n % 10) return ONES[n % 10];
  if (n % 100) return TENS[(n % 100) / 10];
  if (n % 1000) return "yüz";
  return "bin";
}

/** "37" → "37'sinde", "40" → "40'ında", "3" → "3'ünde": possessive + locative, by vowel harmony. */
export function inSuffix(n) {
  const word = lastWord(n);
  const vowels = word.match(/[aeıioöuü]/g) ?? ["e"];
  const last = vowels.at(-1);
  const vowel = { a: "ı", ı: "ı", e: "i", i: "i", o: "u", u: "u", ö: "ü", ü: "ü" }[last];
  const end = "aıou".includes(last) ? "nda" : "nde";
  const buffer = /[aeıioöuü]$/.test(word) ? "s" : "";
  return `${n}'${buffer}${vowel}${end}`;
}

/** The box text, or null when the box stays hidden. */
export function witnessText(witness, outageId) {
  if (!witness || witness.outageId !== outageId) return null;
  const { total, failed } = witness;
  if (!Number.isInteger(total) || !Number.isInteger(failed) || total < MIN_RESULTS || failed < 0 || failed > total) return null;
  if (failed === 0) return `${total} telefonun hepsinde sipariş geçti`;
  return `${total} telefonun ${inSuffix(failed)} sipariş geçmedi`;
}
