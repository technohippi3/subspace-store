import { createHash } from "node:crypto";
import { refuse } from "./errors.ts";
import { possibleSend, type Batch } from "./records.ts";
import { journalEvidence, type ControllerEvent, type ControllerJournal } from "./journal.ts";
import type { PipelineFact } from "./preparation-facts.ts";
import type { BatchProver, ProofReadback } from "./prover-http.ts";
import { proofIdentity, proofOperation, proverState, recordedProofIdentity, recoveredProverReceipt,
  retrieveProverReceipt, submitProof, type ProofIdentity, type ProverOwnership } from "./prover.ts";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function requireProof(condition: unknown, reason: string): asserts condition {
  if (!condition) refuse(reason, "restore_required");
}

// Pinned subs Borsh format. Consume the entire inner request before
// authorizing a billable job. The outer Option tag never reaches the prover.
export function decodeRequest(input: Buffer, b: Batch, index: number, port: ProofReadback) {
  let cursor = 0;
  const take = (size: number) => {
    requireProof(size > 0 && cursor + size <= input.length, "invalid proof field length");
    const start = cursor;
    cursor += size;
    return input.subarray(start, cursor);
  };
  const vector = () => take(take(4).readUInt32LE());
  const tag = take(1)[0], id = take(8), idx = take(8).readBigUInt64LE();
  requireProof((tag === 0 || tag === 1) && id.readBigInt64LE() >= 0n && idx === BigInt(index) &&
    index > 0 && take(1)[0] === 1 && vector().equals(Buffer.from(b.prior_root!)) &&
    vector().equals(Buffer.from(b.root!)), "proof request differs from committed batch");
  const kind = tag === 0 ? "step" : "fold";
  let initial = b.prior_root!, step: Buffer | undefined;
  if (kind === "step") {
    vector(); // exclusion proof
    vector(); // batch
  } else {
    requireProof(index >= 2, "unexpected fold");
    const acc = vector(), prior = take(161);
    step = vector();
    const current = take(161);
    initial = prior.subarray(64, 96).toString("hex");
    requireProof(port.verify(index === 2 ? "step" : "fold", initial, b.prior_root!, acc).equals(prior) &&
      port.verify("step", b.prior_root!, b.root!, step).equals(current), "fold inputs differ from verified commitments");
  }
  requireProof(cursor === input.length, "trailing proof input");
  const identity: ProofIdentity = { space: b.space, commitment: b.root!, kind, inputDigest: sha(input),
    billing: { bid: b.bid, index, id: id.toString("hex"), initial, previous: b.prior_root },
    endpoint: port.endpoint, jobIdFormat: "input-sha256" };
  return { identity, id, tag, step, initial };
}

export function fulfillmentPhase(entries: readonly ControllerEvent[], identity: ProofIdentity, digest: string, b: Batch) {
  const operation = proofOperation(identity);
  const records = entries.filter(e => e.operation === operation &&
    (e.kind === "proof_fulfill_intent" || e.kind === "proof_fulfilled"));
  const saved = entries.find(e => e.operation === operation && e.kind === "prover_receipt");
  requireProof(saved && records.length <= 2 && records.every((e, i) =>
    Object.keys(e).sort().join() === "bid,digest,kind,operation,seq,version" &&
    e.kind === (i ? "proof_fulfilled" : "proof_fulfill_intent") && e.version === 1 &&
    e.digest === digest && e.bid === b.bid && e.seq > saved.seq), "invalid proof fulfillment history");
  return records.length;
}

export function proofOutstanding(entries: readonly ControllerEvent[], b: Batch, journal: ControllerJournal): string | null {
  if (!b.root) return null;
  const operations = new Set<string>();
  let index = 0, id: string | undefined, endpoint: string | undefined;
  for (const kind of ["step", "fold"] as const) {
    const identity = recordedProofIdentity(entries, { space: b.space, commitment: b.root, kind });
    if (!identity) continue;
    const billing = identity.billing as Record<string, unknown>;
    if (!billing || identity.jobIdFormat !== "input-sha256" || billing.bid !== b.bid || billing.previous !== b.prior_root ||
        !Number.isSafeInteger(billing.index) || Number(billing.index) < 1 ||
        typeof billing.id !== "string" || !/^[0-9a-f]{16}$/.test(billing.id) ||
        typeof billing.initial !== "string" || !/^[0-9a-f]{64}$/.test(billing.initial) ||
        (kind === "step" && billing.initial !== b.prior_root) ||
        (kind === "fold" && (index < 2 || billing.index !== index || id !== billing.id || identity.endpoint !== endpoint)))
      return "proof has no matching batch";
    index = Number(billing.index);
    id = billing.id;
    endpoint = identity.endpoint;
    const state = proverState(entries, identity, journal.receiptBlobs);
    if (state.uncertain || state.receiptUncertain || state.receiptIncomplete) return "prover submission or receipt uncertain";
    if (!state.receipt || fulfillmentPhase(entries, identity, state.receipt.digest, b) !== 2) return "proof receipt or fulfillment incomplete";
    operations.add(proofOperation(identity));
  }
  if (index >= 2 && operations.size !== 2) return "fold proof remains incomplete";
  if (entries.some(e => e.bid === b.bid && ["proof_fulfill_intent", "proof_fulfilled"].includes(e.kind) &&
      !operations.has(String(e.operation)))) return "proof fulfillment lacks an operation";
  return null;
}

