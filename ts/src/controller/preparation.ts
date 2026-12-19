import { advanceProof, requireAppliedProof } from "./batch-prover.ts";
import { Effect } from "effect";
import { canonicalHandle } from "../recipient.ts";
import type { BatchDatabase } from "./database.ts";
import { checked, ControllerError, refuse } from "./errors.ts";
import { journalEvidence, latest, type ControllerJournal } from "./journal.ts";
import { orderBinding, successorDigest } from "./rebuild-records.ts";
import type { RebuildPolicy } from "./rebuild-policy.ts";
import { hash, orderIds, possibleSend, type Batch } from "./records.ts";
import type { OrderBinding, Result } from "./ports.ts";
import type { PreparationPorts } from "./preparation-ports.ts";
import { pendingIntent, PreparationBarrier, preparationHistory, requirePreparationIdle, type PreparationOperation } from "./preparation-history.ts";
import { abortPreparation } from "./preparation-abort.ts";
import { upgradeAbortHistory } from "./journal-protocol.ts";
import { PreparationReadback } from "./preparation-readback.ts";
import { count, object, provePushFact, syncFact } from "./preparation-facts.ts";
import type { CheckpointSnapshot } from "./ports.ts";
import { settleRestart } from "./restart.ts";


export interface CheckpointResult { readonly batch: Batch; readonly snapshot: CheckpointSnapshot }
interface ProofPushHistory { readonly completed: ReadonlySet<number>; readonly unresolved: number | null }
export function proofPushHistory(entries: readonly import("./journal.ts").ControllerEvent[], bid: string, space: string, root: string): ProofPushHistory {
  const intents = new Map<number, number>(), completed = new Set<number>();
  for (const event of entries) {
    if (!["proof_push_intent", "proof_push_completion"].includes(event.kind)) continue;
    const completion = event.kind === "proof_push_completion";
    const expected = completion ? "bid,job_id,kind,message,proof_index,root,seq,space,version" : "bid,kind,proof_index,root,seq,space,version";
    if (Object.keys(event).sort().join() !== expected || event.version !== 1 || typeof event.bid !== "string" ||
        typeof event.space !== "string" || typeof event.root !== "string" || !hash(event.root) ||
        !Number.isSafeInteger(event.proof_index) || Number(event.proof_index) < 0 || Number(event.proof_index) > 100_000)
      refuse("invalid native proof push history", "invalid");
    if (completion) {
      if (event.job_id !== null && (typeof event.job_id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(event.job_id)) ||
          event.message !== null && (typeof event.message !== "string" || event.message.length > 2000))
        refuse("invalid native proof push completion", "invalid");
    }
    if (event.bid !== bid) continue;
    if (event.space !== space || event.root !== root) refuse("native proof push identity differs", "invalid");
    const index = Number(event.proof_index);
    if (!completion) {
      if (intents.has(index) || completed.has(index)) refuse("conflicting native proof push history", "invalid");
      intents.set(index, Number(event.seq));
    } else {
      if (!intents.has(index) || completed.has(index) || Number(event.seq) < intents.get(index)!)
        refuse("conflicting native proof push completion", "invalid");
      completed.add(index);
    }
  }
  const unresolved = [...intents.keys()].filter(index => !completed.has(index));
  if (unresolved.length > 1) refuse("conflicting native proof push history", "invalid");
  return { completed, unresolved: unresolved[0] ?? null };
}
function journalPosition(value: unknown): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join() === "hash,sequence" &&
    Number.isSafeInteger((value as { sequence?: unknown }).sequence) && Number((value as { sequence: number }).sequence) >= 0 &&
    ((value as { hash?: unknown }).hash === null || typeof (value as { hash?: unknown }).hash === "string" && /^[0-9a-f]{64}$/.test((value as { hash: string }).hash));
}
function validateSnapshot(value: CheckpointSnapshot): void {
  if (!value || typeof value.directory !== "string" || !value.directory.length || value.directory.length > 4096 ||
      !Number.isSafeInteger(value.objects) || value.objects < 3 || value.objects > 100_000 ||
      !journalPosition(value.storeJournal) || !journalPosition(value.controllerJournal))
    refuse("invalid coordinated checkpoint receipt", "invalid");
}

