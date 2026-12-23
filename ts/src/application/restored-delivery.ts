import { basisCovered } from "./certificate-records.ts";
import { summary } from "./commitment-records.ts";
import { fail, type State } from "./records.ts";
import { proofHash, type RecoveryInventory, type RecoveryStatement } from "./reconciliation-records.ts";

/** These facts are specific to an attended replacement. They do not
 * remove blockers from seller maintenance or restore certificate validity. */
export interface RestoredDelivery {
  entry: string;
  members: { oid: string; batchHeight: number; relayHeight: number; relayRoot: string; digest: string }[];
}

export function restoredDeliveries(state: State): RestoredDelivery[] {
  const orders = new Map(state.orders.map(o => [o.id, o]));
  const first = new Map(state.fulfillments.map(f => [f.oid, f]));
  const certificates = new Map(state.certificates.map(c => [c.oid, c]));
  const open = new Map(state.incidents.filter(i => i.resolution === null).map(i => [i.oid, i]));
  const closed = new Set(state.closures.map(c => c.id));
  const superseded = new Set(state.supersessions.map(s => s.entry));
  const armed = new Set(state.arms.map(a => a.id));
  const commitments = new Map(state.commitments.map(c => [c.entry, c]));
  const deliveries: RestoredDelivery[] = [];
  for (const {id, bindings} of state.entries) {
    if (!bindings.some(m => open.has(m.id)) || closed.has(id) || superseded.has(id) || !armed.has(id)) continue;
    const saved = commitments.get(id);
    if (!saved || !summary(saved.observation).covered) continue;
    const members: RestoredDelivery["members"] = [];
    let issuing = 0;
    for (const {id:oid} of bindings) {
      const fulfillment = first.get(oid), certificate = certificates.get(oid), incident = open.get(oid) ?? null;
      if (orders.get(oid)?.status === "issuing" && !incident && !fulfillment) { issuing++; continue; }
      if (orders.get(oid)?.status !== "fulfilled" || fulfillment?.entry !== id || certificate?.entry !== id ||
          fulfillment.batchHeight !== saved.observation.minedHeight ||
          (incident && (incident.entry !== id || incident.reasons.length !== 1 || incident.reasons[0] !== "application_restored" ||
            certificate.valid || certificate.blockedThrough < incident.revision))) break;
      const { batchHeight, relayHeight, relayRoot } = fulfillment;
      members.push({ oid, batchHeight, relayHeight, relayRoot, digest:proofHash({fulfillment, certificate, incident}) });
    }
    if (members.length && members.length + issuing === bindings.length) deliveries.push({entry:id, members});
  }
  return deliveries.sort((a,b) => a.entry.localeCompare(b.entry));
}

export function relayCommitments(delivery: RestoredDelivery) {
  const roots = new Map<string, number>();
  for (const { relayRoot, relayHeight } of delivery.members) {
    if (roots.has(relayRoot) && roots.get(relayRoot) !== relayHeight) fail("contradictory relay heights");
    roots.set(relayRoot, relayHeight);
  }
  return roots;
}

export function checkDeliveryFacts(input: RecoveryInventory, statement: RecoveryStatement) {
  const deliveries = input.restoredDeliveries;
  if (deliveries === undefined && statement.version === 1) return;
  if (!Array.isArray(deliveries)) fail("missing restored delivery inventory");
  const entries = new Map(statement.entries.map(e => [e.entry, e]));
  const status = new Map(input.orders.map(o => [o.id, o.status]));
  const open = new Set(input.openIncidents);
  const seen = new Set<string>();
  for (const {entry, members} of deliveries) {
    const e = entries.get(entry), fact = e?.observation;
    const fulfilled = e?.oids.filter(oid => status.get(oid) === "fulfilled");
    const delivered = new Set(fulfilled);
    if (!e || !fulfilled || e.mode !== "observed" || !e.delegate || !fact || !summary(fact).covered ||
        seen.has(entry) || !members.length || fulfilled.length !== members.length ||
        !members.some(m => open.has(m.oid)) ||
        e.oids.some(oid => !delivered.has(oid) && (statement.version === 2 || open.has(oid) ||
          status.get(oid) !== "issuing")) ||
        members.some((m,i) => fulfilled[i] !== m.oid || m.batchHeight !== fact.minedHeight ||
          !basisCovered(m.relayRoot, m.relayHeight, e.root, fact)))
      fail("restored delivery is not covered at the reconciliation tip");
    seen.add(entry);
  }
}

export function deliveryReceipt(input: Required<RecoveryInventory>, proof: string) {
  const deliveries = input.restoredDeliveries;
  return deliveries.length ? {restored_delivery_hash:proofHash({proof, deliveries})} : {};
}
