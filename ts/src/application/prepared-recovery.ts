import { canonicalHandle, validP2tr } from "../recipient.ts";
import type { OrderBinding } from "../controller/ports.ts";
import { successorDigest } from "../controller/rebuild-records.ts";
import { fail, whole } from "./records.ts";
import { fields, hash, canonical, type RecoveryInventory, type RecoveryStatement } from "./reconciliation-records.ts";

export interface ClosureBinding { entry: string; space: string; root: string; oids: string[] }
export interface ProvingObservation {
  kind: "step" | "fold";
  nativeId: string;
  operation: string;
  inputDigest: string;
  stepDigest: string | null;
  jobId: string | null;
  receiptDigest: string | null;
}
export interface PreparedBinding {
  bid: string; state: "committed_local" | "proved" | "checkpointed"; proving?: ProvingObservation; space: string; root: string; priorRoot: string | null;
  oids: string[]; digest: string; entryKey: string | null; index: number;
  snapshot: { name: string; digest: string; store: number; controller: number };
  prefix: { sequence: number; sha256: string };
}

export function preparedMembers(p: Pick<PreparedBinding, "space" | "oids" | "digest">, input: RecoveryInventory): OrderBinding[] {
  const orders = new Map(input.orders.map(o => [o.id, o]));
  if (!Array.isArray(p.oids) || !p.oids.length || p.oids.length > 1000 || orders.size !== input.orders.length)
    fail("invalid prepared member inventory");
  const open = input.openIncidents;
  if (!Array.isArray(open) || open.length > orders.size || open.some((id, i) =>
      typeof id !== "string" || !/^o[1-9][0-9]{0,15}$/.test(id) || !orders.has(id) || (i > 0 && id <= open[i-1]!)))
    fail("invalid prepared incident inventory");
  const unresolved = new Set(open);
  const labels = new Set<string>();
  const bindings = p.oids.map((oid, i): OrderBinding => {
    if (unresolved.has(oid)) fail("prepared member has an unresolved incident");
    const order = orders.get(oid);
    if (typeof oid !== "string" || !/^o[1-9][0-9]{0,15}$/.test(oid) || (i && oid <= p.oids[i-1]!) ||
        !order || !canonicalHandle(order.handle) || !order.handle.endsWith(p.space) ||
        !validP2tr(order.recipient) || labels.has(order.handle) ||
        (order.status !== "converted" && order.status !== "cancelled")) fail("invalid prepared recovery member");
    labels.add(order.handle);
    return { oid, name: order.handle, recipient_spk: order.recipient, status: order.status };
  });
  if (successorDigest(bindings) !== p.digest) fail("prepared recipient digest differs");
  return bindings;
}

/** Validate an installed single-space preparation independently of the controller DB. */
export function preparedStatement(v: Record<string, unknown>, input: RecoveryInventory, position: number): PreparedBinding {
  const raw = v.prepared;
  const proving = v.version === 3;
  fields(raw, "bid,state,space,root,priorRoot,oids,digest,entryKey,index,snapshot,prefix" + (proving ? ",proving" : ""));
  fields(raw.snapshot, "name,digest,store,controller");
  fields(raw.prefix, "sequence,sha256");
  hash(raw.root); hash(raw.digest); hash(raw.snapshot.digest); hash(raw.prefix.sha256);
  if (raw.priorRoot !== null) hash(raw.priorRoot);
  whole(raw.index); whole(raw.snapshot.store, 1); whole(raw.snapshot.controller, 1); whole(raw.prefix.sequence, 1);
  if (typeof raw.bid !== "string" || !/^b[1-9][0-9]*$/.test(raw.bid) ||
      (proving ? raw.state !== "committed_local" : raw.state !== "proved" && raw.state !== "checkpointed") ||
      (raw.entryKey !== null && (raw.state !== "checkpointed" || typeof raw.entryKey !== "string" || !/^[0-9a-f]{32}$/.test(raw.entryKey))) ||
      input.spaces.length !== 1 || input.spaces[0] !== raw.space || raw.priorRoot === raw.root ||
      (raw.index === 0) !== (raw.priorRoot === null) || raw.index > 100000 ||
      typeof raw.snapshot.name !== "string" || !/^[0-9]+-[a-zA-Z0-9_.-]+$/.test(raw.snapshot.name) ||
      raw.snapshot.store > input.sequence || raw.snapshot.controller > raw.prefix.sequence ||
      raw.prefix.sequence + 1 !== position || !input.closures || input.pending?.length !== 0 || input.preparedBlocked !== false ||
      canonical(v.closures) !== canonical(input.closures)) fail("invalid prepared recovery statement");
  if (proving) {
    const j = raw.proving;
    fields(j, "kind,nativeId,operation,inputDigest,stepDigest,jobId,receiptDigest");
    hash(j.operation); hash(j.inputDigest);
    if (j.stepDigest !== null) hash(j.stepDigest);
    if (j.receiptDigest !== null) hash(j.receiptDigest);
    if (raw.index < 1 || raw.entryKey !== null || raw.priorRoot === null ||
        !/^[0-9]+-prove-[0-9a-f]{64}$/.test(raw.snapshot.name) || !raw.snapshot.name.endsWith("-" + j.inputDigest) ||
        typeof j.nativeId !== "string" || !/^[0-9a-f]{16}$/.test(j.nativeId) ||
        (j.kind === "step" ? j.stepDigest !== null : j.kind !== "fold" || raw.index < 2 || j.stepDigest === null) ||
        (j.jobId === null ? j.receiptDigest !== null : j.jobId !== j.inputDigest))
      fail("invalid proof snapshot evidence");
  }
  const p = raw as unknown as PreparedBinding;
  const handles = new Set(preparedMembers(p, input).map(o => o.name));
  for (const e of [...input.entries, ...input.closures]) {
    if (e.entry === p.entryKey || e.root === p.root || e.space !== p.space) fail("prepared entry or closure conflicts");
  }
  const orders = new Map(input.orders.map(o => [o.id, o]));
  for (const entry of v.entries as RecoveryStatement["entries"]) {
    if (entry.mode === "closed" || entry.mode === "superseded") continue;
    const fact = entry.observation;
    if (entry.mode !== "observed" || !fact || fact.minedHeight === null || fact.rootHeight !== fact.minedHeight ||
        input.tipHeight - fact.minedHeight < 150 || fact.anchorHeight === null || fact.anchorHeight - fact.minedHeight < 144 || entry.oids.some(id => !orders.has(id) || handles.has(orders.get(id)!.handle)))
      fail("conflicting or unsettled prepared predecessor");
  }
  return p;
}
