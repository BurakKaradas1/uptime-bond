import { keccak256, toBytes } from "viem";

// Hall witness (#11): what a phone signs about its own order attempt during an outage.
// The server checks the same text, so a change here makes every earlier signature invalid.
// Plain ASCII on purpose, like the registration message. Chain and contract are in it, so a signature
// from a rehearsal (outages there also start at 1) is not valid on stage.
export const witnessMessage = ({ chainId, contract, outageId, orderId, ok }) =>
  `Kesinti Kefili tanik\nzincir ${chainId}\nkontrat ${String(contract).toLowerCase()}\nkesinti ${outageId}\nsiparis ${orderId}\n${ok ? "gecti" : "gecmedi"}`;

// The outage this phone should witness now, or null. The server says when its window is open
// (state.witness.open, whatever the vote stage is) and is null when the witness is turned off. Once per outage.
export function outageToWitness(state, doneKey) {
  const w = state?.witness;
  if (!w?.open || !Number.isInteger(w.outageId) || !Number.isInteger(w.chainId) || typeof w.contract !== "string") return null;
  return doneKey === witnessKey(w) ? null : w.outageId;
}
// The witness order's id is known before it is sent: the same inputs always give the same id. So the server can
// keep a phone's witness order off the stage even when the phone's result never arrives.
export function witnessOrderId({ chainId, contract, outageId, cafe }) {
  const h = keccak256(toBytes(`Kesinti Kefili tanik siparisi\n${chainId}\n${String(contract).toLowerCase()}\n${outageId}\n${cafe}`)).slice(2, 34);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export const witnessKey = (w) => `${w.chainId}:${String(w.contract).toLowerCase()}:${w.outageId}`;

/** What an order attempt proves: true (went through), false (did not), null (nothing to claim). */
export function orderOutcome({ status, accepted, error }) {
  if (error) return false; // no answer at all, or it took too long
  if (status >= 500) return false;
  // 2xx that is not the order system's echo (a Wi-Fi login page answering for it): the order system was never
  // reached, so there is nothing to claim either way.
  if (status >= 200 && status < 300) return accepted ? true : null;
  return null; // 4xx: the order system answered, so it runs; this attempt says nothing about an outage
}
