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
  prepared?: PreparedObservation;
  paused: boolean;
  acknowledged: boolean;
  sameTip: boolean;
  reviewPreserved: boolean;
  controllerReady: boolean;
  onlyProvingPending?: boolean;
  exactProof: boolean;
  blockers: readonly { kind: string; id: string }[];
  observed: readonly {
    entry: string; orders: readonly string[]; issuing: boolean; incident: boolean;
    restored?: {
      delivered: readonly string[]; incidentFreeRemainder: boolean; reasons: readonly string[]; final: boolean; anchorDepth: number; superseded: boolean;
      unverified: boolean; sameDelivery: boolean; relayCovered: boolean; sameEvidence: boolean;
    };
    mined: boolean; acceptedRoot: boolean; sameTransaction: boolean; sameBinding: boolean;
  }[];
}

export function installationOutcome(kind: "update" | "replacement", input: ReplacementCheck) {
  const proving = input.prepared?.phase === "committed_local";
  if (!input.paused || !input.acknowledged || !input.sameTip || !input.reviewPreserved || !input.exactProof)
    return "refuse";
  if (proving ? input.controllerReady !== false || input.onlyProvingPending !== true :
      !input.controllerReady || input.onlyProvingPending) return "refuse";
  if (input.prepared && (kind !== "replacement" || observePrepared(input.prepared).quarantined)) return "refuse";
  let deliveries = 0, pending = 0;
  const expected = new Set<string>();
  for (const row of input.observed) {
    if (!row.issuing && !row.restored) continue;
    if (kind !== "replacement" || !row.mined || !row.acceptedRoot || !row.sameBinding || !row.sameTransaction ||
        !row.orders.length || expected.has("armed_entry/" + row.entry)) return "refuse";
    expected.add("armed_entry/" + row.entry);
    if (row.restored) {
      const d = row.restored;
      if (row.issuing || !row.incident || !d.delivered.length || !d.incidentFreeRemainder || d.reasons.length !== 1 || d.reasons[0] !== "application_restored" ||
          !d.final || !(d.anchorDepth >= 144) || d.superseded || !d.unverified || !d.sameDelivery ||
          !d.relayCovered || !d.sameEvidence || new Set(d.delivered).size !== d.delivered.length ||
          d.delivered.some(oid => !row.orders.includes(oid))) return "refuse";
      for (const oid of row.orders) if (!d.delivered.includes(oid)) {
        if (input.prepared || expected.has("issuing_order/" + oid)) return "refuse";
        expected.add("issuing_order/" + oid);
        pending++;
      }
      deliveries++;
      continue;
    }
    if (row.incident || input.prepared) return "refuse";
    pending++;
    for (const order of row.orders) {
      if (expected.has("issuing_order/" + order)) return "refuse";
      expected.add("issuing_order/" + order);
    }
  }
  for (const blocker of input.blockers) if (!expected.delete(blocker.kind + "/" + blocker.id)) return "refuse";
  if (expected.size) return "refuse";
  if (input.prepared) return proving ? "proving-pending" : "prepared-pending";
  if (pending) return "issuance-pending";
  return deliveries ? "delivery-review" : "paused";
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

/** A prepared snapshot is evidence of custody only. It does not authorize
 * the model to manufacture a missing entry or advance the batch. */
export interface PreparedObservation {
  phase: "committed_local" | "proved" | "checkpointed";
  key: string | null;
  snapshot: "absent" | "older" | "matching";
  fenced: boolean;
  stableUnsentHistory: boolean;
  bindingsMatch: boolean;
  members: readonly ("converted" | "cancelled" | "other")[];
  memberIncident: boolean;
  competingWork: boolean;
  entry: "absent" | "present" | "closed";
  acceptedPrior: boolean;
  rootObserved: boolean;
  delegateSpent: boolean | null;
  delegateMempoolSpend: "none" | "present" | "unavailable";
  delegateInUtxoSet: boolean;
  unrelatedMempoolChurn?: boolean;
  nativeMatches: boolean;
  receiptsVerified: boolean;
  proof?: PendingJob;
  journalsCurrent: boolean;
  storeAcknowledged: boolean;
}
export function observePrepared(input: PreparedObservation) {
  const intact = input.fenced && input.snapshot === "matching" && input.stableUnsentHistory &&
    input.bindingsMatch && input.members.length > 0 && input.members.every(m => m === "converted" || m === "cancelled") &&
    input.memberIncident === false && !input.competingWork && input.entry === "absent" && input.acceptedPrior && !input.rootObserved &&
    input.delegateSpent === false && input.delegateMempoolSpend === "none" && input.delegateInUtxoSet &&
    input.nativeMatches && input.receiptsVerified && input.journalsCurrent && input.storeAcknowledged;
  const observed = intact && (input.phase === "committed_local"
    ? input.key === null && input.proof !== undefined && pendingJob(input.proof)
    : !input.proof && (input.phase === "checkpointed" || (input.phase === "proved" && input.key === null)));
  return { phase: input.phase, key: input.key, entry: input.entry, paused: true, maySend: false,
    quarantined: !observed, requiresCheckpoint: input.phase !== "checkpointed" };
}

/** A job may proceed only against a coordinated copy of this exact
 * native request. Existing accepted work never needs another submission. */
export interface JobSnapshot {
  request: string;
  prefix: string;
  completed: readonly string[];
}
export function provingAction(current: JobSnapshot, job: "new" | "accepted" | "saved" | "uncertain",
    before?: JobSnapshot, acknowledged = false) {
  if (job === "uncertain") return "refuse";
  if (job === "accepted") return "poll";
  if (job === "saved") return "verify";
  if (!before) return "snapshot";
  return acknowledged && before.request === current.request && before.prefix === current.prefix &&
    before.completed.length === current.completed.length && before.completed.every((v,i) => current.completed[i] === v)
    ? "dispatch" : "refuse";
}

/** This model observes an existing proof job. It performs no provider
 * operation. Only a subsequent attended continuation may do that. */
export interface PendingJob {
  index: number;
  next: "step" | "fold";
  applied: readonly ("step" | "fold")[];
  history: "unsubmitted" | "accepted" | "saved" | "uncertain" | "read-started" | "fulfill-started" | "fulfilled";
  snapshotBeforeDispatch: boolean;
  matchesJournal: boolean;
  matchesNative: boolean;
  nativeOwnsJob: boolean;
  exactInput: boolean;
  digestBound: boolean;
  savedReceiptValid: boolean;
}
function pendingJob(job: PendingJob) {
  const expected = job.next === "step" ? job.applied.length === 0 :
    job.next === "fold" && job.index >= 2 && job.applied.length === 1 && job.applied[0] === "step";
  return Number.isSafeInteger(job.index) && job.index >= 1 && expected &&
    job.snapshotBeforeDispatch && job.matchesJournal && job.matchesNative && !job.nativeOwnsJob &&
    job.exactInput && job.digestBound && (job.history === "unsubmitted" || job.history === "accepted" ||
      (job.history === "saved" && job.savedReceiptValid));
}
