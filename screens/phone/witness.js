// Hall witness (#11): what a phone signs about its own order attempt during an outage.
// The server checks the same text, so a change here makes every earlier signature invalid.
// Plain ASCII on purpose, like the registration message.
export const witnessMessage = ({ outageId, orderId, ok }) =>
  `Kesinti Kefili tanik\nkesinti ${outageId}\nsiparis ${orderId}\n${ok ? "gecti" : "gecmedi"}`;

// The outage this phone should witness now, or null. Only while an outage is open, only when the
// server has the witness turned on (state.witness is null when it is off), once per outage.
export function outageToWitness(state, doneKey) {
  const o = state?.outage;
  if (!state?.witness || o?.status !== "open" || !Number.isInteger(o.id)) return null;
  return doneKey === witnessKey(state, o.id) ? null : o.id;
}
export const witnessKey = (state, outageId) => `${state?.env ?? "?"}:${outageId}`;
