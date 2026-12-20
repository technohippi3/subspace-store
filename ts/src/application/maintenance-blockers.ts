import { summary } from "./commitment-records.ts";
import type { State } from "./records.ts";
import { active } from "./sales.ts";

/** The offline prepared check and live maintenance must agree about work
 * that still requires the seller. Only a fresh observation can retire an arm. */
export function pendingWork(state: State, observed: boolean) {
  const blockers: {kind: string; id: string}[] = [];
  for (const order of state.orders) {
    if (active(state, order)) blockers.push({kind:"active_hold", id:order.id});
    if (order.status === "issuing") blockers.push({kind:"issuing_order", id:order.id});
  }
  for (const entry of state.entries) {
    if (state.closures.some(c => c.id === entry.id)) continue;
    if (observed && state.supersessions.some(s => s.entry === entry.id && s.active)) continue;
    const commitment = state.commitments.find(c => c.entry === entry.id);
    const settled = commitment && summary(commitment.observation).covered && entry.bindings.every(b =>
      state.orders.some(o => o.id === b.id && o.status === "fulfilled") &&
      state.fulfillments.some(f => f.oid === b.id && f.entry === entry.id) &&
      !state.incidents.some(i => i.oid === b.id && i.resolution === null));
    if (!settled) blockers.push({kind:state.arms.some(a => a.id === entry.id) ? "armed_entry" : "issuance_entry", id:entry.id});
  }
  for (const send of state.refundSends) {
    const fact = state.refundObservations.find(o => o.txid === send.txid);
    if (!fact || fact.seen === "absent") blockers.push({kind:"uncertain_refund_send", id:send.txid});
  }
  return blockers;
}
