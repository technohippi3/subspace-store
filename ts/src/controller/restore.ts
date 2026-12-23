import { BatchDatabase, type ControllerRecoveryRow } from "./database.ts";
import { journalEvidence, latest, type ControllerJournal } from "./journal.ts";
import { preparationHistory } from "./preparation-history.ts";
import { batch as validBatch, type Batch } from "./records.ts";
import { refuse } from "./errors.ts";

function sameBatch(left: Batch, right: Batch): boolean {
  const keys = Object.keys(left).sort() as (keyof Batch)[], encode = (value: Batch) => JSON.stringify(keys.map(key => [key, value[key]]));
  return encode(left) === encode(right);
}

function interruptedReconciliation(local: Batch, journaled: Batch): boolean {
  return journaled.state === "issuing" && journaled.intent === 1 && sameBatch(local, { ...journaled,
    state: "broadcast_uncertain", attempted: 1, answer: "restored journaled intent without an answer" });
}
function interruptedBroadcastAttempt(local: Batch, journaled: Batch): boolean {
  return journaled.state === "issuing" && journaled.intent === 1 && journaled.attempted === 0 &&
    journaled.txid === null && journaled.answer === null && journaled.raw === null && journaled.ancestors === null &&
    journaled.root !== null && journaled.entry_key !== null && journaled.delegate_in !== null && journaled.fee_rate !== null &&
    journaled.recovery_paused === 0 && journaled.release_failed === null && sameBatch(local, { ...journaled, attempted: 1 });
}
function journaledBroadcastAdoption(local: Batch, journaled: Batch, entries: readonly import("./journal.ts").ControllerEvent[]): boolean {
  if (!(journaled.state === "broadcast" && journaled.intent === 1 && (journaled.attempted === 0 || journaled.attempted === 1) &&
    typeof journaled.txid === "string" && /^[0-9a-f]{64}$/.test(journaled.txid) &&
    journaled.answer === JSON.stringify({ adopted: journaled.txid }) && journaled.raw === null && journaled.ancestors === null)) return false;
  const batches = entries.filter(event => event.kind === "batch").map(event => validBatch(event.batch)).filter(value => value.bid === journaled.bid);
  if (!batches.length || !sameBatch(batches.at(-1)!, journaled)) return false;
  const prior = batches.length > 1 ? batches.at(-2) : undefined;
  if (prior?.state === "broadcast_uncertain")
    return sameBatch(local, prior) && sameBatch(journaled, { ...prior, state: "broadcast", txid: journaled.txid, answer: journaled.answer });
  return prior?.state === "issuing" && sameBatch(local, { ...journaled, state: "issuing", txid: null, answer: null });
}

export interface ControllerRestoreConfig { readonly database: string; readonly makeJournal: () => ControllerJournal }
export interface ControllerRestoreResult {
  readonly missing: readonly string[]; readonly replayed: boolean; readonly uncertain: readonly string[]; readonly batches: readonly Batch[];
}

/** Controller journal replay after a stale or partial database restore.
 * Host snapshot, chain and subs reconciliation are separate runner phases. */
export function restoreControllerJournal(config: ControllerRestoreConfig): ControllerRestoreResult {
  const db = new BatchDatabase(config.database);
  try { return restoreControllerJournalOwned(db, config.makeJournal()); }
  finally { db.close(); }
}


/** Read-only binding check for a controller replay that already completed.
 * Host reconciliation can continue after this point, but the recorded journal
 * prefix is still the only authority that proves which history was replayed. */
export function validateCompletedControllerReplay(db: BatchDatabase, journal: ControllerJournal,
    recovery: ControllerRecoveryRow | undefined = db.pendingRecovery()): void {
  const entries = journal.entries(), preparation = preparationHistory(entries);
  if (preparation.owner || preparation.unresolved)
    refuse("controller preparation ownership or effect requires reconciliation before restore", "restore_required");
  if (!recovery) refuse("controller recovery was not established", "invalid");
  if (!recovery.replayed_at || !recovery.reconciled_at)
    refuse("controller replay is not complete; host reconciliation cannot resume past it", "restore_required");
  if (recovery.journal_seq === null || recovery.journal_sha256 === null)
    refuse("finished controller recovery lacks its journal binding; explicit reconciliation required", "invalid");
  if (entries.length < recovery.journal_seq || journalEvidence(entries, recovery.journal_seq).sha256 !== recovery.journal_sha256)
    refuse("controller journal no longer contains the restore prefix", "invalid");
}

/** Readiness is meaningless while the local batch rows disagree with the
 * journal authority whose state the recovery proof describes. */
export function requireLatestJournaledBatchState(db: BatchDatabase, journal: ControllerJournal,
    options: { allowInterruptedSend?: boolean } = {}) {
  const entries = journal.entries(), acknowledged = latest(entries), localRows = db.batches(), byId = new Map(localRows.map(value => [value.bid, value]));
  const diverged = localRows.length !== acknowledged.size || [...acknowledged.values()].some(value => {
    const row = byId.get(value.bid);
    return !row || !sameBatch(row, value) &&
      !(options.allowInterruptedSend && (interruptedBroadcastAttempt(row, value) || journaledBroadcastAdoption(row, value, entries)));
  });
  if (diverged) refuse("controller database does not agree with the latest journaled batch state; explicit recovery required", "restore_required");
  return entries;
}

/** Same restore, within an already owned controller database. The caller owns
 * host/subs restoration and keeps the database lock across the whole phase. */
export function restoreControllerJournalOwned(db: BatchDatabase, journal: ControllerJournal): ControllerRestoreResult {
  const entries = journal.entries();
  const preparation = preparationHistory(entries);
  if (preparation.owner || preparation.unresolved)
    refuse("controller preparation ownership or effect requires reconciliation before restore", "restore_required");
  const acknowledged = [...latest(entries).values()], evidence = journalEvidence(entries);
  const localRows = db.batches(), local = new Set(localRows.map(value => value.bid)), missing = acknowledged.filter(value => !local.has(value.bid)).map(value => value.bid);
  let pending = db.pendingRecovery();
  const unfinished = () => pending && (!pending.replayed_at || !pending.reconciled_at);
  if (!missing.length && !unfinished())
    refuse("controller database already holds every journaled batch; a restore never overwrites");
  if (missing.length && !unfinished()) {
    db.beginRecovery(evidence);
    pending = db.pendingRecovery();
  }
  if (!pending) refuse("controller recovery was not established", "invalid");
  if (pending.journal_seq === null || pending.journal_sha256 === null)
    refuse("unfinished controller recovery lacks its journal binding; explicit reconciliation required", "invalid");
  if (entries.length < pending.journal_seq || journalEvidence(entries, pending.journal_seq).sha256 !== pending.journal_sha256)
    refuse("controller journal no longer contains the restore prefix", "invalid");
  const recovery = pending.n, byId = new Map(localRows.map(value => [value.bid, value]));
  const diverged = localRows.length !== acknowledged.length || acknowledged.some(value => {
    const row = byId.get(value.bid); return !row || !sameBatch(row, value) && !interruptedReconciliation(row, value);
  });
  const replayed = !pending.replayed_at || missing.length > 0 || diverged;
  if (replayed) db.replay(acknowledged, recovery, evidence);
  const uncertain: string[] = [];
  for (const value of acknowledged) if (value.state === "issuing" && value.intent) {
    const next = db.patch(value.bid, { state: "broadcast_uncertain", attempted: 1,
      answer: "restored journaled intent without an answer" });
    journal.append(next); uncertain.push(value.bid);
  }
  db.markReconciled(recovery);
  return { missing, replayed, uncertain, batches: db.batches() };
}