export function orphanProof(entries: readonly ControllerEvent[], batches: readonly Batch[]) {
  const ids = new Set<string>();
  for (const e of entries) if (e.kind === "prover_operation") {
    const identity = proofIdentity(e.identity);
    if (!batches.some(b => b.space === identity.space && b.root === identity.commitment)) return true;
    ids.add(String(e.operation));
  }
  return entries.some(e => (e.kind.startsWith("prover_") || e.kind.startsWith("proof_fulfill")) && !ids.has(String(e.operation)));
}

/** Checkpoint and send fences are read-only. They must still detect a
 * restored database missing a receipt, even with an unchanged root. */
export function requireAppliedProof(b: Batch, fact: PipelineFact, journal: ControllerJournal, port: ProofReadback,
    entries: readonly ControllerEvent[] = journal.entries()) {
  const index = fact.commitmentIdx;
  requireProof(index !== null && (index === 0) === (b.prior_root === null) && b.root && fact.root === b.root &&
    fact.proverConfigured === false && fact.provingJobActive === false && fact.pendingProofs === 0 &&
    fact.proofIndex === null && fact.proofTotal === null && fact.pending && !fact.txid &&
    (fact.steps.proving === "complete" || (!index && fact.steps.proving === "skipped")),
    "native proof completion differs");
  requireProof(journal.receiptBlobs && !entries.some(e => e.bid === b.bid && e.kind.startsWith("proof_push_")) &&
    !proofOutstanding(entries, b, journal), "incomplete controller proof history");
  for (let i = 1; i <= Math.min(index, 2); ++i) {
    const kind = i === 1 ? "step" : "fold";
    const identity = recordedProofIdentity(entries, { space: b.space, commitment: b.root, kind });
    const billing = identity?.billing as Record<string, unknown> | undefined;
    requireProof(identity && identity.endpoint === port.endpoint && billing?.index === index &&
      typeof billing.initial === "string", "missing controller proof history");
    const receipt = recoveredProverReceipt(entries, identity, journal.receiptBlobs);
    requireProof(receipt && port.applied(identity, receipt), "native receipt readback differs");
    port.verify(kind, billing.initial, b.root, receipt);
  }
}

/** The caller must take a coordinated snapshot, then run the complete
 * native checks a second time against this exact operation and prefix. */
export interface ProofSnapshotRequest {
  readonly label: string;
  readonly input: Buffer;
  readonly operation: string;
  readonly prefix: { readonly sequence: number; readonly hash: string };
}

/** A successful fulfillment reply alone cannot advance the batch. On the
 * next iteration, the native commitment must contain the exact receipt.
 * The same readback reconciles a lost reply without sending a second POST. */
