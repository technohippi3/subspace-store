// Independent recovery oracle. No production imports, clock or network.
export interface RecoveredOrder {
  state: "requested" | "quoted" | "issuing" | "ready" | "fulfilled" | "cancelled";
  invoice: boolean; detection: "none" | "detected" | "unknown";
  certificate: boolean; receipt: string | null; reserve: number; incident: boolean;
}
export class RecoveryModel {
  readonly orders: RecoveredOrder[];
  paused = false;
  controllerRequired = true;
  completionAcknowledged = false;
  localRequired = true;
  get canStart() { return !this.controllerRequired && this.completionAcknowledged && !this.localRequired; }
  constructor(orders: RecoveredOrder[]) { this.orders = orders; }
  prepare() {
    this.paused = true;
    for (const order of this.orders) {
      if (order.invoice && order.detection === "none") order.detection = "unknown";
      if (order.certificate && order.state === "fulfilled") order.incident = true;
      order.certificate = false;
      if (order.state === "ready") order.state = "issuing";
    }
  }
  observe(index: number, paid: boolean) { if (paid) this.orders[index]!.detection = "detected"; }
  complete(knownBindings:boolean,chain:boolean,controllerJournal:boolean,storeJournal:boolean) {
    if(!knownBindings||!chain||!controllerJournal)throw Error("recovery proof unavailable");
    this.controllerRequired=false;this.completionAcknowledged=storeJournal;this.paused=true;
  }
  finalize(controllerJournal:boolean){
    if(this.controllerRequired||!this.completionAcknowledged||!controllerJournal)throw Error("completion not durably confirmed");
    this.localRequired=false;
  }
  snapshot() { return JSON.stringify(this); }
}

/** A replacement can serve an acknowledged pending delivery while still
 * refusing a planned update. No outcome here changes admission or funds. */
export interface ReplacementCheck {
  paused: boolean;
  acknowledged: boolean;
  sameTip: boolean;
  reviewPreserved: boolean;
  controllerReady: boolean;
  exactProof: boolean;
  blockers: readonly { kind: string; id: string }[];
  observed: readonly {
    entry: string; orders: readonly string[]; issuing: boolean; incident: boolean;
    mined: boolean; acceptedRoot: boolean; sameTransaction: boolean; sameBinding: boolean;
  }[];
}

export function installationOutcome(kind: "update" | "replacement", input: ReplacementCheck) {
  if (!input.paused || !input.acknowledged || !input.sameTip || !input.reviewPreserved ||
      !input.controllerReady || !input.exactProof) return "refuse";
  if (!input.blockers.length) return "paused";
  if (kind === "update") return "refuse";
  const expected = new Set<string>();
  for (const row of input.observed) {
    if (!row.issuing) continue;
    if (!row.mined || !row.acceptedRoot || !row.sameBinding || !row.sameTransaction || row.incident ||
        !row.orders.length || expected.has("armed_entry/" + row.entry)) return "refuse";
    expected.add("armed_entry/" + row.entry);
    for (const order of row.orders) {
      if (expected.has("issuing_order/" + order)) return "refuse";
      expected.add("issuing_order/" + order);
    }
  }
  for (const blocker of input.blockers) if (!expected.delete(blocker.kind + "/" + blocker.id)) return "refuse";
  return expected.size ? "refuse" : "issuance-pending";
}

/** The observation plan is all or nothing. A pre-entry commitment is
 * different from an uncommitted selection or a retired batch. */
export function recoveryObservationPlan(batches: readonly {
  stage: "selection" | "committed" | "retired"; key: string | null; binding: string;
}[], entries: readonly ({ key: string; binding: string } & (
  { state: "closed" | "armed" } | { state: "unarmed"; sendIntent: boolean; attempted: boolean; treeMatches: boolean }
))[]): string[] {
  for (const batch of batches) {
    const row = entries.find(e => e.key === batch.key);
    if (row ? row.binding !== batch.binding : batch.stage === "committed") throw Error("incomplete inventory");
  }
  for (const row of entries) {
    if (row.state !== "closed" && batches.filter(b => b.key === row.key).length !== 1) throw Error("ambiguous binding");
    if (row.state === "unarmed" && (row.sendIntent || row.attempted || !row.treeMatches))
      throw Error("unverified open entry");
  }
  return entries.filter(e => e.state !== "closed").map(e => e.key);
}
