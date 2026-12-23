import { createHash, randomUUID } from "node:crypto";
import { Effect, Semaphore } from "effect";
import { BatchDatabase } from "./database.ts";
import { checked, ControllerError, refuse } from "./errors.ts";
import { journalEvidence, latest, type ControllerJournal } from "./journal.ts";
import type { CommitmentObservationFacts, ControllerPorts, EntryReceipt, FulfillmentReceipt, Lookup, MempoolSpendReadback, Result, SupersessionProofInput, SupersessionReceipt, WalletSpendReadback } from "./ports.ts";
import { entryReceipt } from "./registry-client.ts";
import { batch as batchRecord, hash, outpoint, possibleSend, sameIdentity, sameIntent, type Batch } from "./records.ts";
import { appendIfAvailable, settleRestart } from "./restart.ts";
import { strictJson } from "./json.ts";
import { canonicalHandle } from "../recipient.ts";
import { json as jsonValue, type Json } from "../storage/codec.ts";
import { RebuildPolicy } from "./rebuild-policy.ts";
import { KnownUnsentRelease } from "./release.ts";
import { BatchPreparation } from "./preparation.ts";
import { preparationHistory, requirePreparationIdle } from "./preparation-history.ts";
import { upgradeAbortHistory } from "./journal-protocol.ts";

export const NO_ATTACH = "this subs build has no commit/txid route (capability attach_txid is false); see U1(b) in CONTROLLER-DESIGN.md";
export interface ControllerConfig {
  readonly database: string;
  readonly makeJournal: () => ControllerJournal;
  readonly proverLockPath?: string;
  readonly capabilities?: { readonly attachTxid: boolean };
}
function bounded(text: string): string {
  const characters = [...text]; return characters.length <= 2000 ? text : `${characters.slice(0, 2000).join("")} [cut: ${characters.length} characters in all]`;
}
export interface BroadcastReadbackEvidence {
  readonly commitment: Json; readonly delegateNow: Json; readonly mempool: MempoolSpendReadback | null;
  readonly wallet: readonly WalletSpendReadback[]; readonly commitStatus: Json;
}
export interface BroadcastReadbackResult {
  readonly adopted: boolean; readonly acknowledged: boolean; readonly txid: string | null; readonly reason?: string;
  readonly evidence?: BroadcastReadbackEvidence;
}
function validMempoolReadback(value: MempoolSpendReadback | null): void {
  if (value !== null && (!hash(value.txid) || !["mempool", "mempool_spend_without_root"].includes(value.location)))
    refuse("invalid mempool broadcast readback", "invalid");
}
function validWalletReadback(value: readonly WalletSpendReadback[]): void {
  if (value.length > 50 || value.some(row => !hash(row.txid) ||
      row.blockHeight !== null && (!Number.isSafeInteger(row.blockHeight) || row.blockHeight < 0) || typeof row.rootSeen !== "boolean"))
    refuse("invalid wallet broadcast readback", "invalid");
  for (const row of value) jsonValue(row.events);
}

function validTip(value: { readonly height: number; readonly hash: string }): void {
  if (!Number.isSafeInteger(value.height) || value.height < 0 || !hash(value.hash)) refuse("invalid commitment observation tip", "invalid");
}
function validPosition(value: { readonly height: number; readonly depth: number } | null): void {
  if (value !== null && (!Number.isSafeInteger(value.height) || value.height < 0 ||
      !Number.isSafeInteger(value.depth) || value.depth < 0)) refuse("invalid commitment transaction position", "invalid");
}


interface PublicationRow { readonly oid: string; readonly handle: string; readonly state: string; readonly publish_status: string | null }
function publicationRows(entries: readonly import("./journal.ts").ControllerEvent[], bid: string): Map<string, PublicationRow> {
  let rows: PublicationRow[] = [];
  for (const event of entries) {
    if (event.kind !== "publication") continue;
    if (Object.keys(event).sort().join() !== "bid,handles,kind,seq" || typeof event.bid !== "string" ||
        !Array.isArray(event.handles) || event.handles.length > 10_000) refuse("invalid controller publication history", "invalid");
    const next: PublicationRow[] = [], seen = new Set<string>();
    for (const value of event.handles) {
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join() !== "handle,oid,publish_status,state")
        refuse("invalid controller publication row", "invalid");
      const row = value as Record<string, unknown>;
      if (typeof row.oid !== "string" || !/^o[1-9][0-9]{0,15}$/.test(row.oid) || seen.has(row.oid) || !canonicalHandle(row.handle) ||
          !["outstanding", "published", "delivered"].includes(String(row.state)) ||
          (row.publish_status !== null && typeof row.publish_status !== "string")) refuse("invalid controller publication row", "invalid");
      seen.add(row.oid); next.push({ oid: row.oid, handle: row.handle, state: String(row.state), publish_status: row.publish_status as string | null });
    }
    if (event.bid === bid) rows = next;
  }
  return new Map(rows.map(row => [row.oid, row]));
}
function publicationData(rows: readonly PublicationRow[]) {
  return rows.map(row => ({ oid: row.oid, handle: row.handle, state: row.state, publish_status: row.publish_status }));
}

/** Development kernel for a preexisting checkpointed bound batch. No native setup,
 * polling, readback, deployment or runner selection is supplied. */
