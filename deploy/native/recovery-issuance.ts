/** Evidence for keeping a replacement paused while an already mined sale
 * awaits delivery. This cannot authorize a maintenance update or a send. */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson, Refused, requireCondition } from "./common.ts";
import type { RecoveryStatement } from "../../ts/src/application/reconciliation-records.ts";

type Row = Record<string, any>;
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const bound = (ok: unknown) => requireCondition(ok, "recovery-issuance-unbound");

export function issuanceEvidence(store: DatabaseSync, controller: DatabaseSync, status: Row, report: Row,
  maintenance: Row, last: Row, position: number) {
  const statement = last.statement as RecoveryStatement;
  const marker = status.application_recovery;
  const meta = store.prepare("select store,restored from store_meta where id=1").get();
  bound(status.paused === true && status.acknowledged === true && status.chain &&
    report.ready === true && report.paused?.length === 0 && report.waiting?.length === 0 &&
    Number.isSafeInteger(position) && position > 0 && last.seq === position &&
    last.kind === "store_reconciliation" && statement.version === 1 &&
    last.proofHash === digest(statement) && meta?.restored === 0 && meta.store === statement.store &&
    (marker === null || (marker?.version === 2 && marker.required === false && report.store_reconciled === true)));
  const tip = { height: statement.tipHeight, hash: statement.tipHash };
  bound(same(tip, maintenance.chain) && maintenance.paused === true && maintenance.acknowledged === true);
  const lookup = store.prepare("select value from records where kind=? and key=?");
  const read = (kind: string, key: string) => JSON.parse(String(lookup.get(kind, key)?.value ?? "null"));
  const batch = controller.prepare("select * from batches where entry_key=?");
  const ids = new Set<string>(), members = new Set<string>();
  const blocked = maintenance.blockers as { kind: string; id: string }[];
  for (const { kind, id } of blocked) {
    if (kind === "issuing_order") continue;
    bound(kind === "armed_entry" && !ids.has(id));
    ids.add(id);
    const matches = statement.entries.filter(row => row.entry === id);
    const e = matches[0]!, o = e?.observation;
    const rows = batch.all(id), b = rows[0]!;
    const entry = read("issuance_entry", id), arm = read("entry_arm", id);
    const saved = read("commitment", id)?.observation;
    bound(matches.length === 1 && e.mode === "observed" && e.delegate && o &&
      o.tipHash === tip.hash && o.tipHeight === tip.height && o.minedHeight !== null &&
      Number.isSafeInteger(o.minedHeight) && o.minedHeight >= 0 && o.minedHeight <= tip.height &&
      o.rootHeight === o.minedHeight && o.txid === e.walletTxid &&
      saved?.txid === o.txid && saved.minedHeight === o.minedHeight && saved.rootHeight === o.rootHeight &&
      rows.length === 1 && b.recovery_paused === 0 &&
      ((b.state === "mined" && report.batches?.[String(b.bid)]?.verdict === "reconciled") ||
       (b.state === "final" && report.batches?.[String(b.bid)]?.verdict === "closed")) &&
      b.root === e.root && b.space === e.space && b.txid === o.txid && b.delegate_in === e.delegate &&
      b.mined_height === o.minedHeight && b.intent === 1 && b.attempted === 1 &&
      entry?.root === e.root && arm?.root === e.root && arm.delegate === e.delegate &&
      !read("entry_closure", id) && e.oids.length > 0 && same(arm.oids, e.oids) &&
      same(entry.bindings.map((item: Row) => item.id), e.oids) &&
      same(JSON.parse(String(b.members)).sort(), [...e.oids].sort()));
    for (const item of entry.bindings) {
      const order = read("sales_order", item.id);
      bound(!members.has(item.id) && order?.status === "issuing" && order.handle === item.handle &&
        order.recipient === item.recipient && !status.recovery_incidents.some((i: Row) => i.oid === item.id && i.resolution === null));
      members.add(item.id);
    }
  }
  // Never accept a subset of the store's issuing orders, even if a caller
  // omits both an entry and all its members from a purported blocker list.
  for (const row of store.prepare("select key,value from records where kind='sales_order'").iterate()) {
    if (JSON.parse(String(row.value)).status === "issuing") bound(members.has(String(row.key)));
  }
  const orders = blocked.filter(row => row.kind === "issuing_order").map(row => row.id);
  bound(ids.size > 0 && same(orders.sort(), [...members].sort()));
  return { position, proof: last.proofHash, tip, blockers: digest(blocked),
    marked: marker?.version === 2 && marker.controllerSequence === position && marker.proofHash === last.proofHash };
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
    same(live.chain, evidence.tip) && digest(live.blockers) === evidence.blockers,
    "recovery-issuance-unbound");
}
