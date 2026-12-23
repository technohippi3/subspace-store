import { orphanProof, proofOutstanding, requireAppliedProof } from "./batch-prover.ts";
import { refuse } from "./errors.ts";
import type { ControllerEvent, ControllerJournal } from "./journal.ts";
import { provingPipelineFact } from "./preparation-facts.ts";
import { preparationHistory, proofPushHistory } from "./preparation-history.ts";
import type { ProofReadback } from "./prover-http.ts";
import { recordedProofIdentity } from "./prover.ts";
import type { Batch } from "./records.ts";

/** Evidence without a local batch must not disappear from a per-batch loop. */
export function requirePreparationInventory(history: readonly ControllerEvent[], batches: readonly Batch[]): void {
  const prep = preparationHistory(history);
  if (prep.owner || prep.unresolved)
    refuse("preparation effect or global pending owner requires reconciliation", "restore_required");
  if (orphanProof(history, batches))
    refuse("prover history has no corresponding batch or operation", "restore_required");
  const byId = new Map(batches.map(b => [b.bid, b]));
  for (const event of history) {
    if (event.kind === "commit_local_intent") {
      const b = byId.get(String(event.bid));
      if (!b?.root || b.space !== event.space)
        refuse("local commitment outcome requires reconciliation", "restore_required");
    }
    if ((event.kind === "proof_push_intent" || event.kind === "proof_push_completion") &&
        (typeof event.bid !== "string" || !byId.has(event.bid)))
      refuse("proof history has no corresponding local batch", "restore_required");
  }
}

/** Even a retired parent can have an unresolved billable operation. */
export function requireSettledProofHistory(b: Batch, history: readonly ControllerEvent[], journal: ControllerJournal) {
  const pending = proofOutstanding(history, b, journal);
  if (pending) refuse(pending, "restore_required");
  const pushes = proofPushHistory(history, b.bid, b.space, b.root ?? "");
  if (pushes.unresolved !== null)
    refuse("native proof push outcome uncertain, reconcile before continuing", "restore_required");
  const owned = !!b.root && !!recordedProofIdentity(history, { space: b.space, commitment: b.root, kind: "step" });
  if (pushes.completed.size && owned) refuse("conflicting proof owners", "restore_required");
  return { owned, pushes };
}

export async function requireRecoveryProof(b: Batch, history: readonly ControllerEvent[], journal: ControllerJournal,
    reader: ProofReadback | undefined, pipeline: (space: string) => Promise<unknown>): Promise<void> {
  const { owned, pushes } = requireSettledProofHistory(b, history, journal);
  // Native readback is defined only for the latest local unsent commitment.
  // Sent and retired batches still require the journal and its saved objects.
  if (!["committed_local", "proved", "checkpointed"].includes(b.state) &&
      !(b.state === "issuing" && !b.attempted && !b.txid)) return;
  if (!pushes.completed.size) {
    if (!reader) {
      if (owned) refuse("controller proof readback unavailable", "restore_required");
      return;
    }
    requireAppliedProof(b, provingPipelineFact(await pipeline(b.space)), journal, reader, history);
    return;
  }
  const fact = provingPipelineFact(await pipeline(b.space));
  if (fact.root !== b.root || !fact.pending || fact.txid !== null)
    refuse("native proof pipeline differs from the local commitment", "restore_required");
  if (fact.pendingProofs !== 0 || fact.steps.proving !== "complete") {
    if (!fact.provingJobActive && fact.proofIndex !== null && pushes.completed.has(fact.proofIndex))
      refuse("recorded proof job disappeared at the same index, reconcile without resubmission", "restore_required");
    refuse("native proof work remains incomplete", "restore_required");
  }
}

export async function requireRecoveryInventory(history: readonly ControllerEvent[], batches: readonly Batch[],
    journal: ControllerJournal, reader: ProofReadback | undefined, pipeline: (space: string) => Promise<unknown>) {
  requirePreparationInventory(history, batches);
  for (const b of batches) await requireRecoveryProof(b, history, journal, reader, pipeline);
}