export async function advanceProof(b: Batch, fact: PipelineFact, journal: ControllerJournal, port: BatchProver,
    ownership: ProverOwnership, saved?: ProofSnapshotRequest): Promise<ProofSnapshotRequest | void> {
  const index = fact.commitmentIdx;
  requireProof(journal.receiptBlobs && fact.proverConfigured === false && fact.provingJobActive === false &&
    fact.root === b.root && b.root && fact.pending && !fact.txid && index !== null &&
    (index === 0) === (b.prior_root === null), "conflicting proof ownership or commitment");
  const input = await port.next(b.space);
  const request = input && decodeRequest(input, b, index, port);
  if (request) requireProof(fact.steps.local === "complete" && fact.steps.proving === "in_progress",
    "inactive native proof request");
  const total = Math.min(index, 2), next = request ? request.tag + 1 : total + 1;
  requireProof(fact.pendingProofs === total - next + 1 && fact.proofIndex === (input ? next : null) &&
    fact.proofTotal === (input ? total : null), "inconsistent proof pipeline");
  let history = journal.entries();
  if (saved) {
    const prefix = journalEvidence(history);
    requireProof(input?.equals(saved.input) && request && proofOperation(request.identity) === saved.operation &&
      saved.label === "prove-" + request.identity.inputDigest && prefix.sequence === saved.prefix.sequence &&
      prefix.sha256 === saved.prefix.hash, "proof request or journal changed during checkpoint");
  }
  requireProof(!history.some(e => e.bid === b.bid && e.kind.startsWith("proof_push_")), "mixed proof ownership");
  const assertOwner = () => requireProof(ownership.active(), "controller no longer owns proof preparation");
  for (let i = 1; i < next; ++i) {
    const kind = i === 1 ? "step" : "fold";
    const identity = recordedProofIdentity(history, { space: b.space, commitment: b.root, kind });
    const billing = identity?.billing as Record<string, unknown> | undefined;
    requireProof(identity && billing && billing.bid === b.bid && billing.index === index && billing.previous === b.prior_root &&
      identity.endpoint === port.endpoint && identity.jobIdFormat === "input-sha256" &&
      typeof billing.initial === "string" && (i !== 1 || billing.initial === b.prior_root) &&
      (!request || billing.id === request.id.toString("hex")), "unowned native proof advancement");
    const receipt = recoveredProverReceipt(history, identity, journal.receiptBlobs);
    requireProof(receipt, "native proof has no saved receipt");
    const digest = sha(receipt), phase = fulfillmentPhase(history, identity, digest, b);
    requireProof(phase > 0, "native proof advanced before controller intent");
    port.verify(kind, billing.initial, b.root, receipt);
    requireProof(port.applied(identity, receipt), "native receipt readback differs");
    if (request) requireProof(request.step?.equals(receipt), "fold step differs from recorded receipt");
    if (i !== next - 1) requireProof(phase === 2, "earlier proof outcome uncertain");
    if (phase === 1) {
      assertOwner();
      journal.appendEvent("proof_fulfilled", { version: 1, bid: b.bid, operation: proofOperation(identity), digest });
      history = journal.entries();
      requireProof(fulfillmentPhase(history, identity, digest, b) === 2, "proof adoption unacknowledged");
    }
  }
  if (!input || !request) {
    requireProof(!proofOutstanding(journal.entries(), b, journal), "unfinished proof history");
    return;
  }
  const { identity, id, tag, initial } = request;
  const current = proverState(history, identity, journal.receiptBlobs);
  requireProof(!current.uncertain && !current.receiptUncertain && !current.receiptIncomplete,
    "proof outcome uncertain, reconcile before continuing");
  if (!current.jobId) {
    requireProof(b.state === "committed_local" && !b.entry_key && !b.intent && !possibleSend(b) && !b.release_failed &&
      index > 0 && !b.recovery_paused && !current.dispatch, "ineligible batch for proof submission");
    assertOwner();
    if (!saved) {
      const evidence = journalEvidence(history);
      return { label: "prove-" + identity.inputDigest, input: Buffer.from(input), operation: proofOperation(identity),
        prefix: { sequence: evidence.sequence, hash: evidence.sha256 } };
    }
    const submitted = await submitProof(journal, port.provider, identity, input, port.lock, ownership);
    requireProof(submitted.jobId && !submitted.uncertain, "proof submission uncertain");
    return;
  }
  if (!current.receipt) {
    const result = await retrieveProverReceipt(journal, port.provider, identity, port.lock, ownership);
    if (result.lookupUnavailable) refuse("prover job lookup unavailable", "unavailable");
    requireProof(!result.missing && !result.state.receiptUncertain &&
      !["failed", "cancelled"].includes(result.jobStatus ?? ""), "prover job or receipt unavailable");
    if (!result.state.receipt) return;
  }
  const latest = journal.entries(), receipt = recoveredProverReceipt(latest, identity, journal.receiptBlobs);
  requireProof(receipt && receipt.length + 9 <= 2 * 1024 * 1024, "proof receipt cannot be applied");
  port.verify(identity.kind, initial, b.root, receipt);
  const digest = sha(receipt), operation = proofOperation(identity);
  requireProof(fulfillmentPhase(latest, identity, digest, b) === 0, "previous proof fulfillment is unresolved");
  requireProof((await port.next(b.space))?.equals(input), "native proof request changed before fulfillment");
  assertOwner();
  journal.appendEvent("proof_fulfill_intent", { version: 1, bid: b.bid, operation, digest });
  requireProof(fulfillmentPhase(journal.entries(), identity, digest, b) === 1, "proof fulfillment intent unacknowledged");
  assertOwner();
  await port.fulfill(b.space, Buffer.concat([id, Buffer.from([tag]), receipt]));
}
