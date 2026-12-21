/** Evidence for keeping a replacement paused while an already mined sale
 * awaits delivery. This cannot authorize a maintenance update or a send. */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson, Refused, requireCondition } from "./common.ts";
import type { RestoredDelivery } from "../../ts/src/application/restored-delivery.ts";
import type { RecoveryStatement } from "../../ts/src/application/reconciliation-records.ts";

type Row = Record<string, any>;
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const bound = (ok: unknown) => requireCondition(ok, "recovery-issuance-unbound");

/** This is a non-ready report. Only the replacement path may bind it to
 * an exact, paused recovery statement. Every other wait still refuses. */
export function solePendingProof(report: Row, expected?: string): boolean {
  if (report.ready !== false || !Array.isArray(report.paused) || report.paused.length !== 0 ||
      !Array.isArray(report.waiting) || report.waiting.length !== 1 || !report.batches) return false;
  const rows = Object.entries(report.batches as Record<string, Row>);
  const pending = rows.filter(([,b]) => b.verdict === "proving_pending");
  if (pending.length !== 1 || !rows.every(([,b]) => ["closed","reconciled","proving_pending"].includes(b.verdict))) return false;
  const [bid, item] = pending[0]!;
  return (expected === undefined || bid === expected) && item.state === "committed_local" &&
    typeof item.why === "string" && report.waiting[0] === `${bid}: ${item.why}`;
}

/** A prepared successor may coexist only with complete prior deliveries.
 * No issuing order or in-progress send is allowed on that path. */
export function armedEvidence(store: DatabaseSync, controller: DatabaseSync, status: Row, report: Row,
  maintenance: Row, last: Row, position: number, prepared: boolean) {
  const statement = last.statement as RecoveryStatement;
  const marker = status.application_recovery;
  const meta = store.prepare("select store,restored from store_meta where id=1").get();
  bound(status.paused === true && status.acknowledged === true && status.chain &&
    (prepared && statement.version === 3 ? solePendingProof(report, statement.prepared.bid) :
      report.ready === true && report.paused?.length === 0 && report.waiting?.length === 0) &&
    Number.isSafeInteger(position) && position > 0 && last.seq === position &&
    last.kind === "store_reconciliation" && (prepared ? statement.version === 2 || statement.version === 3 : statement.version === 1) &&
    last.proofHash === digest(statement) && meta?.restored === 0 && meta.store === statement.store &&
    (marker === null || (marker?.version === 2 && marker.required === false && report.store_reconciled === true)));
  const tip = { height: statement.tipHeight, hash: statement.tipHash };
  bound(same(tip, maintenance.chain) && maintenance.paused === true && maintenance.acknowledged === true);
  const lookup = store.prepare("select value from records where kind=? and key=?");
  const read = (kind: string, key: string) => JSON.parse(String(lookup.get(kind, key)?.value ?? "null"));
  const batch = controller.prepare("select * from batches where entry_key=?");
  const ids = new Set<string>(), members = new Set<string>(), issuing = new Set<string>();
  const deliveries: RestoredDelivery[] = [];
  const records = (kind: string) => store.prepare("select value from records where kind=?").all(kind)
    .map(row => JSON.parse(String(row.value)) as Row);
  const incidents = records("recovery_incident").filter(i => i.resolution === null);
  const superseded = new Set(records("supersession").map(row => row.entry));
  const byOrder = new Map(incidents.map(i => [i.oid, i]));
  const incidentFor = (oid: string) => byOrder.get(oid) ?? null;
  const open: Row[] = status.recovery_incidents.filter((i: Row) => i.resolution === null);
  bound(incidents.length === byOrder.size && open.length === byOrder.size &&
    new Set(open.map(i => i.oid)).size === open.length && open.every(i => same(i, incidentFor(i.oid))));
  const entries = new Map(statement.entries.map(e => [e.entry, e]));
  bound(entries.size === statement.entries.length);
  const blocked = maintenance.blockers as { kind: string; id: string }[];
  for (const { kind, id } of blocked) {
    if (kind === "issuing_order") continue;
    bound(kind === "armed_entry" && !ids.has(id));
    ids.add(id);
    const e = entries.get(id)!, o = e?.observation;
    const rows = batch.all(id), b = rows[0]!;
    const entry = read("issuance_entry", id), arm = read("entry_arm", id);
    const commitment = read("commitment", id), saved = commitment?.observation;
    const restored = e?.oids.some(oid => incidentFor(oid) !== null);
    bound(e?.mode === "observed" && e.delegate && o &&
      o.tipHash === tip.hash && o.tipHeight === tip.height && o.minedHeight !== null &&
      Number.isSafeInteger(o.minedHeight) && o.minedHeight >= 0 && o.minedHeight <= tip.height &&
      o.rootHeight === o.minedHeight && o.txid === e.walletTxid &&
      saved?.txid === o.txid && saved.minedHeight === o.minedHeight && saved.rootHeight === o.rootHeight &&
      rows.length === 1 && b.recovery_paused === 0 &&
      ((b.state === "mined" && report.batches?.[String(b.bid)]?.verdict === "reconciled") ||
       ((b.state === "final" || (restored && b.state === "fulfilled")) && report.batches?.[String(b.bid)]?.verdict === "closed")) &&
      b.root === e.root && b.space === e.space && b.txid === o.txid && b.delegate_in === e.delegate &&
      b.mined_height === o.minedHeight && b.intent === 1 && b.attempted === 1 &&
      entry?.root === e.root && arm?.root === e.root && arm.delegate === e.delegate &&
      !read("entry_closure", id) && e.oids.length > 0 && same(arm.oids, e.oids) &&
      same(entry.bindings.map((item: Row) => item.id), e.oids) &&
      same(JSON.parse(String(b.members)).sort(), [...e.oids].sort()));
    const recovered: RestoredDelivery = { entry:id, members:[] };
    if (restored) {
      const covered = (fact: Row) => Number.isSafeInteger(fact.tipHeight) && Number.isSafeInteger(fact.anchorHeight) &&
        fact.tipHeight - fact.minedHeight >= 150 && fact.anchorHeight <= fact.tipHeight && fact.anchorHeight - fact.minedHeight >= 144;
      bound(marker?.version === 2 && (b.state === "final" || b.state === "fulfilled") && !superseded.has(id) &&
        entry.id === id && arm.id === id && commitment.entry === id && covered(saved) && covered(o!));
    } else bound(!prepared);
    for (const item of entry.bindings) {
      const oid = item.id, order = read("sales_order", oid), incident = incidentFor(oid);
      bound(!members.has(oid) && order?.handle === item.handle && order.recipient === item.recipient);
      members.add(oid);
      if (!restored || order.status === "issuing") {
        bound(!prepared && order.status === "issuing" && !incident && !read("fulfillment",oid));
        issuing.add(oid);
        continue;
      }
      const fulfillment = read("fulfillment", oid), certificate = read("certificate", oid);
      bound(order.id === oid && order.status === "fulfilled" && fulfillment?.oid === oid && fulfillment.entry === id &&
        fulfillment.batchHeight === o!.minedHeight &&
        (fulfillment.relayRoot === e.root ? fulfillment.relayHeight === fulfillment.batchHeight : fulfillment.relayHeight > fulfillment.batchHeight) &&
        tip.height - fulfillment.relayHeight >= 150 && o!.anchorHeight !== null && o!.anchorHeight - fulfillment.relayHeight >= 144 &&
        certificate?.oid === oid && certificate.entry === id &&
        (!incident || (incident.entry === id && same(incident.reasons, ["application_restored"]) &&
          certificate.valid === false && certificate.blockedThrough >= incident.revision)));
      const { batchHeight, relayHeight, relayRoot } = fulfillment;
      recovered.members.push({oid, batchHeight, relayHeight, relayRoot, digest:digest({fulfillment, certificate, incident})});
    }
    if (restored) deliveries.push(recovered);
  }
  // Never accept a subset of the store's issuing orders, even if a caller
  // omits both an entry and all its members from a purported blocker list.
  for (const row of store.prepare("select key,value from records where kind='sales_order'").iterate()) {
    if (JSON.parse(String(row.value)).status === "issuing") bound(issuing.has(String(row.key)));
  }
  const orders = blocked.filter(row => row.kind === "issuing_order").map(row => row.id);
  bound(ids.size > 0 && same(orders.sort(), [...issuing].sort()));
  deliveries.sort((a,b) => a.entry.localeCompare(b.entry));
  return { position, proof: last.proofHash, tip, blockers: digest(blocked),
    ...(deliveries.length && { deliveryHash:digest({proof:last.proofHash, deliveries}), deliveryOnly:issuing.size === 0 }),
    marked: marker?.version === 2 && marker.controllerSequence === position && marker.proofHash === last.proofHash };
}

