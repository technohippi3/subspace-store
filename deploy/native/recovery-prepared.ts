/** Installed recovery may acknowledge custody of one prepared commitment.
 * It must never turn zero store blockers into permission to resume or update. */
import { armedEvidence, deliveryBound, solePendingProof } from "./recovery-issuance.ts";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { canonicalJson, Refused, requireCondition } from "./common.ts";
import type { RecoveryStatement } from "../../ts/src/application/reconciliation-records.ts";

type Row = Record<string, any>;
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const digest = (v: unknown) => createHash("sha256").update(canonicalJson(v)).digest("hex");
const requireBound = (ok: unknown) => requireCondition(ok, "recovery-prepared-unbound");

export function pendingBatches(db: DatabaseSync) {
  return db.prepare("select * from batches where state in ('committed_local','proved','checkpointed')").all();
}

function preparedEvidence(store: DatabaseSync, controller: DatabaseSync, status: Row, report: Row,
    maintenance: Row, last: Row, position: number, memberDigest: (members: {name:string;recipient_spk:string;oid:string;status:"converted"|"cancelled"}[]) => string) {
  const s = last.statement as RecoveryStatement;
  if (last.kind !== "store_reconciliation" || (s?.version !== 2 && s?.version !== 3) || !same(maintenance.chain, {height:s.tipHeight,hash:s.tipHash}))
    return undefined;
  const p = s.prepared, marker = status.application_recovery;
  const proving = s.version === 3;
  const meta = store.prepare("select store,restored from store_meta where id=1").get();
  const batches = pendingBatches(controller), b = batches[0]!;
  const blocked = maintenance.blockers.length !== 0;
  const deliveries = blocked ? armedEvidence(store,controller,status,report,maintenance,last,position,true) : undefined;
  requireBound(status.paused === true && status.acknowledged === true && status.chain &&
    maintenance.paused === true && maintenance.acknowledged === true && maintenance.ready === !blocked &&
    (!blocked || deliveries?.deliveryOnly === true) &&
    (proving ? p.state === "committed_local" && p.entryKey === null && p.proving && solePendingProof(report, p.bid) :
      !p.proving && p.state !== "committed_local" && report.ready === true && report.paused?.length === 0 &&
      report.waiting?.length === 0 && report.batches?.[p.bid]?.verdict === "reconciled") &&
    last.seq === position && p.prefix.sequence + 1 === position &&
    last.proofHash === digest(s) && meta?.store === s.store && meta.restored === 0 &&
    (marker === null || (marker?.version === 2 && marker.required === false && report.store_reconciled === true)) &&
    batches.length === 1 && b.bid === p.bid && b.space === p.space && b.state === p.state && b.root === p.root &&
    b.prior_root === p.priorRoot && b.entry_key === p.entryKey && b.digest === p.digest &&
    same(JSON.parse(String(b.members)), p.oids) && b.attempted === 0 && b.intent === 0 && b.recovery_paused === 0 &&
    b.delegate_in === null && b.txid === null && b.raw === null && b.release_failed === null);
  const lookup = store.prepare("select value from records where kind='sales_order' and key=?");
  const members = p.oids.map(oid => {
    const order = JSON.parse(String(lookup.get(oid)?.value ?? "null"));
    requireBound(order?.id === oid && (order.status === "converted" || order.status === "cancelled") &&
      !status.recovery_incidents.some((i:Row) => i.oid === oid && i.resolution === null));
    return { oid, name:order.handle, recipient_spk:order.recipient, status:order.status };
  });
  requireBound(p.oids.length > 0 && memberDigest(members) === p.digest);
  const rows = store.prepare("select key,value from records where kind=? order by key");
  for (const [kind, expected] of [["issuance_entry", s.entries], ["entry_closure", s.closures]] as const) {
    const current = rows.all(kind);
    requireBound(current.length === expected.length);
    for (const {key,value} of current) {
      const row = JSON.parse(String(value));
      const ids = kind === "entry_closure" ? row.oids : row.bindings.map((m:Row) => m.id);
      requireBound(key !== p.entryKey && row.root !== p.root &&
        expected.some(e => e.entry === key && row.root === e.root && same(ids, e.oids)));
    }
  }
  return { ...deliveries, ...(proving && { proving: true }), position, proof:last.proofHash, tip:maintenance.chain,
    marked:marker?.version === 2 && marker.controllerSequence === position && marker.proofHash === last.proofHash };
}

export function statusPrepared(...args: Parameters<typeof preparedEvidence>) {
  try { return preparedEvidence(...args); }
  catch (error) {
    if (error instanceof Refused && (error.code === "recovery-prepared-unbound" || error.code === "recovery-issuance-unbound")) return undefined;
    throw error;
  }
}

export function requirePausedPrepared(result: Row, live: Row, minimumReview: number, proof: Row): void {
  const evidence = proof.prepared;
  requireBound(result.prepared_pending === true && result.ready === true && result.acknowledged === true &&
    result.sales_paused === true && Number.isSafeInteger(result.controller_sequence) && result.controller_sequence > 0 &&
    typeof result.proof_hash === "string" && /^[0-9a-f]{64}$/.test(result.proof_hash) &&
    proof.ready === true && proof.productionReady === false && proof.acknowledged === true &&
    proof.waitingSellerSetup === false && proof.diagnostic === (evidence?.proving ? "proving-pending" : "prepared-pending") &&
    evidence?.position === result.controller_sequence && evidence.proof === result.proof_hash &&
    (result.mode === "maintain" || (result.mode === "reconcile" && evidence.marked === true)) &&
    live.paused === true && live.acknowledged === true && live.chain && live.reviewCount >= minimumReview &&
    same(live.chain, evidence.tip) && deliveryBound(result, live, evidence) &&
    (evidence.deliveryOnly === true ? evidence.deliveryHash !== undefined : live.ready === true && live.blockers.length === 0));
}
