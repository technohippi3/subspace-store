import { createHash } from "node:crypto";
import type { PreparedBinding, ProvingObservation } from "../application/prepared-recovery.ts";
import { decodeRequest, fulfillmentPhase } from "./batch-prover.ts";
import { refuse } from "./errors.ts";
import { journalEvidence, type ControllerEvent, type ControllerJournal } from "./journal.ts";
import type { PipelineFact } from "./preparation-facts.ts";
import type { ProofReadback } from "./prover-http.ts";
import { proofOperation, recoveredProof, recordedProofIdentity, recoveredProverReceipt, type ProofIdentity } from "./prover.ts";
import { possibleSend, type Batch } from "./records.ts";
import { canonical, proofHash } from "../application/reconciliation-records.ts";
import type { Json } from "../storage/codec.ts";

const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
function check(ok: unknown): asserts ok {
  if (!ok) refuse("inconsistent proof snapshot or unresolved provider effect", "restore_required");
}

export function pendingPipeline(fact: PipelineFact, index: number, kind: "step" | "fold") {
  const next = kind === "step" ? 1 : 2, total = Math.min(2, index);
  check(index >= next && fact.commitmentIdx === index && fact.pending && fact.txid === null &&
    fact.steps.local === "complete" && fact.steps.proving === "in_progress" &&
    fact.proverConfigured === false && fact.provingJobActive === false &&
    fact.proofIndex === next && fact.proofTotal === total && fact.pendingProofs === total - next + 1);
}

const started = ["prover_operation", "prover_dispatch", "prover_acceptance"];
const stored = [...started, "prover_receipt_claim", "prover_receipt_blobs", "prover_receipt"];
const fulfilled = [...stored, "proof_fulfill_intent", "proof_fulfilled"];
function eventsFor(history: readonly ControllerEvent[], operation: string) {
  return history.filter(e => e.operation === operation && (e.kind.startsWith("prover_") || e.kind.startsWith("proof_fulfill")));
}

function verifiedStep(b: Batch, history: readonly ControllerEvent[], position: number,
    journal: ControllerJournal, reader: ProofReadback, saved: ProofReadback | undefined,
    identity: ProofIdentity, step: Buffer | undefined) {
  const previous = recordedProofIdentity(history, { ...identity, kind:"step" });
  check(previous && step && previous.endpoint === reader.endpoint && previous.jobIdFormat === "input-sha256");
  const expected = { ...(identity.billing as Record<string,Json>), initial:b.prior_root };
  check(canonical(previous.billing) === canonical(expected));
  const operation = proofOperation(previous);
  const events = eventsFor(history, operation);
  check(events.map(e => e.kind).join() === fulfilled.join() && events.at(-1)!.seq <= position);
  const bytes = recoveredProverReceipt(history, previous, journal.receiptBlobs);
  check(bytes && bytes.equals(step) && bytes.length + 9 <= 2 * 1024 * 1024);
  const hash = digest(bytes);
  check(fulfillmentPhase(history, previous, hash, b) === 2 && reader.applied(previous, bytes) &&
    (!saved || saved.applied(previous, bytes)));
  // decodeRequest verified these exact bytes as the step in the fold.
  return { operation, hash };
}

/** There are no provider, fulfill or journal write capabilities on the
 * readback port. The only permitted rewind is to an identical pending input
 * with an identical applied prefix. An applied receipt is never replayed. */