export function issuanceEvidence(store: DatabaseSync, controller: DatabaseSync, status: Row, report: Row,
  maintenance: Row, last: Row, position: number) {
  return armedEvidence(store, controller, status, report, maintenance, last, position, false);
}

export function deliveryBound(result: Row, live: Row, evidence: Row) {
  if (result.restored_delivery_hash === undefined) return evidence.deliveryHash === undefined;
  return typeof result.restored_delivery_hash === "string" && /^[0-9a-f]{64}$/.test(result.restored_delivery_hash) &&
    evidence.deliveryHash === result.restored_delivery_hash && live.ready === false && live.blockers.length > 0 &&
    evidence.blockers === digest(live.blockers);
}

// A normal paused store can have an armed entry long after the recovery
// statement ceased to be current. Only that optional proof may be absent.
export function statusIssuance(...args: Parameters<typeof issuanceEvidence>) {
  try {
    return issuanceEvidence(...args);
  } catch (error) {
    if (error instanceof Refused && error.code === "recovery-issuance-unbound") return undefined;
    throw error;
  }
}

export function requirePausedIssuance(result: Row, live: Row, minimumReview: number, controller: Row): void {
  const evidence = controller.issuance;
  requireCondition(result.ready === true && result.acknowledged === true && result.sales_paused === true &&
    Number.isSafeInteger(result.controller_sequence) && result.controller_sequence > 0 &&
    typeof result.proof_hash === "string" && /^[0-9a-f]{64}$/.test(result.proof_hash) &&
    live.paused === true && live.ready === false && live.acknowledged === true && live.chain &&
    live.reviewCount >= minimumReview && live.blockers.length > 0 &&
    controller.ready === true && controller.acknowledged === true && controller.waitingSellerSetup === false &&
    evidence?.position === result.controller_sequence && evidence.proof === result.proof_hash &&
    (result.mode === "maintain" || (result.mode === "reconcile" && evidence.marked === true)) &&
    same(live.chain, evidence.tip) && digest(live.blockers) === evidence.blockers && deliveryBound(result, live, evidence),
    "recovery-issuance-unbound");
}