export class BoundController {
  private readonly db: BatchDatabase;
  private readonly journal: ControllerJournal;
  private readonly ports: ControllerPorts;
  private readonly policy: RebuildPolicy;
  private readonly releases: KnownUnsentRelease;
  private readonly preparation: BatchPreparation;
  private readonly queue = Semaphore.makeUnsafe(1);
  readonly capabilities: { readonly attach_txid: boolean };
  private constructor(config: ControllerConfig, ports: ControllerPorts) {
    const db = new BatchDatabase(config.database);
    try {
      // The factory and startup replay run only while lifetime flock is held.
      this.journal = config.makeJournal();
      try { upgradeAbortHistory(this.journal); }
      catch (error) { if (!(error instanceof ControllerError) || error.code !== "unavailable") throw error; }
      settleRestart(db, this.journal);
      this.db = db; this.ports = ports;
      this.capabilities = { attach_txid: config.capabilities?.attachTxid === true };
      this.policy = new RebuildPolicy(this.journal, ports.height);
      this.releases = new KnownUnsentRelease(db, this.journal, ports, this.policy);
      this.preparation = new BatchPreparation(db, this.journal, this.policy, ports.preparation);
      this.preparation.checkpointPorts = ports.checkpoint;
    } catch (error) { db.close(); throw error; }
  }
  static open(config: ControllerConfig, ports: ControllerPorts) {
    return Effect.acquireRelease(checked("open", () => new BoundController(config, ports)), controller => Effect.sync(() => controller.db.close()));
  }
  batch(bid: string): Result<Batch> { return checked("read batch", () => this.db.get(bid)); }
  requireIdlePreparation(): Result<null> {
    return checked("require idle preparation", () => { requirePreparationIdle(this.journal); return null; });
  }
  alerts() { return checked("read alerts", () => this.db.alerts()); }
  freeze(space: string, members?: readonly string[]): Result<Batch> { return this.queue.withPermit(this.preparation.freeze(space, members)); }
  stage(bid: string): Result<Batch> { return this.queue.withPermit(this.preparation.stage(bid)); }
  abortPreparation(bid: string): Result<Batch> { return this.queue.withPermit(this.preparation.abort(bid)); }
  commitLocal(bid: string): Result<Batch> { return this.queue.withPermit(this.preparation.commit(bid)); }
  prove(bid: string): Result<Batch> { return this.queue.withPermit(this.preparation.prove(bid)); }
  checkpoint(bid: string) { return this.queue.withPermit(this.preparation.checkpoint(bid)); }
  /** Attended freeze/stage/local/prove/checkpoint sequence. Effects are not fused;
   * every transition remains independently durable and restart-visible. */
  prepare(space: string, members?: readonly string[]) {
    const self = this; return Effect.gen(function* () {
      const frozen = yield* self.freeze(space, members);
      yield* self.stage(frozen.bid); yield* self.commitLocal(frozen.bid); yield* self.prove(frozen.bid);
      return yield* self.checkpoint(frozen.bid);
    });
  }
  /** Resume the existing identity under controller ownership. Never freeze
   * another batch, enter issuance or send a transaction here. */
  continuePreparation(bid: string, expectedSpace?: string) {
    const self = this;
    return Effect.gen(function* () {
      let batch = yield* self.batch(bid);
      if (expectedSpace !== undefined && batch.space !== expectedSpace)
        return yield* checked("confirm preparation space", () => refuse("batch space changed before continuation"));
      if (batch.state === "frozen") batch = yield* self.queue.withPermit(self.preparation.stage(bid, true));
      if (batch.state === "staged") batch = yield* self.commitLocal(bid);
      if (batch.state === "committed_local") batch = yield* self.prove(bid);
      if (batch.state === "proved") return yield* self.checkpoint(bid);
      if (batch.state !== "checkpointed")
        return yield* checked("confirm continuable batch", () => refuse("no preparation continuation is available"));
      return { batch: yield* self.repairCheckpointAcknowledgment(bid), snapshot: null };
    });
  }
  inspectCheckpoint(bid: string): Result<Batch> {
    const self = this; return self.queue.withPermit(Effect.gen(function* () {
      const current = yield* self.readJournal(); const b = yield* self.batch(bid);
      yield* checked("validate checkpoint inspection", () => {
        if (b.state !== "checkpointed" || b.intent || possibleSend(b) || b.recovery_paused || !b.root) refuse("batch is not an available checkpoint");
        const acked = current.get(bid);
        if (!acked || acked.state !== "checkpointed" || !sameIdentity(b, acked) || acked.intent || acked.attempted ||
            acked.entry_key && b.entry_key !== acked.entry_key)
          refuse("controller checkpoint is not acknowledged in the live journal; reopen and reconcile", "restore_required");
      });
      yield* checked("require finished recovery before checkpoint inspection", () => self.db.requireRecoveryReady());
      return yield* self.preparation.inspectCheckpoint(bid);
    }));
  }
  /** Repair exactly one crash window: the database reached checkpointed after
   * post-restart validation, but the matching journal append was lost. The
   * repair rereads the live native commitment before appending; anything else
   * remains explicit recovery. */
  repairCheckpointAcknowledgment(bid: string): Result<Batch> {
    const self = this; return self.queue.withPermit(Effect.gen(function* () {
      const current = yield* self.readJournal(); const b = yield* self.batch(bid);
      const acked = current.get(bid);
      if (acked?.state === "checkpointed" && sameIdentity(b, acked)) {
        yield* checked("validate repaired checkpoint state", () => {
          if (b.state !== "checkpointed" || b.intent || possibleSend(b) || b.recovery_paused || !b.root) refuse("batch is not an available checkpoint");
        });
        return yield* self.preparation.inspectCheckpoint(bid);
      }
      yield* checked("validate repairable checkpoint acknowledgment gap", () => {
        if (b.state !== "checkpointed" || b.intent || possibleSend(b) || b.recovery_paused || !b.root ||
            !acked || acked.state !== "proved" || !sameIdentity(b, acked) || acked.intent || possibleSend(acked))
          refuse("checkpoint acknowledgment is missing outside the repairable interruption window", "restore_required");
      });
      yield* checked("require finished recovery before checkpoint repair", () => self.db.requireRecoveryReady());
      yield* self.preparation.inspectCheckpoint(bid);
      yield* checked("acknowledge repaired checkpoint", () => self.journal.append(b));
      const repaired = yield* self.readJournal();
      yield* checked("confirm durable checkpoint repair", () => {
        const now = repaired.get(bid);
        if (!now || now.state !== "checkpointed" || !sameIdentity(b, now)) refuse("checkpoint repair was not durable", "unavailable");
      });
      return yield* self.batch(bid);
    }));
  }
  releaseUnsent(bid: string, failed: readonly string[], bindingFailure = false): Result<string | null> {
    return this.queue.withPermit(this.releases.release(bid, failed, bindingFailure));
  }
  resumeRelease(bid: string): Result<string | null> { return this.queue.withPermit(this.releases.resume(bid)); }
  rollbackLocal(bid: string): Result<string | null> {
    const self = this; return self.queue.withPermit(Effect.gen(function* () {
      const b = yield* self.batch(bid);
      yield* checked("validate rollback abort history", () => {
        if (preparationHistory(self.journal.entries()).aborted.has(bid))
          refuse("preparation was aborted; only abort completion may resume", "restore_required");
      });
      if (self.ports.registry.boundEntries ?? true) return yield* self.releases.release(bid, b.members);
      yield* self.readJournal();
      yield* checked("validate legacy rollback", () => {
        if (!["frozen", "staged", "committed_local", "proved", "checkpointed"].includes(b.state) || b.intent || possibleSend(b))
          refuse("never roll back a commitment that may have escaped");
        if (!self.ports.release) refuse("native release ports are not configured", "unavailable");
      });
      yield* self.ports.release!.rollback(b.space);
      return yield* checked("record legacy rollback", () => {
        const value = self.db.patch(bid, { state: "rebuilt", intent: 0 }); appendIfAvailable(self.journal, value); return null;
      });
    }));
  }
  readback(bid: string): Result<BroadcastReadbackResult> {
    const self = this; return self.queue.withPermit(Effect.gen(function* () {
      yield* checked("require idle preparation before readback", () => requirePreparationIdle(self.journal));
      const b = yield* self.batch(bid);
      if (b.state !== "broadcast_uncertain") return { adopted: false, acknowledged: false, txid: null, reason: "not uncertain" };
      const ports = yield* checked("require broadcast readback ports", () =>
        self.ports.readback ?? refuse("broadcast readback ports are not configured", "unavailable"));
      const root = yield* checked("validate uncertain broadcast identity", () => {
        if (!b.root || !outpoint(b.delegate_in)) refuse("uncertain broadcast lacks readback identity", "invalid");
        return b.root;
      });
      const delegate = b.delegate_in!;
      const commitment = yield* ports.onchainCommitment(b.space, root);
      const delegateNow = yield* ports.liveDelegate(b.space);
      const mempool = yield* ports.mempoolSpendWithRoot(delegate, root);
      const wallet = yield* ports.walletSpendWithRoot(delegate, root);
      const commitStatus = yield* ports.commitStatus(b.space);
      yield* checked("validate broadcast readback evidence", () => {
        jsonValue(commitment); jsonValue(delegateNow); jsonValue(commitStatus); validMempoolReadback(mempool); validWalletReadback(wallet);
      });
      const positive = new Set<string>();
      if (mempool?.location === "mempool") positive.add(mempool.txid);
      for (const spend of wallet) if (spend.rootSeen) positive.add(spend.txid);
      const evidence = { commitment, delegateNow, mempool, wallet, commitStatus };
      if (positive.size > 1) return { adopted: false, acknowledged: false, txid: null, reason: "conflicting positive readback evidence", evidence };
      const txid = positive.size ? [...positive][0]! : null;
      if (txid === null) return { adopted: false, acknowledged: false, txid, evidence };
      const answer = JSON.stringify({ adopted: txid });
      const acknowledged = yield* checked("acknowledge broadcast readback adoption", () => {
        try { self.journal.append(batchRecord({ ...b, state: "broadcast", txid, answer })); return true; }
        catch (error) { if (error instanceof ControllerError && error.code === "unavailable") return false; throw error; }
      });
      if (!acknowledged)
        return { adopted: false, acknowledged, txid, reason: "positive readback evidence was not acknowledged; remains uncertain", evidence };
      let adopted = yield* checked("adopt broadcast readback locally", () =>
        self.db.patch(bid, { state: "broadcast", txid, answer }));
      adopted = yield* self.captureSigned(adopted);
      return { adopted: true, acknowledged, txid, evidence };
    }));
  }
  private commitmentFacts(b: Batch): Result<CommitmentObservationFacts> {
    const self = this; return Effect.gen(function* () {
      const ports = yield* checked("require commitment observation ports", () =>
        self.ports.commitment ?? refuse("commitment observation ports are not configured", "unavailable"));
      for (let attempt = 0; attempt < 3; attempt++) {
        const start = yield* ports.coreTip(); yield* checked("validate commitment tip", () => validTip(start));
        const spacedStart = yield* ports.spacedTip();
        yield* checked("validate spaced commitment tip", () => { if (!hash(spacedStart.hash)) refuse("invalid spaced commitment tip", "invalid"); });
        if (spacedStart.hash !== start.hash) continue;
        const position = yield* ports.transactionPosition(b.txid!);
        yield* checked("validate commitment transaction position", () => validPosition(position));
        const root = yield* ports.commitmentRoot(b.space, b.root!);
        yield* checked("validate commitment root readback", () => {
          if (root !== null && (!hash(root.root) || !Number.isSafeInteger(root.height) || root.height < 0))
            refuse("invalid commitment root readback", "invalid");
        });
        const anchor = yield* ports.newestRootAnchor();
        yield* checked("validate commitment anchor", () => {
          if (anchor !== null && (!Number.isSafeInteger(anchor) || anchor < 0)) refuse("invalid commitment anchor height", "invalid");
        });
        const end = yield* ports.coreTip(); yield* checked("validate commitment end tip", () => validTip(end));
        const spacedEnd = yield* ports.spacedTip();
        yield* checked("validate spaced commitment end tip", () => { if (!hash(spacedEnd.hash)) refuse("invalid spaced commitment tip", "invalid"); });
        if (end.height !== start.height || end.hash !== start.hash || spacedEnd.hash !== start.hash) continue;
        yield* checked("validate commitment heights against the closing tip", () => {
          if (position !== null && position.height > end.height || root !== null && root.height > end.height ||
              anchor !== null && anchor > end.height) refuse("impossible commitment observation height", "invalid");
        });
        if (position !== null && position.depth !== end.height - position.height) continue;
        const minedHeight = position?.height ?? null;
        return { txid: b.txid!, tipHeight: end.height, tipHash: end.hash, minedHeight,
          rootHeight: minedHeight !== null && root?.root === b.root && root.height === minedHeight ? minedHeight : null,
          anchorHeight: anchor };
      }
      return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "Core/spaced changed during commitment observation; retry" }));
    });
  }
  private supersessionProgress(b: Batch): Result<"superseded" | null> {
    const self = this;
    return Effect.gen(function* () {
      if (!self.ports.registry.supersessionStatus) return null;
      yield* self.readJournal();
      const status = yield* self.ports.registry.supersessionStatus(b);
      if (!status.acknowledged) {
        return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "supersession history not acknowledged; progress withheld" }));
      }
      const proof = status.proof;
      if (proof && proof.active) {
        const updated = yield* checked("record controller supersession", () => self.db.patch(b.bid, { state: "superseded", mined_height: null }));
        yield* checked("acknowledge controller supersession", () => self.journal.append(updated));
        return "superseded" as const;
      }
      if (proof && b.state === "superseded") {
        yield* checked("record supersession reversal", () => self.db.supersessionReversed(b.bid, proof.conflictTxid));
      }
      if (proof) {
        yield* checked("acknowledge supersession reversal", () => self.journal.append(self.db.get(b.bid)));
      }
      if (status.conflicted) {
        return yield* Effect.fail(new ControllerError({
          code: "refused",
          message: "supersession reversal has conflicting or cancelled members; manual recovery required",
        }));
      }
      return null;
    });
  }
  private supersessionFacts(b: Batch, conflictTxid: string): Result<Omit<SupersessionProofInput, "revision">> {
    const self = this;
    return Effect.gen(function* () {
      const ports = yield* checked("require supersession chain ports", () => {
        if (!hash(conflictTxid) || conflictTxid === b.txid || !b.raw || !b.txid || !b.root || !outpoint(b.delegate_in)) {
          refuse("supersession needs different conflict and journaled original bytes");
        }
        return self.ports.supersession ?? refuse("supersession chain ports are not configured", "unavailable");
      });
      for (let attempt = 0; attempt < 3; attempt++) {
        const start = yield* ports.coreTip();
        yield* checked("validate supersession start tip", () => validTip(start));
        const spacedStart = yield* ports.spacedTip();
        if (spacedStart.hash !== start.hash) continue;
        const original = yield* ports.decodeRawTransaction(b.raw!);
        const tx = yield* ports.getRawTransaction(conflictTxid);
        const blockHash = tx.blockhash ?? null;
        if (!blockHash || !hash(blockHash)) {
          return yield* Effect.fail(new ControllerError({ code: "refused", message: "conflict is not mined; locks retained" }));
        }
        const header = yield* ports.getBlockHeader(blockHash);
        const spendsDelegate = (decoded: { readonly vin: readonly { readonly txid: string; readonly vout: number }[] }) =>
          Array.isArray(decoded.vin) && decoded.vin.some(vin => `${vin.txid}:${vin.vout}` === b.delegate_in);
        yield* checked("validate conflict and original commitment spend", () => {
          if (original.txid !== b.txid || tx.txid !== conflictTxid || !spendsDelegate(original) || !spendsDelegate(tx)) {
            refuse("transactions do not conflict on the bound delegate");
          }
          const carriesRoot = Array.isArray(original.vout) && original.vout.some(out => {
            const hexScript = out?.scriptPubKey?.hex;
            return typeof hexScript === "string" && hexScript.startsWith("6a") && hexScript.includes(b.root!);
          });
          if (!carriesRoot) refuse("original transaction does not carry the bound root");
          if (typeof header.height !== "number" || !Number.isSafeInteger(header.height) || header.height < 0 ||
              typeof header.confirmations !== "number" || !Number.isSafeInteger(header.confirmations) || header.confirmations < 6) {
            refuse("conflict is not settled; locks retained");
          }
        });
        const activeBlock = yield* ports.getBlockHash(header.height);
        const rootOnChain = yield* ports.onchainCommitment(b.space, b.root!);
        yield* checked("validate active conflict block and Spaces root exclusion", () => {
          if (activeBlock !== blockHash || rootOnChain !== null) {
            refuse("conflict is not active or Spaces still includes the old root");
          }
        });
        const end = yield* ports.coreTip();
        yield* checked("validate supersession end tip", () => validTip(end));
        const spacedEnd = yield* ports.spacedTip();
        if (end.height !== start.height || end.hash !== start.hash ||
            end.height - header.height + 1 !== header.confirmations || spacedEnd.hash !== start.hash) {
          continue;
        }
        return {
          txid: b.txid!,
          originalRaw: b.raw!,
          conflictTxid,
          blockHash,
          height: header.height,
          tipHeight: start.height,
          tipHash: start.hash,
        };
      }
      return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "Core/spaced changed during supersession observation; retry" }));
    });
  }
  private watchObserved(bid: string): Result<string> {
    const self = this; return Effect.gen(function* () {
      yield* self.readJournal();
      let b = yield* self.batch(bid);
      if (b.state === "superseded" && !self.ports.registry.supersessionStatus) return "superseded";
      if (!["broadcast", "broadcast_uncertain", "mined", "final", "superseded"].includes(b.state) || !b.txid) return b.state;
      b = yield* self.captureSigned(b);
      if ((yield* self.supersessionProgress(b)) === "superseded") return "superseded";
      b = yield* self.batch(bid);
      yield* checked("validate bound commitment watch", () => {
        if (!b.entry_key || !b.attempted || !b.intent || !b.root) refuse("commitment has no bound attempted intent");
        if (!self.ports.registry.commitmentStatus || !self.ports.registry.reportCommitment)
          refuse("commitment registry ports are not configured", "unavailable");
      });
      const current = yield* self.ports.registry.commitmentStatus!(b);
      yield* checked("validate commitment transaction identity", () => {
        if (current.observation && current.observation.txid !== b.txid) refuse("commitment transaction differs from controller", "invalid");
      });
      if (!current.acknowledged)
        return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "commitment history not currently acknowledged; watch withheld" }));
      const facts = yield* self.commitmentFacts(b);
      yield* checked("acknowledge commitment observation intent", () => self.journal.appendEvent("commitment_observation", {
        version: 1, bid, entry_key: b.entry_key, root: b.root, members: [...b.members], delegate: b.delegate_in,
        expected_revision: current.revision, observation: facts as unknown as Json }));
      const receipt = yield* self.ports.registry.reportCommitment!(b, current.revision, facts);
      if (!receipt.acknowledged)
        return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "commitment observation not acknowledged; controller progress withheld" }));
      const phase = receipt.observation!.phase, finalityLost = b.state === "final" && phase !== "final";
      const updated = yield* checked("record commitment phase", () =>
        self.db.commitmentPhase(bid, phase, facts.minedHeight, finalityLost, `commitment phase ${phase} at ${facts.tipHash}`));
      yield* checked("acknowledge controller commitment progress", () => self.journal.append(updated));
      return phase;
    });
  }
  watch(bid: string): Result<string> {
    const self = this; return self.queue.withPermit(self.watchObserved(bid));
  }
  certificateStatus(bid: string): Result<string> {
    const self = this; return self.queue.withPermit(Effect.gen(function* () {
      const b = yield* self.batch(bid);
      if (b.state !== "final") return "not_final";
      if (!self.ports.registry.commitmentStatus) return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "commitment registry ports are not configured" }));
      const current = yield* self.ports.registry.commitmentStatus(b);
      yield* checked("validate commitment transaction identity", () => {
        if (current.observation && current.observation.txid !== b.txid) refuse("commitment transaction differs from controller", "invalid");
      });
      if (!current.acknowledged) return "observation_unconfirmed";
      if (!current.observation || current.observation.phase !== "final") return "not_final";
      if (!current.observation.covered) return "awaiting_anchor";
      if (!self.ports.registry.journalOk || !self.ports.registry.certificateEvidence)
        return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "certificate evidence ports are not configured" }));
      let verified = true;
      for (const member of b.members) {
        const order = yield* self.ports.registry.order(b, member), evidence = yield* self.ports.registry.journalOk(b, member);
        if (!["ready", "fulfilled"].includes(order.status) || evidence.status !== order.status ||
            !evidence.acknowledged || !evidence.certificateValid || !evidence.certificateAcknowledged ||
            evidence.commitmentRevision !== current.revision) { verified = false; break; }
      }
      if (!verified) return "awaiting_certificate_verification";
      const refreshed = yield* self.ports.registry.certificateEvidence(b);
      if (!refreshed.acknowledged || refreshed.revision !== current.revision ||
          refreshed.members.some(member => !["ready", "fulfilled"].includes(member.status) ||
            !member.certificateValid || !member.certificateAcknowledged)) return "awaiting_certificate_verification";
      return "verified";
    }));
  }
  verifyCertificates(bid: string): Result<Record<string, { readonly handle: string; readonly ok: boolean; readonly stored: boolean }>> {
    const self = this; return Effect.gen(function* () {
      yield* self.watch(bid);
      const b = yield* self.batch(bid);
      yield* checked("require final commitment before certificate verification", () => {
        if (b.state !== "final" || b.mined_height === null || !b.root) refuse("not final");
        if (!self.ports.certificates || !self.ports.registry.acceptCertificate || !self.ports.registry.commitmentStatus)
          refuse("certificate verification ports are not configured", "unavailable");
      });
      const current = yield* self.ports.registry.commitmentStatus!(b);
      yield* checked("validate certificate commitment observation", () => {
        if (!current.acknowledged || !current.observation || current.observation.phase !== "final" || !current.observation.covered ||
            current.observation.txid !== b.txid) refuse("certificate observation not confirmed and covered");
      });
      const observed = current.observation!, ports = self.ports.certificates!;
      const anchors = yield* ports.anchors();
      yield* checked("validate certificate anchors", () => jsonValue(anchors));
      const results: Record<string, { readonly handle: string; readonly ok: boolean; readonly stored: boolean }> = {};
      for (const member of b.members) {
        const order = yield* self.ports.registry.order(b, member);
        const certificateFailed = (): never => { self.db.certificateFailed(bid, order.name, ":" + createHash("sha256").update(message).digest("hex")); return refuse("certificate verification failed"); };
        const fetched = yield* ports.message(order.name), message = new Uint8Array(fetched);
        yield* checked("validate certificate message bytes", () => {
          if (message.length < 1 || message.length > 1_048_576) refuse("certificate message exceeds its bound or is empty", "invalid");
        });
        const verified = yield* ports.verify(new Uint8Array(message), structuredClone(anchors));
        if (verified && typeof verified === "object" && verified.exitCode === 1 && verified.verified === false && typeof verified.error === "string") {
          self.db.certificateFailed(bid, order.name, ":" + createHash("sha256").update(message).digest("hex"));
          results[member] = { handle: order.name, ok: false, stored: false };
          continue;
        }
        const positiveZones = verified && typeof verified === "object" && Array.isArray(verified.zones) ? verified.zones : [];
        const positiveZone = positiveZones.filter(row => row && typeof row === "object" && !Array.isArray(row) && row.handle === order.name);
        if (verified && typeof verified === "object" && verified.exitCode === 0 && verified.verified === true &&
            positiveZone.length === 1 && positiveZone[0]!.script_pubkey !== order.recipient_spk) {
          self.db.certificateFailed(bid, order.name, ":" + createHash("sha256").update(message).digest("hex"));
          results[member] = { handle: order.name, ok: false, stored: false };
          continue;
        }
        let root = "", height = -1, sovereignty = "";
        yield* checked("validate certificate verification", () => {
          if (!verified || typeof verified !== "object") certificateFailed();
          if ((verified.exitCode !== 0 || verified.verified !== true) && verified.zones === undefined) certificateFailed();
          if (!Array.isArray(verified.zones) || verified.zones.length > 10_000 ||
              verified.zones.some(row => !row || typeof row !== "object" || Array.isArray(row)))
            refuse("invalid certificate verifier zones", "invalid");
          const matching = verified.zones.filter(row => row.handle === order.name), spaces = verified.zones.filter(row => row.handle === b.space);
          const zone = matching.length === 1 ? matching[0] : undefined, space = spaces.length === 1 ? spaces[0] : undefined;
          if (verified.exitCode !== 0 || verified.verified !== true || !zone || zone.script_pubkey !== order.recipient_spk ||
              typeof zone.sovereignty !== "string" || !space || !hash(space.commitment_root) ||
              !Number.isSafeInteger(space.commitment_height) || (space.commitment_height as number) < 0)
            certificateFailed();
          root = space.commitment_root; height = space.commitment_height; sovereignty = zone.sovereignty;
        });
        yield* checked("validate the batch root before certificate acceptance", () => {
          if (observed.rootHeight !== b.mined_height) certificateFailed();
          if (root === b.root ? height !== b.mined_height : height <= b.mined_height!) certificateFailed();
        });
        if (root !== b.root) {
          const inclusion = yield* self.ports.commitment!.commitmentRoot(b.space, root);
          const included = inclusion?.root === root && inclusion.height === height;
          const final = observed.tipHeight - height >= 150;
          const covered = observed.anchorHeight !== null && observed.anchorHeight - height >= 144;
          yield* checked("validate later certificate root inclusion and coverage", () => {
            if (!included) certificateFailed();
            if ((!final || !covered) && !["sovereign", "pending"].includes(sovereignty)) certificateFailed();
          });
          if (!final || !covered)
            return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "certificate root is not final and covered" }));
        }
        yield* checked("validate certificate sovereignty", () => {
          if (sovereignty !== "sovereign") certificateFailed();
        });
        const fresh = yield* self.commitmentFacts(b);
        yield* checked("compare certificate chain continuity", () => {
          for (const key of ["txid", "tipHeight", "tipHash", "minedHeight", "rootHeight", "anchorHeight"] as const)
            if (fresh[key] !== observed[key]) refuse("chain changed during certificate verification; observe and retry");
        });
        const digest = createHash("sha256").update(message).digest("hex");
        yield* checked("acknowledge certificate verification intent", () => self.journal.appendEvent("certificate_verification", {
          version: 1, bid, oid: member, entry_key: b.entry_key, revision: current.revision, root, height, digest, length: message.length }));
        const receipt = yield* self.ports.registry.acceptCertificate!(b, current.revision, member, root, height, message);
        if (!receipt.acknowledged)
          return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "certificate not acknowledged; readiness withheld" }));
        results[member] = { handle: order.name, ok: true, stored: true };
      }
      return results;
    });
  }

  enrollPublication(bid: string): Result<{ readonly added: readonly string[]; readonly rows: readonly PublicationRow[] }> {
    const self = this; return self.queue.withPermit(Effect.gen(function* () {
      yield* checked("require idle preparation before publication enrollment", () => requirePreparationIdle(self.journal));
      const b = yield* self.batch(bid);
      yield* checked("validate ordinary postsend publication enrollment", () => {
        if (!["broadcast", "mined", "final"].includes(b.state) || !b.txid || !b.root || !b.entry_key)
          refuse("publication enrollment requires an ordinary bound postsend commitment", "invalid");
      });
      const entries = yield* checked("journal read", () => self.journal.entries());
      const existing = publicationRows(entries, bid);
      yield* checked("validate publication enrollment history", () => {
        if ([...existing.keys()].some(oid => !b.members.includes(oid))) refuse("invalid controller publication history", "invalid");
      });
      const rows = new Map(existing), added: string[] = [];
      for (const oid of b.members) {
        const order = yield* self.ports.registry.order(b, oid), row = rows.get(oid);
        yield* checked("validate publication member enrollment", () => {
          if (row && row.handle !== order.name) refuse("publication handle differs from the bound order", "invalid");
        });
        if (!row && order.status === "ready") {
          rows.set(oid, { oid, handle: order.name, state: "outstanding", publish_status: null }); added.push(oid);
        }
      }
      const ordered = b.members.map(oid => rows.get(oid)).filter((row): row is PublicationRow => !!row);
      yield* checked("acknowledge publication enrollment", () => self.journal.appendEvent("publication", { bid, handles: publicationData(ordered) }));
      return { added, rows: ordered };
    }));
  }

  publish(bid: string, chunk: readonly string[]): Result<{ readonly called: boolean; readonly why?: string;
    readonly publish_status?: Readonly<Record<string, string | null>>; readonly final?: readonly string[] }> {
    const self = this; return self.queue.withPermit(Effect.gen(function* () {
      yield* checked("validate publication chunk", () => {
        if (!Array.isArray(chunk) || chunk.length > 100 || new Set(chunk).size !== chunk.length ||
            chunk.some(oid => typeof oid !== "string" || !/^o[1-9][0-9]{0,15}$/.test(oid))) refuse("invalid publication members", "invalid");
      });
      yield* checked("require idle preparation before publication", () => requirePreparationIdle(self.journal));
      const original = yield* self.batch(bid);
      if (chunk.length === 0) return { called: false as const, why: "empty chunk" };
      yield* checked("validate ordinary postsend publication state", () => {
        if (!["broadcast", "mined", "final"].includes(original.state) || !original.txid || !original.root || !original.entry_key)
          refuse("publication requires an ordinary bound postsend commitment", "invalid");
      });
      yield* checked("validate publication membership", () => {
        if (chunk.some(oid => !original.members.includes(oid))) refuse("invalid publication members", "invalid");
        if (!self.ports.publication || !self.ports.registry.deliveryStatus || !self.ports.registry.commitmentStatus)
          refuse("publication ports are not configured", "unavailable");
      });
      const entries = yield* checked("journal read", () => self.journal.entries());
      const rows = publicationRows(entries, bid);
      for (const oid of chunk) {
        const row = rows.get(oid), order = yield* self.ports.registry.order(original, oid);
        yield* checked("validate publication member binding", () => {
          if (!row || row.handle !== order.name) refuse("invalid publication members", "invalid");
        });
      }
      const targets = chunk.filter(oid => rows.get(oid)?.state === "outstanding");
      if (targets.length === 0) return { called: false as const, why: "no outstanding members" };
      yield* self.watchObserved(bid);
      const b = yield* self.batch(bid), current = yield* self.ports.registry.commitmentStatus!(b);
      if (!current.acknowledged || !current.observation || current.observation.phase !== "final" || !current.observation.covered)
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "publication commitment is not acknowledged, final and covered" }));
      for (const oid of targets) {
        const status = yield* self.ports.registry.deliveryStatus!(b, oid);
        if (!status.acknowledged || status.revision !== current.revision || !status.certificateHash)
          return yield* Effect.fail(new ControllerError({ code: "refused", message: "publication certificate is not currently acknowledged" }));
      }
      const before = yield* self.commitmentFacts(b);
      yield* checked("compare pre-publication chain continuity", () => {
        for (const key of ["txid", "tipHeight", "tipHash", "minedHeight", "rootHeight", "anchorHeight"] as const)
          if (before[key] !== current.observation![key]) refuse("chain changed during publication; observe and retry");
      });
      const currentRows = [...rows.values()];
      yield* checked("acknowledge outstanding publication set", () => self.journal.appendEvent("publication", { bid, handles: publicationData(currentRows) }));
      const label = (handle: string) => handle.split("@", 1)[0]!;
      yield* self.ports.publication!.publish(b.space, targets.map(oid => label(rows.get(oid)!.handle)));
      const statuses: Record<string, string | null> = {}, updated = currentRows.map(row => ({ ...row }));
      for (const oid of targets) {
        const row = rows.get(oid)!, result = yield* self.ports.publication!.status(b.space, label(row.handle));
        yield* checked("validate publication status", () => {
          if (!result || typeof result !== "object" || Array.isArray(result) || Object.keys(result).join() !== "publish_status" ||
              (result.publish_status !== null && typeof result.publish_status !== "string")) refuse("invalid publication status", "invalid");
        });
        statuses[oid] = result.publish_status;
        const target = updated.find(value => value.oid === oid)!;
        target.publish_status = result.publish_status;
        target.state = result.publish_status === "final" ? "published" : "outstanding";
        yield* checked("acknowledge publication result", () => self.journal.appendEvent("publication", { bid, handles: publicationData(updated) }));
      }
      return { called: true as const, publish_status: statuses, final: targets.filter(oid => statuses[oid] === "final") };
    }));
  }

  confirmFulfillment(bid: string, oid: string): Result<{ readonly confirmed: boolean; readonly waiting?: boolean; readonly why?: string; readonly fulfillment?: FulfillmentReceipt }> {
    const self = this; return self.queue.withPermit(Effect.gen(function* () {
      const original = yield* self.batch(bid);
      yield* checked("validate fulfillment member", () => { if (!original.members.includes(oid)) refuse("unknown controller member", "invalid"); });
      const entries = yield* checked("journal read", () => self.journal.entries());
      const rows = publicationRows(entries, bid), row = rows.get(oid);
      if (!row || !["published", "delivered"].includes(row.state) || row.publish_status !== "final")
        return { confirmed: false, why: "not published" };
      if (!self.ports.registry.deliveryStatus || !self.ports.registry.fulfillOrder || !self.ports.fulfillment)
        return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "fulfillment ports are not configured" }));
      if (row.state === "delivered") {
        const status = yield* self.ports.registry.deliveryStatus(original, oid);
        if (!status.acknowledged || !status.fulfilled)
          return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "delivered publication is not acknowledged as fulfilled; reconciliation required" }));
        return { confirmed: true as const, fulfillment: { oid, entry: original.entry_key!, fulfilled: true as const, acknowledged: true as const } };
      }
      yield* self.watchObserved(bid);
      const b = yield* self.batch(bid), order = yield* self.ports.registry.order(b, oid);
      yield* checked("validate final publication binding", () => { if (order.name !== row.handle) refuse("publication handle differs from the bound order", "invalid"); });
      const current = yield* self.ports.registry.commitmentStatus!(b);
      if (!current.acknowledged || !current.observation || current.observation.phase !== "final" || !current.observation.covered)
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "fulfillment commitment is not acknowledged, final and covered" }));
      const status = yield* self.ports.registry.deliveryStatus(b, oid);
      if (!status.acknowledged || status.revision !== current.revision || !status.certificateHash)
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "fulfillment certificate is not currently acknowledged" }));
      const before = yield* self.commitmentFacts(b);
      yield* checked("compare pre-lookup chain continuity", () => {
        for (const key of ["txid", "tipHeight", "tipHash", "minedHeight", "rootHeight", "anchorHeight"] as const)
          if (before[key] !== current.observation![key]) refuse("chain changed during fulfillment; observe and retry");
      });
      const found = yield* self.ports.fulfillment.lookup(row.handle);
      const relay = yield* checked("validate relay delivery evidence", () => {
        if (!found || typeof found !== "object" || typeof found.exitCode !== "number" || !Number.isSafeInteger(found.exitCode) ||
            !Array.isArray(found.zones) || found.zones.length > 10_000 ||
            found.zones.some(row => !row || typeof row !== "object" || Array.isArray(row)) || !hash(found.proofHash))
          refuse("invalid relay delivery evidence", "invalid");
        const matching = found.zones.filter(zone => zone.handle === row.handle), spaces = found.zones.filter(zone => zone.handle === b.space);
        const zone = matching.length === 1 ? matching[0] : undefined, space = spaces.length === 1 ? spaces[0] : undefined;
        if (!zone || !space) return { matched: false as const };
        return { matched: found.exitCode === 0 && found.verified === true && zone.script_pubkey === order.recipient_spk &&
          (zone.sovereignty === "sovereign" || zone.sovereignty === "pending") && hash(space.commitment_root) && Number.isSafeInteger(space.commitment_height) &&
          (space.commitment_height as number) >= 0, zone, space };
      });
      if (!relay.matched) return { confirmed: false, why: "verified lookup does not match" };
      const relayRoot = relay.space!.commitment_root!, relayHeight = relay.space!.commitment_height!;
      const originalHeight = current.observation!.minedHeight;
      if (originalHeight === null || (relayRoot === b.root ? relayHeight !== originalHeight : relayHeight <= originalHeight))
        return { confirmed: false, why: "relay root height differs from the bound commitment" };
      if (relayRoot !== b.root) {
        const included = yield* self.ports.commitment!.commitmentRoot(b.space, relayRoot);
        if (!included || included.root !== relayRoot || included.height !== relayHeight)
          return { confirmed: false, why: "relay root inclusion does not match" };
      }
      const after = yield* self.commitmentFacts(b);
      yield* checked("compare post-lookup chain continuity", () => {
        for (const key of ["txid", "tipHeight", "tipHash", "minedHeight", "rootHeight", "anchorHeight"] as const)
          if (after[key] !== current.observation![key]) refuse("chain changed during fulfillment; observe and retry");
      });
      if (relay.zone!.sovereignty !== "sovereign" || after.tipHeight - relayHeight < 150 ||
          after.anchorHeight === null || after.anchorHeight - relayHeight < 144)
        return { confirmed: false, waiting: true, why: "relay root is not final, covered and sovereign" };
      const published = [...rows.values()];
      yield* checked("acknowledge final publication state", () => self.journal.appendEvent("publication", { bid, handles: publicationData(published) }));
      yield* checked("acknowledge verified delivery intent", () => self.journal.appendEvent("verified_delivery", {
        bid, oid, entry_key: b.entry_key!, revision: current.revision, certificate_hash: status.certificateHash!,
        root: relayRoot, height: relayHeight, proof_hash: found.proofHash }));
      const fulfillment = yield* self.ports.registry.fulfillOrder(b, current.revision, oid, status.certificateHash, relayRoot, relayHeight, found.proofHash);
      if (!fulfillment.acknowledged)
        return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "fulfillment not acknowledged; local delivery remains outstanding" }));
      const delivered = published.map(value => value.oid === oid ? { ...value, state: "delivered" } : value);
      yield* checked("acknowledge delivered publication state", () => self.journal.appendEvent("publication", { bid, handles: publicationData(delivered) }));
      return { confirmed: true, fulfillment };
    }));
  }

  private rebuild(b: Batch, failed: readonly string[]): Result<Batch> {
    const self = this; return Effect.gen(function* () {
      const successor = yield* self.releases.release(b.bid, failed, true); return yield* self.batch(successor ?? b.bid);
    });
  }
  private readJournal() {
    return checked("journal read", () => {
      upgradeAbortHistory(this.journal);
      requirePreparationIdle(this.journal);
      const entries = this.journal.entries(), current = latest(entries);
      this.db.requireRestored(new Set(current.keys()), journalEvidence(entries));
      return current;
    });
  }
  private acknowledge(bid: string) { return checked("journal append", () => this.journal.append(this.db.get(bid))); }
  private uncertain(bid: string, answer: string, reason: string) {
    return checked("record uncertain attempt", () => {
      const value = this.db.uncertain(bid, bounded(answer), reason); appendIfAvailable(this.journal, value); return value;
    });
  }
  private usable(b: Batch, value: Lookup): EntryReceipt {
    const entry = entryReceipt(value, b, true);
    if (!entry.found || !entry.acknowledged) refuse("controller entry is not live and acknowledged; locks retained");
    if (entry.phase === "closed" || !entry.batchable) refuse("controller entry requires known-unsent release; locks retained", "release_required");
    if (entry.phase !== "open") refuse("controller entry is already armed; not sent");
    return entry;
  }
  private armed(b: Batch, value: Lookup): Result<void> {
    const self = this; return Effect.gen(function* () {
      const entry = yield* checked("validate entry", () => entryReceipt(value, b, true));
      if (entry.found && entry.phase === "armed") {
        yield* checked("retain armed entry", () => {
          const value = self.db.uncertain(b.bid, "entry was already armed", "local attempted-send evidence is stale", entry.delegate!);
          appendIfAvailable(self.journal, value);
        });
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "entry already armed; outcome uncertain, not sent" }));
      }
    });
  }
  issue(bid: string, feeRate = 1): Result<Batch> {
    const self = this; return self.queue.withPermit(Effect.gen(function* () {
      const current = yield* self.readJournal(); let b = yield* self.batch(bid);
      yield* self.policy.requireGate();
      yield* checked("validate checkpoint", () => {
        if (b.state !== "checkpointed" || b.intent || possibleSend(b) || b.recovery_paused || !b.root) refuse("batch is not an available checkpoint");
        if (!Number.isFinite(feeRate) || feeRate <= 0) refuse("invalid controller fee rate", "invalid");
        const acked = current.get(bid);
        if (!acked || acked.state !== "checkpointed" || !sameIdentity(b, acked) || acked.intent || acked.attempted ||
            acked.entry_key && b.entry_key !== acked.entry_key)
          refuse("controller checkpoint is not acknowledged in the live journal; reopen and reconcile", "restore_required");
      });
      yield* checked("require finished recovery before issuance", () => self.db.requireRecoveryReady());
      if (!b.entry_key) {
        const failed = yield* self.ports.registry.failing(b, false);
        if (failed.length) return yield* self.rebuild(b, failed);
        b = yield* checked("persist entry identity", () => self.db.patch(bid, { entry_key: randomUUID().replaceAll("-", "") }));
      }
      // No lookup or creation can occur until the identity has durable readback.
      yield* self.acknowledge(bid);
      let entry = yield* self.ports.registry.lookup(b);
      if (!entry.found) {
        const failed = yield* self.ports.registry.failing(b, false);
        if (failed.length) return yield* self.rebuild(b, failed);
        entry = yield* self.ports.registry.enter(b);
      }
      yield* self.armed(b, entry);
      if (entry.found && entry.acknowledged && (entry.phase === "closed" || !entry.batchable))
        return yield* self.rebuild(b, yield* self.ports.registry.failing(b, entry.phase !== "closed"));
      yield* checked("confirm entry", () => self.usable(b, entry));
      const delegate = yield* self.ports.delegate(b.space);
      yield* checked("validate live delegate", () => { if (!outpoint(delegate)) refuse("invalid live controller delegate", "invalid"); });
      yield* self.policy.reset();
      b = yield* checked("persist issuance intent", () => {
        if (!outpoint(delegate)) refuse("invalid live controller delegate", "invalid");
        return self.db.patch(bid, { state: "issuing", intent: 1, delegate_in: delegate, fee_rate: feeRate });
      });
      yield* self.acknowledge(bid); return yield* self.sendFirst(b.bid);
    }));
  }
  resume(bid: string): Result<Batch> {
    const self = this; return self.queue.withPermit(Effect.gen(function* () {
      yield* self.readJournal(); let b = yield* self.batch(bid);
      if (["releasing", "rebuilding", "rebuilt"].includes(b.state) && b.release_failed !== null) {
        const child = yield* self.releases.resume(bid); return yield* self.batch(child ?? bid);
      }
      yield* checked("validate resume", () => {
        if (b.state !== "issuing" || possibleSend(b) || !b.entry_key || b.fee_rate === null || b.recovery_paused)
          refuse("no unattempted controller intent to resume");
      });
      yield* checked("require finished recovery before resuming a send", () => self.db.requireRecoveryReady());
      const entry = yield* self.ports.registry.lookup(b); yield* self.armed(b, entry);
      if (entry.found && entry.acknowledged && (entry.phase === "closed" || !entry.batchable))
        return yield* self.rebuild(b, yield* self.ports.registry.failing(b, entry.phase !== "closed"));
      yield* checked("confirm entry", () => self.usable(b, entry));
      const failed = yield* self.ports.registry.failing(b, true);
      if (failed.length) return yield* self.rebuild(b, failed);
      const delegate = yield* self.ports.delegate(b.space);
      b = yield* checked("refresh issuance intent", () => {
        if (!outpoint(delegate)) refuse("invalid live controller delegate", "invalid");
        return self.db.patch(bid, { intent: 1, delegate_in: delegate });
      });
      yield* self.acknowledge(bid); return yield* self.sendFirst(b.bid);
    }));
  }
  /** Explicit internal send boundary also refuses every second attempt. */
  send(bid: string): Result<Batch> { return this.queue.withPermit(this.sendFirst(bid)); }
  private guard(b: Batch): Result<void> {
    const self = this; return Effect.gen(function* () {
      const acknowledged = (yield* self.readJournal()).get(b.bid);
      yield* checked("confirm controller intent", () => {
        if (!acknowledged || acknowledged.state !== "issuing" || !sameIntent(b, acknowledged)) refuse("controller intent is not live and acknowledged; not sent");
      });
      const raw = yield* self.ports.registry.lookup(b);
      yield* checked("confirm live store locks", () => {
        const entry = entryReceipt(raw, b, true);
        if (!entry.found || !entry.acknowledged || (!b.attempted ? entry.phase !== "open" || !entry.batchable :
          entry.phase !== "armed" || entry.delegate !== b.delegate_in)) refuse("store locks or arm not live and acknowledged; not sent");
      });
    });
  }
  private captureSigned(b: Batch): Result<Batch> {
    const self = this; return Effect.gen(function* () {
      if (!b.txid || (b.raw && b.ancestors)) return b;
      const captured = yield* self.ports.capture(b);
      if (!captured) return b;
      return yield* checked("record signed bytes", () => {
        if (captured.txid !== b.txid || (b.raw !== null && captured.raw !== b.raw) || !/^(?:[0-9a-f]{2})+$/.test(captured.raw) ||
            captured.ancestors.some(pair => pair.length !== 2 || pair[0] === b.txid || !hash(pair[0]) || !/^(?:[0-9a-f]{2})+$/.test(pair[1])) ||
            new Set(captured.ancestors.map(pair => pair[0])).size !== captured.ancestors.length)
          refuse("captured controller transaction identity differs", "invalid");
        const value = self.db.patch(b.bid, { raw: captured.raw, ancestors: JSON.stringify(captured.ancestors) });
        appendIfAvailable(self.journal, value); return value;
      });
    });
  }
  private liveCommitment(b: Batch): Result<void> {
    const self = this; return Effect.gen(function* () {
      const bindings = [];
      for (const member of b.members) bindings.push(yield* self.ports.registry.order(b, member));
      yield* self.preparation.requireLiveCommitment(b, bindings);
    });
  }
  private sendFirst(bid: string): Result<Batch> {
    const self = this; return Effect.gen(function* () {
      let b = yield* self.batch(bid);
      yield* checked("require idle preparation before send", () => requirePreparationIdle(self.journal));
      yield* self.policy.requireGate();
      yield* checked("validate first send", () => {
        if (b.state !== "issuing" || possibleSend(b) || !b.intent || !b.entry_key || !b.root || !outpoint(b.delegate_in) || b.fee_rate === null || b.recovery_paused)
          refuse("controller commitment was already attempted or is unavailable");
      });
      yield* checked("require finished recovery before first send", () => self.db.requireRecoveryReady());
      yield* self.guard(b);
      // The exact native commitment must still be current before the unused
      // attempt is even marked or the one-use store permission is requested.
      yield* self.liveCommitment(b);
      // This durable local flag precedes requesting even the one-use arm.
      b = yield* checked("persist attempt", () => self.db.patch(bid, { attempted: 1 }));
      const permission = yield* self.ports.registry.arm(b).pipe(Effect.matchCause({ onSuccess: value => ({ ok: true as const, value }), onFailure: () => ({ ok: false as const }) }));
      if (!permission.ok) {
        yield* self.uncertain(bid, "broadcast permission has no confirmed answer", "entry arm outcome uncertain");
        return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "entry arm outcome uncertain; not sent" }));
      }
      const valid = yield* checked("validate exclusive arm", () => {
        const receipt = entryReceipt(permission.value, b, false, true);
        return receipt.found && "granted" in receipt && receipt.granted && receipt.acknowledged;
      }).pipe(Effect.matchCause({ onSuccess: value => value, onFailure: () => false }));
      const confirmed = valid && (yield* self.guard(b).pipe(Effect.matchCause({ onSuccess: () => true, onFailure: () => false })));
      if (!confirmed) {
        yield* self.uncertain(bid, "broadcast permission not exclusively confirmed", "entry arm outcome uncertain");
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "broadcast permission unavailable or already consumed; not sent" }));
      }
      const live = yield* self.liveCommitment(b).pipe(Effect.matchCause({ onSuccess: () => true, onFailure: () => false }));
      if (!live) {
        yield* self.uncertain(bid, "live commitment changed after broadcast permission", "post-arm commitment uncertainty");
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "live commitment changed after broadcast permission; not sent" }));
      }
      const response = yield* self.ports.broadcast(b.space, b.fee_rate!).pipe(Effect.matchCause({ onSuccess: value => ({ ok: true as const, value }), onFailure: () => ({ ok: false as const }) }));
      if (!response.ok) return yield* self.uncertain(bid, "no usable broadcast answer", "no answer");
      const answer = response.value;
      let txid: string | undefined;
      try {
        const value = strictJson(answer.body);
        if (answer.status >= 200 && answer.status < 300 && value && typeof value === "object" && !Array.isArray(value) &&
            hash((value as { txid?: unknown }).txid)) txid = (value as { txid: string }).txid;
      } catch { /* Every unusable answer is uncertain, including duplicate JSON keys. */ }
      if (!txid) return yield* self.uncertain(bid, `HTTP ${answer.status}: ${answer.body}`, "answer without usable txid");
      b = yield* checked("record broadcast", () => {
        const value = self.db.patch(bid, { state: "broadcast", txid: txid!, answer: bounded(answer.body) });
        appendIfAvailable(self.journal, value); return value;
      });
      return yield* self.captureSigned(b);
    });
  }
  attachTxid(bid: string): Result<Json> {
    const self = this;
    return this.queue.withPermit(Effect.gen(function* () {
      const b = yield* checked("validate attach_txid batch", () => {
        if (!self.capabilities.attach_txid) refuse(NO_ATTACH);
        const row = self.db.get(bid);
        if (!row.txid) refuse(`batch ${bid} has no recorded txid to attach`);
        return row;
      });
      const attach = yield* checked("require attach_txid port", () =>
        self.ports.attachTxid ?? refuse("attach_txid port is not configured", "unavailable"));
      return yield* attach(b.space, b.txid!);
    }));
  }
  attachTxidValue(bid: string, txid: string): Result<Json> {
    const self = this;
    return this.queue.withPermit(Effect.gen(function* () {
      const b = yield* checked("validate attach_txid_value batch", () => {
        if (!self.capabilities.attach_txid) refuse(NO_ATTACH);
        if (typeof txid !== "string" || !txid.trim() || txid !== txid.trim()) refuse("invalid txid to attach", "invalid");
        return self.db.get(bid);
      });
      const attach = yield* checked("require attach_txid port", () =>
        self.ports.attachTxid ?? refuse("attach_txid port is not configured", "unavailable"));
      return yield* attach(b.space, txid);
    }));
  }
  captureBytes(bid: string): Result<boolean> {
    const self = this;
    return this.queue.withPermit(Effect.gen(function* () {
      const b = yield* self.batch(bid);
      if (!b.txid || (b.raw && b.ancestors)) return Boolean(b.raw && b.ancestors);
      const updated = yield* self.captureSigned(b);
      return Boolean(updated.raw && updated.ancestors);
    }));
  }
  pauseMissingCommitmentBytes(bid: string): Result<Batch> {
    const self = this;
    return this.queue.withPermit(checked("pause missing commitment bytes", () => {
      const updated = self.db.pauseMissingCommitmentBytes(bid);
      appendIfAvailable(self.journal, updated);
      return updated;
    }));
  }
  rebroadcastCommitment(bid: string): Result<string> {
    const self = this;
    return this.queue.withPermit(Effect.gen(function* () {
      const current = yield* self.readJournal();
      const b = yield* self.batch(bid);
      yield* checked("validate rebroadcast state", () => {
        if (b.state !== "broadcast" && b.state !== "broadcast_uncertain") refuse("nothing to recover");
      });
      if (self.ports.registry.supersessionStatus) {
        const progress = yield* self.supersessionProgress(b);
        if (progress !== null) refuse("commitment is safely superseded; rebroadcast refused");
      }
      if (!b.txid) {
        yield* checked("pause missing txid bytes", () => {
          const updated = self.db.pauseMissingCommitmentBytes(bid);
          appendIfAvailable(self.journal, updated);
        });
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "no journaled commitment bytes: recovery paused for the owner" }));
      }
      const rebroadcast = yield* checked("require rebroadcast ports", () =>
        self.ports.rebroadcast ?? refuse("rebroadcast ports are not configured", "unavailable"));
      const inPool = yield* rebroadcast.inMempool(b.txid);
      const pos = yield* rebroadcast.transactionPosition(b.txid);
      if (pos !== null || inPool) {
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "the commitment is still on the chain or in the mempool" }));
      }
      const acked = current.get(bid);
      if (!b.raw || !b.ancestors || !acked || acked.txid !== b.txid || acked.raw !== b.raw) {
        yield* checked("pause unjournaled commitment bytes", () => {
          const updated = self.db.pauseMissingCommitmentBytes(bid);
          appendIfAvailable(self.journal, updated);
        });
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "no journaled commitment bytes: recovery paused for the owner" }));
      }
      if (!acked.intent) {
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "order locks or broadcast intent not acknowledged off-host; not sent" }));
      }
      if (b.entry_key) {
        const entry = yield* self.ports.registry.lookup(b);
        if (!entry.found || !entry.acknowledged) {
          return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "order locks or broadcast intent not acknowledged off-host; not sent" }));
        }
      }
      if (self.ports.registry.journalOk) {
        for (const member of b.members) {
          const evidence = yield* self.ports.registry.journalOk(b, member);
          if (!evidence.acknowledged) {
            return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "order locks or broadcast intent not acknowledged off-host; not sent" }));
          }
        }
      }
      if ((acked.ancestors ?? null) !== (b.ancestors ?? null)) {
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "the ancestors' bytes aren't the journaled ones; nothing sent" }));
      }
      const ancestors = JSON.parse(b.ancestors) as [string, string][];
      for (const [atxid, araw] of ancestors) {
        if ((yield* rebroadcast.inMempool(atxid)) || (yield* rebroadcast.transactionPosition(atxid)) !== null) continue;
        yield* rebroadcast.sendRawTransaction(araw);
      }
      const sentTxid = yield* rebroadcast.sendRawTransaction(b.raw);
      yield* checked("clear recovery pause after rebroadcast", () => {
        const updated = self.db.patch(bid, { recovery_paused: 0 });
        appendIfAvailable(self.journal, updated);
      });
      return sentTxid;
    }));
  }
  recordSupersession(bid: string, conflictTxid: string): Result<SupersessionReceipt> {
    const self = this;
    return this.queue.withPermit(Effect.gen(function* () {
      yield* self.readJournal();
      let b = yield* self.batch(bid);
      yield* checked("validate bound supersession candidate", () => {
        if (!self.ports.registry.boundEntries) refuse("bound supersession requires the TypeScript store");
        if (!["broadcast", "broadcast_uncertain", "mined", "final", "superseded"].includes(b.state) || !b.txid || !b.entry_key) {
          refuse("supersession requires a known bound attempted transaction");
        }
        if (!self.ports.registry.supersessionStatus || !self.ports.registry.acceptSupersession || !self.ports.registry.commitmentStatus) {
          refuse("supersession registry ports are not configured", "unavailable");
        }
      });
      b = yield* self.captureSigned(b);
      const current = yield* self.ports.registry.supersessionStatus!(b);
      if (!current.acknowledged) {
        return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "supersession history not acknowledged" }));
      }
      if (current.proof && current.proof.active) {
        if (current.proof.conflictTxid !== conflictTxid || (yield* self.supersessionProgress(b)) !== "superseded") {
          return yield* Effect.fail(new ControllerError({ code: "refused", message: "proof identity changed or was revoked; reobserve before another decision" }));
        }
        return current;
      }
      yield* self.watchObserved(bid);
      b = yield* self.batch(bid);
      const observed = yield* self.ports.registry.commitmentStatus!(b);
      const facts = yield* self.supersessionFacts(b, conflictTxid);
      if (!observed.acknowledged || !observed.observation || observed.observation.tipHash !== facts.tipHash || observed.observation.minedHeight !== null) {
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "commitment evidence changed or remains on chain; locks retained" }));
      }
      const proof: SupersessionProofInput = { ...facts, revision: observed.revision };
      yield* checked("acknowledge supersession decision intent", () =>
        self.journal.appendEvent("supersession_decision", {
          bid,
          entry_key: b.entry_key,
          root: b.root,
          members: [...b.members],
          delegate: b.delegate_in,
          proof: proof as unknown as Json,
        }));
      const result = yield* self.ports.registry.acceptSupersession!(b, proof);
      if (!result.acknowledged || !result.proof || !result.proof.active) {
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "supersession not acknowledged or was revoked; locks/progress retained" }));
      }
      if ((yield* self.supersessionProgress(yield* self.batch(bid))) !== "superseded") {
        return yield* Effect.fail(new ControllerError({ code: "refused", message: "supersession was revoked before controller completion" }));
      }
      return result;
    }));
  }
}