/** Preparation through local commit, narrow native proof completion and coordinated checkpointing. */
export class BatchPreparation {
  private readonly db: BatchDatabase;
  private readonly journal: ControllerJournal;
  private readonly policy: RebuildPolicy;
  private readonly configured: PreparationPorts | undefined;
  checkpointPorts: import("./ports.ts").CheckpointPorts | undefined;
  private readonly barrier: PreparationBarrier;
  private readonly proofPollMilliseconds: number;
  private readonly proofTimeoutMilliseconds: number;
  constructor(db: BatchDatabase, journal: ControllerJournal, policy: RebuildPolicy, ports: PreparationPorts | undefined,
      proving?: { readonly pollMilliseconds?: number; readonly timeoutMilliseconds?: number }) {
    this.db = db; this.journal = journal; this.policy = policy; this.configured = ports; this.barrier = new PreparationBarrier(journal);
    const poll = proving?.pollMilliseconds ?? (ports?.prover ? 2000 : 100), timeout = proving?.timeoutMilliseconds ?? 10 * 60_000;
    if (!Number.isSafeInteger(poll) || poll < 1 || poll > 60_000 || !Number.isSafeInteger(timeout) || timeout < poll || timeout > 6 * 3600 * 1000)
      refuse("invalid native proving timing", "invalid");
    this.proofPollMilliseconds = poll; this.proofTimeoutMilliseconds = timeout;
  }
  private ports(): PreparationPorts { return this.configured ?? refuse("preparation ports are not configured", "unavailable"); }
  private ready(bid?: string): void {
    upgradeAbortHistory(this.journal);
    const entries = this.journal.entries(); this.db.requireRestored(new Set(latest(entries).keys()), journalEvidence(entries));
    requirePreparationIdle(this.journal, bid); settleRestart(this.db, this.journal);
  }
  private bindings(b: Batch, allowCancelled = false): Result<OrderBinding[]> {
    const self = this; return Effect.gen(function* () {
      const ports = yield* checked("read preparation ports", () => self.ports()), result: OrderBinding[] = [];
      for (const id of b.members) {
        const value = yield* ports.registry.inspect(id);
        const binding = yield* checked("validate immutable preparation binding", () => orderBinding(value, b, id));
        // A committed native root still contains the frozen recipient after cancellation.
        // Issue rechecks eligibility and releases the known-unsent parent before any send.
        if (!(allowCancelled && binding.status === "cancelled") &&
            (binding.status !== "converted" || !(yield* ports.registry.batchable(id))))
          return yield* checked("require eligible preparation member", () => refuse("preparation member is no longer converted and batchable"));
        result.push(binding);
      }
      yield* checked("confirm immutable preparation digest", () => {
        if (new Set(result.map(order => order.name)).size !== result.length || successorDigest(result) !== b.digest)
          refuse("frozen preparation digest or distinct handle bindings differ");
      });
      return result;
    });
  }
  private noCommit(b: Batch): void {
    if (preparationHistory(this.journal.entries()).aborted.has(b.bid)) refuse("preparation was aborted; only abort completion may resume", "restore_required");
    if (possibleSend(b) || b.intent || b.root || b.entry_key || b.recovery_paused ||
        this.journal.entries().some(event => event.kind === "commit_local_intent" && event.bid === b.bid))
      refuse("local commitment already requested or ambiguous; reconciliation required", "restore_required");
  }
  abort(bid: string): Result<Batch> {
    return checked("read preparation abort ports", () => this.ports()).pipe(Effect.flatMap(ports => abortPreparation(this.db, this.journal, ports, bid)));
  }
  private effect<A>(b: Batch, operation: PreparationOperation, labels: readonly string[], work: (intent: string) => Result<A>, acknowledgment: (value: A) => boolean | null = () => null): Result<A> {
    const self = this; return Effect.gen(function* () {
      yield* checked("acknowledge preparation effect intent", () => { self.ready(b.bid); self.barrier.intent(b, operation, labels); });
      const event = yield* checked("confirm live one-use preparation intent", () => self.barrier.confirmIntent(b, operation, labels));
      const value = yield* work(pendingIntent(event));
      yield* checked("acknowledge completed preparation response", () => self.barrier.confirm(b, operation, labels, acknowledgment(value)));
      return value;
    });
  }
  freeze(space: string, requested?: readonly string[]): Result<Batch> {
    const self = this; return Effect.gen(function* () {
      const ports = yield* checked("validate freeze admission", () => {
        self.ready(); if (!canonicalHandle("probe" + space)) refuse("invalid preparation space", "invalid");
        if (requested !== undefined) { orderIds([...requested].sort()); if (requested.length > 1000) refuse("preparation API membership exceeds limit", "invalid"); }
        return self.ports();
      });
      yield* self.policy.requireGate();
      const all = self.db.batches(), open = all.filter(b => !["rebuilt", "final", "fulfilled", "superseded"].includes(b.state));
      yield* checked("require one open preparation batch", () => { if (open.some(b => b.space === space)) refuse("another batch is open for this space"); });
      const busy = new Set(open.flatMap(b => b.members)), ids = yield* ports.registry.converted();
      const selected: OrderBinding[] = [];
      for (const id of ids) {
        if (busy.has(id) || requested !== undefined && !requested.includes(id)) continue;
        const binding = yield* ports.registry.inspect(id);
        if (binding.status === "converted" && binding.name.endsWith(space) && (yield* ports.registry.batchable(id))) selected.push(binding);
      }
      yield* checked("validate selected preparation members", () => {
        if (!selected.length || selected.length > 1000 || new Set(selected.map(order => order.name)).size !== selected.length || requested !== undefined && selected.length !== requested.length)
          refuse("requested preparation members are unavailable, ineligible or empty");
      });
      const prior = yield* ports.chainRoot(space);
      const b = yield* checked("freeze immutable preparation batch", () => {
        self.ready(); if (prior !== null && !hash(prior)) refuse("invalid observed preparation prior root", "invalid");
        return self.db.freeze(space, selected.map(order => order.oid).sort(), successorDigest(selected), prior);
      });
      yield* checked("acknowledge frozen batch", () => self.journal.append(b)); return b;
    });
  }
  /** A lost reply can be resolved only by an acknowledged receipt for this
   * precise intent. No native effect, legacy write or absent request retries. */
  private reconcilePending(bid: string): Result<"pending_set" | "pending_clear" | null> {
    const self = this;
    return Effect.gen(function* () {
      const pending = yield* checked("inspect interrupted staging", () => {
        const entries = self.journal.entries();
        self.db.requireRestored(new Set(latest(entries).keys()), journalEvidence(entries));
        const { unresolved, aborted } = preparationHistory(entries);
        if (!unresolved) return null;
        const operation = unresolved.operation;
        const b = self.db.get(bid), registry = self.ports().registry;
        if (b.state !== "frozen" || aborted.has(bid) || (operation !== "pending_set" && operation !== "pending_clear") ||
            !registry.pendingReceipt) refuse("preparation effect requires reconciliation", "restore_required");
        self.noCommit(b);
        const intent = pendingIntent(self.barrier.confirmIntent(b, operation, []));
        return { b, operation, intent, receipt: registry.pendingReceipt(operation === "pending_set" ? b.members : [], intent) } as const;
      });
      if (!pending) return null;
      const acknowledged = yield* pending.receipt;
      yield* checked("reconcile exact pending receipt", () => {
        const { b, operation, intent } = pending;
        if (!acknowledged || pendingIntent(self.barrier.confirmIntent(b, operation, [])) !== intent)
          refuse("exact acknowledged pending receipt required for reconciliation", "restore_required");
        self.barrier.confirm(b, operation, [], true);
        if (operation === "pending_clear") self.barrier.finish(b);
      });
      return pending.operation;
    });
  }
  stage(bid: string, reconcile = false): Result<Batch> {
    const self = this; return Effect.gen(function* () {
      const recovered = reconcile ? yield* self.reconcilePending(bid) : null;
      const ports = yield* checked("validate stage admission", () => { self.ready(bid); return self.ports(); });
      yield* self.policy.requireGate(); const b = self.db.get(bid), readback = new PreparationReadback(ports);
      yield* checked("validate preparation stage", () => {
        if (!["frozen", "staged"].includes(b.state)) refuse("batch is not frozen or staged"); self.noCommit(b);
      });
      let bindings = yield* self.bindings(b); yield* checked("acknowledge stage identity", () => self.journal.append(b));
      yield* readback.head(b);
      if (b.state === "staged" || self.barrier.state().latest.get(bid)?.phase === "cleared") {
        yield* readback.exact(b, bindings);
        if (b.state === "staged") return b;
        const staged = yield* checked("record completed stage after clear", () => self.db.patch(bid, { state: "staged" }));
        yield* checked("acknowledge completed stage", () => self.journal.append(staged)); return staged;
      }
      yield* readback.available(b, bindings);
      let staged = yield* readback.staged(b.space);
      yield* checked("validate existing staged bindings", () => {
        if (staged.some(h => bindings.some(o => o.name.split("@")[0] === h.name && o.recipient_spk !== h.script_pubkey)))
          refuse("preexisting staged script differs from frozen member");
      });
      yield* checked("acquire global pending ownership", () => self.barrier.acquire(b));
      const acknowledged = recovered === "pending_set" ||
        (yield* self.effect(b, "pending_set", [], intent => ports.registry.pending(b.members, intent), value => value));
      yield* checked("require pending acknowledgment", () => { if (!acknowledged) refuse("pending preparation set not acknowledged; native sync withheld"); });
      bindings = yield* self.bindings(b); yield* readback.head(b);
      // A previously staged exact set needs no sync. Any actual sync receives a
      // durable one-request barrier; an absent reply cannot be repaired by readback.
      staged = yield* readback.staged(b.space);
      const expected = new Map(bindings.map(order => [order.name.split("@")[0]!, order.recipient_spk]));
      if (!bindings.every(order => staged.some(h => h.name === order.name.split("@")[0] && h.script_pubkey === order.recipient_spk))) {
        yield* self.effect(b, "sync", [], () => ports.native.sync().pipe(Effect.flatMap(raw => checked("validate completed sync response", () => syncFact(raw)))));
        staged = yield* readback.staged(b.space);
      }
      const strays = staged.filter(h => !h.parked && !expected.has(h.name)).map(h => h.name).sort();
      const unpark = staged.filter(h => h.parked && expected.has(h.name)).map(h => h.name).sort();
      for (const [operation, labels, parked] of [["park", strays, true], ["unpark", unpark, false]] as const) if (labels.length) {
        yield* self.bindings(b); yield* readback.head(b);
        yield* self.effect(b, operation, labels, () => ports.native.park(b.space, labels, parked).pipe(Effect.flatMap(raw => checked("validate completed parking response", () => {
          const row = object(raw, "updated"); if (Object.keys(row).join() !== "updated" || !count(row.updated) || row.updated > labels.length) refuse("invalid preparation parking response", "invalid");
        }))));
      }
      bindings = yield* self.bindings(b); yield* readback.head(b); yield* readback.exact(b, bindings);
      const clear = yield* self.effect(b, "pending_clear", [], intent => ports.registry.pending([], intent), value => value);
      yield* checked("require pending clear acknowledgment", () => { if (!clear) refuse("pending preparation clear not acknowledged; staged transition withheld"); });
      yield* checked("acknowledge released global pending ownership", () => self.barrier.finish(b));
      const complete = yield* checked("record exact staged preparation", () => self.db.patch(bid, { state: "staged" }));
      yield* checked("acknowledge staged preparation", () => self.journal.append(complete)); return complete;
    });
  }
  commit(bid: string): Result<Batch> {
    const self = this; return Effect.gen(function* () {
      const ports = yield* checked("validate local commit admission", () => { self.ready(); return self.ports(); });
      yield* self.policy.requireGate(); const b = self.db.get(bid), readback = new PreparationReadback(ports), bindings = yield* self.bindings(b);
      if (b.state === "committed_local" && b.root) { yield* readback.committed(b, bindings, b.root); return b; }
      yield* checked("require unrequested local commit", () => { if (b.state !== "staged") refuse("batch is not staged"); self.noCommit(b); });
      yield* readback.head(b); yield* readback.exact(b, bindings); yield* self.bindings(b);
      const existing = yield* readback.list(b.space, "committed");
      yield* checked("admit bounded committed readback capacity", () => {
        if (existing.length + b.members.length > 10_000) refuse("committed preparation readback capacity exceeded; no local commit");
      });
      yield* checked("acknowledge local commit intent", () => {
        self.ready(); self.noCommit(self.db.get(bid)); self.journal.append(b);
        self.journal.appendEvent("commit_local_intent", { bid, space: b.space });
      });
      yield* checked("confirm live local commit intent", () => { self.journal.entries(); requirePreparationIdle(self.journal); });
      const raw = yield* ports.native.commit(b.space), root = yield* readback.response(raw, b);
      yield* readback.committed(b, bindings, root); yield* self.bindings(b);
      const complete = yield* checked("record verified local commitment", () => self.db.patch(bid, { state: "committed_local", root }));
      yield* checked("acknowledge local commitment", () => self.journal.append(complete)); return complete;
    });
  }
  private pushProof(b: Batch, proofIndex: number): Result<void> {
    const self = this; return Effect.gen(function* () {
      const ports = yield* checked("require native proof push port", () =>
        self.ports().native.provePush ?? refuse("native proof push port is not configured", "unavailable"));
      const root = b.root!;
      yield* checked("acknowledge native proof push intent", () => {
        self.journal.appendEvent("proof_push_intent", { version: 1, bid: b.bid, space: b.space, root, proof_index: proofIndex });
      });
      yield* checked("confirm live native proof push intent", () => {
        if (proofPushHistory(self.journal.entries(), b.bid, b.space, root).unresolved !== proofIndex)
          refuse("native proof push intent is not live", "unavailable");
      });
      const raw = yield* ports(b.space), response = yield* checked("validate native proof push response", () => provePushFact(raw));
      yield* checked("acknowledge native proof push completion", () => {
        self.journal.appendEvent("proof_push_completion", { version: 1, bid: b.bid, space: b.space, root,
          proof_index: proofIndex, job_id: response.jobId, message: response.message });
      });
    });
  }
  /** Advance only on exact native pipeline proof evidence. An initial commitment
   * explicitly requires no proof; a later commitment must report complete, not skipped. */
  prove(bid: string): Result<Batch> {
    const self = this; return Effect.gen(function* () {
      const ports = yield* checked("validate prove admission", () => { self.ready(bid); return self.ports(); });
      yield* self.policy.requireGate();
      const readback = new PreparationReadback(ports), started = Date.now();
      while (true) {
        const b = self.db.get(bid);
        yield* checked("validate batch for proving", () => {
          if (!["committed_local", "proved"].includes(b.state) || !b.root || b.intent || possibleSend(b) || b.recovery_paused)
            refuse("batch is not committed locally");
        });
        const bindings = yield* self.bindings(b, true), root = b.root!;
        yield* checked("check native proof push history", () => {
          if (proofPushHistory(self.journal.entries(), bid, b.space, root).unresolved !== null)
            refuse("native proof push outcome is uncertain; reconciliation required", "restore_required");
        });
        const pipeline = yield* readback.proving(b, bindings, root);
        const initial = b.prior_root === null, step = pipeline.steps.proving;
        const complete = pipeline.pendingProofs === 0 && (initial ? ["complete", "skipped"].includes(step) : step === "complete");
        if (!initial && !ports.prover && !ports.native.provePush)
          return yield* Effect.fail(new ControllerError({ code: "restore_required", message: "controller proving is not configured" }));
        if (ports.prover) {
          yield* checked("exclude a legacy proof submitter", () => {
            if (ports.native.provePush || proofPushHistory(self.journal.entries(), bid, b.space, root).completed.size)
              refuse("legacy proof work requires reconciliation", "restore_required");
          });
          const active = () => {
            const current = self.db.get(bid);
            return current.root === root && current.state === b.state && !current.recovery_paused &&
              !current.intent && !possibleSend(current);
          };
          yield* Effect.tryPromise({
            try: signal => advanceProof(b, pipeline, self.journal, ports.prover!, { active: () => !signal.aborted && active() }),
            catch: err => err instanceof ControllerError ? err :
              new ControllerError({ code: "unavailable", message: "controller proof service unavailable" }),
          });
          yield* checked("recheck proof ownership", () => {
            if (!active()) refuse("batch changed during proving", "restore_required");
          });
        }
        if (complete) {
          if (b.state === "proved") return b;
          const proved = yield* checked("record native proof completion", () => self.db.patch(bid, { state: "proved" }));
          yield* checked("acknowledge native proof completion", () => self.journal.append(proved));
          return proved;
        }
        if (!ports.prover && !initial && !pipeline.provingJobActive) {
          const pushes = yield* checked("inspect native proof push history", () =>
            proofPushHistory(self.journal.entries(), bid, b.space, root));
          yield* checked("require native proof index", () => {
            if (!Number.isSafeInteger(pipeline.proofIndex)) refuse("native proving pipeline has no proof index", "invalid");
            if (pushes.completed.has(Number(pipeline.proofIndex)))
              refuse("a recorded native proof push did not complete the pipeline; reconciliation required", "restore_required");
          });
          yield* self.pushProof(b, Number(pipeline.proofIndex));
        }
        if (Date.now() - started >= self.proofTimeoutMilliseconds)
          return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "native proving did not finish before the attended timeout" }));
        yield* Effect.sleep(self.proofPollMilliseconds);
      }
    });
  }
  /** Exact live commitment fence for the first-send boundary. It is read-only
   * and treats absence or change as reconciliation-required evidence. */
  requireLiveCommitment(b: Batch, bindings: readonly OrderBinding[]): Result<void> {
    const self = this; return Effect.gen(function* () {
      yield* checked("validate live commitment fence", () => {
        if (!b.root || bindings.length !== b.members.length || bindings.some((order, index) => order.oid !== b.members[index]))
          refuse("invalid live commitment fence", "invalid");
      });
      const ports = self.ports();
      const fact = yield* new PreparationReadback(ports).committed(b, bindings, b.root!);
      if (ports.prover) yield* checked("recheck native receipts", () => requireAppliedProof(b, fact, self.journal, ports.prover!));
    });
  }
  /** Read-only checkpoint inspection with the same local/native commitment identity
   * required before issuance. It grants no send permission by itself. */
  inspectCheckpoint(bid: string): Result<Batch> {
    const self = this; return Effect.gen(function* () {
      yield* checked("validate checkpoint inspection", () => self.ready(bid));
      const b = self.db.get(bid);
      yield* checked("validate inspectable checkpoint", () => {
        if (b.state !== "checkpointed" || b.intent || possibleSend(b) || b.recovery_paused || !b.root)
          refuse("batch is not an available checkpoint");
      });
      const bindings = yield* self.bindings(b, true);
      yield* self.requireLiveCommitment(b, bindings);
      return b;
    });
  }

  /** Stop/copy/backup/start through the configured boundary, with exact commitment
   * readback on both sides. A lost or changed commitment never becomes checkpointed. */
  checkpoint(bid: string): Result<CheckpointResult> {
    const self = this; return Effect.gen(function* () {
      yield* checked("validate checkpoint admission", () => self.ready(bid));
      const checkpoints = yield* checked("require coordinated checkpoint port", () =>
        self.checkpointPorts ?? refuse("coordinated checkpoint port is not configured", "unavailable"));
      const b = self.db.get(bid);
      yield* checked("validate proved batch for checkpoint", () => {
        if (b.state !== "proved" || !b.root || b.intent || possibleSend(b) || b.recovery_paused) refuse("batch is not proved");
      });
      yield* self.requireLiveCommitment(b, yield* self.bindings(b, true));
      const controllerEvidence = journalEvidence(self.journal.entries());
      const snapshot = yield* checkpoints.snapshot(bid, { sequence: controllerEvidence.sequence, hash: controllerEvidence.sha256 });
      yield* checked("validate coordinated checkpoint result", () => validateSnapshot(snapshot));
      yield* self.requireLiveCommitment(b, yield* self.bindings(b, true));
      const complete = yield* checked("record coordinated checkpoint", () => self.db.patch(bid, { state: "checkpointed" }));
      yield* checked("acknowledge coordinated checkpoint", () => self.journal.append(complete));
      return { batch: complete, snapshot };
    });
  }

}