export async function pendingProof(b: Batch, fact: PipelineFact, history: readonly ControllerEvent[],
    snapshot: PreparedBinding["snapshot"], journal: ControllerJournal, reader: ProofReadback,
    saved?: ProofReadback): Promise<ProvingObservation> {
  const index = fact.commitmentIdx;
  check(b.state === "committed_local" && b.root && b.prior_root && !b.entry_key && !b.intent && !possibleSend(b) &&
    !b.recovery_paused && !b.release_failed && fact.root === b.root && index !== null && index >= 1 &&
    journal.receiptBlobs && snapshot.controller > 0 && snapshot.controller <= history.length &&
    !history.some(e => e.bid === b.bid && e.kind.startsWith("proof_push_")));
  const input = await reader.next?.(b.space);
  check(input);
  const {identity, id, step, initial} = decodeRequest(input, b, index, reader);
  const {kind, inputDigest} = identity, operation = proofOperation(identity);
  pendingPipeline(fact, index, kind);
  check(/^[0-9]+-prove-[0-9a-f]{64}$/.test(snapshot.name) && snapshot.name.endsWith("-" + inputDigest) &&
    reader.pending?.(identity) && (!saved || saved.pending?.(identity)));
  const prior = kind === "fold" ?
    verifiedStep(b, history,snapshot.controller,journal,reader,saved,identity,step) : null;
  if (!prior) check(!recordedProofIdentity(history,{ ...identity, kind:"fold" }));
  check(!history.some(e => e.bid === b.bid && e.kind.startsWith("proof_fulfill") && e.operation !== prior?.operation));

  const events = eventsFor(history, operation);
  const { state, bytes } = recoveredProof(history, identity, journal.receiptBlobs);
  const expected = state.receipt ? stored : state.jobId ? started : state.operation ? ["prover_operation"] : [];
  check(!state.uncertain && !state.receiptUncertain && !state.receiptIncomplete &&
    (!state.operation || state.operation === operation) && events.map(e => e.kind).join() === expected.join() &&
    events.every(e => e.kind === "prover_operation" || e.seq > snapshot.controller));
  const observed: ProvingObservation = {kind, nativeId:id.toString("hex"), operation, inputDigest,
    stepDigest:prior?.hash ?? null, jobId:state.jobId, receiptDigest:state.receipt?.digest ?? null};
  for (const e of history.slice(snapshot.controller)) {
    if (e.kind === "store_reconciliation") {
      const s = e.statement as unknown as {version: number; prepared?: PreparedBinding};
      const p = s?.prepared;
      const priorState = { ...observed,
        jobId:events.some(r => r.kind === "prover_acceptance" && r.seq < e.seq) ? observed.jobId : null,
        receiptDigest:events.some(r => r.kind === "prover_receipt" && r.seq < e.seq) ? observed.receiptDigest : null };
      check(s?.version === 3 && p && p.bid === b.bid && p.space === b.space && p.state === b.state &&
        p.root === b.root && p.priorRoot === b.prior_root && p.entryKey === null && p.index === index &&
        p.digest === b.digest && canonical(p.oids) === canonical(b.members) &&
        canonical(p.snapshot) === canonical(snapshot) && canonical(p.proving) === canonical(priorState) &&
        canonical(p.prefix) === canonical(journalEvidence(history, e.seq - 1)) && e.proofHash === proofHash(e.statement));
    } else check(events.includes(e));
  }
  if (state.receipt) {
    check(bytes && bytes.length + 9 <= 2 * 1024 * 1024);
    reader.verify(kind, initial, b.root, bytes);
  }
  return observed;
}

/** Recognition for installed status is narrower than offline observation.
 * Only the exact newest acknowledged statement can explain this wait. */
export async function pendingAtHead(b: Batch, fact: PipelineFact, history: readonly ControllerEvent[],
    journal: ControllerJournal, reader: ProofReadback) {
  const last = history.at(-1);
  if (last?.kind !== "store_reconciliation") return false;
  const s = last.statement as unknown as {version: number; prepared?: PreparedBinding};
  if (s?.version !== 3 || s.prepared?.bid !== b.bid) return false;
  const p = s.prepared, prefix = history.slice(0,-1);
  check(last.seq === history.length && last.proofHash === proofHash(last.statement) &&
    p.prefix.sequence === prefix.length && p.prefix.sha256 === journalEvidence(prefix).sha256 &&
    p.state === b.state && p.space === b.space && p.root === b.root && p.priorRoot === b.prior_root &&
    p.index === fact.commitmentIdx && p.entryKey === null && p.proving && p.digest === b.digest &&
    canonical(p.oids) === canonical(b.members));
  const current = await pendingProof(b, fact, prefix, p.snapshot, journal, reader);
  check(canonical(current) === canonical(p.proving));
  return true;
}
