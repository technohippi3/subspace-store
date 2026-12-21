import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { preparedMembers, type PreparedBinding } from "../application/prepared-recovery.ts";
import type { RecoveryInventory } from "../application/reconciliation-records.ts";
import { type BitcoinRpc, RpcError, TRANSACTION_BATCH_SIZE } from "../bitcoin/rpc.ts";
import { carriesCommitmentRoot } from "../bitcoin/commitment.ts";
import { mempoolIds, spacedCommitment, type RpcClientPeer } from "../controller/chain-rpc.ts";
import { journalEvidence, latest, type ControllerEvent, type ControllerJournal } from "../controller/journal.ts";
import { batch, hash, outpoint, possibleSend, sameIdentity, type Batch } from "../controller/records.ts";
import { preparationHistory } from "../controller/preparation-history.ts";
import { PreparationReadback } from "../controller/preparation-readback.ts";
import { provingPipelineFact } from "../controller/preparation-facts.ts";
import { httpPreparationNative } from "../controller/preparation-adapters.ts";
import { pendingPipeline, pendingProof } from "../controller/pending-proof.ts";
import { requireAppliedProof } from "../controller/batch-prover.ts";
import type { ProofReadback } from "../controller/prover-http.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("prepared recovery evidence incomplete or conflicting");
}

export function missingEntry(b: Batch, input: RecoveryInventory) {
  return (b.state === "committed_local" || b.state === "proved" || b.state === "checkpointed") &&
    !input.entries.some(e => e.entry === b.entry_key);
}

/** The snapshot is normally taken at proved, before checkpoint or key publication.
 * Replay every transition through the current head, including abandoned intents. */
export function preparedHistory(b: Batch, input: RecoveryInventory, history: readonly ControllerEvent[],
    snapshot: PreparedBinding["snapshot"]) {
  const proving = b.state === "committed_local";
  check(b.root && (b.state === "committed_local" || b.state === "proved" || b.state === "checkpointed") && missingEntry(b, input));
  if (proving) check(b.prior_root && !b.entry_key && /^[0-9]+-prove-[0-9a-f]{64}$/.test(snapshot.name));
  check(snapshot.controller > 0 && snapshot.controller <= history.length && snapshot.store > 0 &&
    snapshot.store <= input.sequence && input.closures && input.pending?.length === 0);
  const phases = ["frozen", "staged", "committed_local", "proved", "checkpointed"];
  let phase = -1, committed = false, key: string | null = null;
  const prep = preparationHistory(history), clear = prep.latest.get(b.bid);
  check(!prep.owner && !prep.unresolved && !prep.aborted.has(b.bid) &&
    clear?.phase === "cleared" && clear.members.join() === b.members.join() &&
    clear.space === b.space && clear.digest === b.digest);
  for (const [i, event] of history.entries()) {
    check(event.seq === i + 1);
    if (event.kind === "batch") {
      const row = batch(event.batch);
      if (row.bid !== b.bid) {
        check((!b.entry_key || row.entry_key !== b.entry_key) && row.root !== b.root);
        continue;
      }
      const next = phases.indexOf(row.state);
      check(next >= 0 && next >= phase && next <= phase + 1 && row.supersedes === b.supersedes &&
        sameIdentity(row, { ...b, root: next < 2 ? null : b.root }) && (next < 2 || committed) &&
        !possibleSend(row) && !row.intent && !row.recovery_paused && row.mined_height === null &&
        row.answer === null && row.delegate_in === null && row.fee_rate === null && row.release_failed === null &&
        (!row.entry_key || (next === 4 && row.entry_key === b.entry_key)) && (!key || key === row.entry_key));
      key = row.entry_key;
      phase = next;
    } else if (event.bid === b.bid) {
      if (event.kind === "commit_local_intent") {
        check(phase === 1 && !committed && event.space === b.space);
        committed = true;
      } else if (event.kind === "proof_fulfill_intent" || event.kind === "proof_fulfilled") {
        check(phase === 2 && hash(event.operation) && hash(event.digest));
      } else check(phase === 0 && (event.kind === "preparation_pending" || event.kind === "preparation_effect"));
    }
  }
  check(phases[phase] === b.state && key === b.entry_key);
  const prefix = history.slice(0, snapshot.controller);
  const saved = latest(prefix).get(b.bid);
  check(saved && sameIdentity(b, saved) && (proving ? saved.state === "committed_local" :
    saved.state === "proved" || saved.state === "checkpointed"));
  const all = [...latest(history).values()];
  const prior = all.filter(row => row.bid !== b.bid);
  for (const row of prior) {
    check(row.space === b.space && Number(row.bid.slice(1)) < Number(b.bid.slice(1)) &&
      !row.recovery_paused);
    if (row.state === "rebuilt" && !row.root && !row.entry_key && !possibleSend(row) && !row.intent) continue;
    check(row.entry_key && (input.entries.some(e => e.entry === row.entry_key) ||
      input.closures.some(c => c.entry === row.entry_key)));
  }
  const bindings: Array<RecoveryInventory["entries"][number] | NonNullable<RecoveryInventory["closures"]>[number]> = [...input.entries, ...input.closures];
  for (const e of bindings) {
    const matches = prior.filter(row => row.entry_key === e.entry), row = matches[0];
    check(matches.length === 1 && row && e.root !== b.root && e.entry !== b.entry_key &&
      e.space === row.space && e.root === row.root && e.oids.join() === row.members.join());
    if (!("closed" in e) || e.closed) check(row.state === "rebuilt");
    else if (e.superseded) check(row.state === "superseded");
    else check((row.state === "final" || row.state === "fulfilled") && e.delegate &&
      row.delegate_in === e.delegate && row.txid && e.txid === row.txid);
  }
  for (const o of input.orders) if (["issuing", "ready", "fulfilled"].includes(o.status))
    check(input.entries.some(e => !e.closed && !e.superseded && e.oids.includes(o.id)));
  const prepared: Omit<PreparedBinding, "index"> = { bid:b.bid, space:b.space, state:b.state, root:b.root, priorRoot:b.prior_root,
    entryKey:b.entry_key, oids:[...b.members], digest:b.digest, snapshot, prefix:journalEvidence(history) } as const;
  preparedMembers(prepared, input);
  return prepared;
}

export function preparedPipeline(p: PreparedBinding, raw: unknown) {
  const fact = provingPipelineFact(raw);
  check(fact.root === p.root && fact.commitmentIdx === p.index && (p.index === 0) === (p.priorRoot === null) &&
    fact.txid === null && fact.pending);
  if (p.proving) {
    check(p.state === "committed_local");
    pendingPipeline(fact, p.index, p.proving.kind);
    return fact;
  }
  check(p.state !== "committed_local" && fact.pendingProofs === 0 && fact.provingJobActive === false &&
    fact.proverConfigured === false && fact.proofIndex === null && fact.proofTotal === null &&
    (fact.steps.proving === "complete" || (p.index === 0 && fact.steps.proving === "skipped")));
  return fact;
}

/** Initial commitments have no proof bytes. Verify the saved native database
 * itself even on a retry with a healthy live service and no pending replay. */
export function snapshotCommitment(data: string, p: PreparedBinding, input: RecoveryInventory) {
  const members = preparedMembers(p, input);
  check(/^@[a-z0-9][a-z0-9-]{0,62}$/.test(p.space));
  const dir = join(data, p.space), file = join(dir, "subs.db");
  check(lstatSync(data).isDirectory() && lstatSync(dir).isDirectory());
  const stat = lstatSync(file);
  check(stat.isFile() && stat.nlink === 1);
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    db.exec("pragma query_only=on; pragma trusted_schema=off; begin");
    const heads = db.prepare("select idx,root,prev_root,commit_txid from commitments where idx=(select max(idx) from commitments)").all();
    const head = heads[0];
    check(heads.length === 1 && head && head.idx === p.index && head.root === p.root &&
      head.prev_root === p.priorRoot && head.commit_txid === null);
    const expected = new Map(members.map(m => [m.name.split("@")[0]!, m.recipient_spk]));
    for (const row of db.prepare("select name,script_pubkey,commitment_idx,parked from handles where commitment_root=?").iterate(p.root)) {
      check(typeof row.name === "string" && row.parked === 0 && row.commitment_idx === p.index &&
        row.script_pubkey instanceof Uint8Array && expected.get(row.name) === Buffer.from(row.script_pubkey).toString("hex"));
      expected.delete(row.name);
    }
    const current = lstatSync(file);
    check(expected.size === 0 && stat.ino === current.ino && stat.dev === current.dev);
  } finally { db.close(); }
}

export async function inspectPrepared(b: Batch, input: RecoveryInventory, history: readonly ControllerEvent[],
    snapshot: PreparedBinding["snapshot"], url: string, journal: ControllerJournal, data: string, saved: ProofReadback,
    live: ProofReadback, liveData: string) {
  const identity = preparedHistory(b, input, history, snapshot);
  const native = httpPreparationNative(url);
  const reader = new PreparationReadback({ native, chainRoot: () => Effect.succeed(b.prior_root) });
  const members = preparedMembers(identity, input);
  const before = provingPipelineFact(await Effect.runPromise(native.pipeline(b.space)));
  check(before.commitmentIdx !== null && before.root === identity.root);
  const read = await Effect.runPromise(reader.committed(b, members, identity.root, before.commitmentIdx));
  check(read.commitmentIdx === before.commitmentIdx);
  const p = { ...identity, index:read.commitmentIdx };
  snapshotCommitment(data, p, input);
  const raw = await Effect.runPromise(native.pipeline(b.space));
  if (b.state === "committed_local") {
    snapshotCommitment(liveData, p, input);
    const proving = await pendingProof(b, provingPipelineFact(raw), history, snapshot, journal, live, saved);
    const observed = { ...p, proving };
    preparedPipeline(observed, await Effect.runPromise(native.pipeline(b.space)));
    return observed;
  }
  const fact = preparedPipeline(p, raw);
  requireAppliedProof(b, fact, journal, saved, history.slice(0, snapshot.controller));
  requireAppliedProof(b, fact, journal, live, history);
  return p;
}

function record(value: unknown) {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string,unknown>;
}

type TransactionReader = Pick<BitcoinRpc, "transactions">;

/** Consume one bounded response at a time. A split rereads the same IDs
 * and only happens on a byte limit, never on an RPC or identity failure. */
async function* transactionGroup(ids: readonly string[], reader: TransactionReader):
    AsyncGenerator<readonly [string, Record<string, unknown>]> {
  let replies: unknown[];
  try { replies = await Effect.runPromise(reader.transactions(ids)); }
  catch (error) {
    if (!(error instanceof RpcError) || !error.oversized || ids.length === 1) throw error;
    const mid = Math.floor(ids.length / 2);
    yield* transactionGroup(ids.slice(0, mid), reader);
    yield* transactionGroup(ids.slice(mid), reader);
    return;
  }
  check(replies.length === ids.length);
  for (const [i,id] of ids.entries()) {
    const tx = record(replies[i]);
    check(hash(id) && tx.txid === id);
    yield [id, tx];
  }
}

async function* transactionEvidence(pool: readonly string[], wallet: ReadonlySet<string>, reader: TransactionReader) {
  const ids = [...new Set([...pool, ...wallet])];
  for (let at = 0; at < ids.length; at += TRANSACTION_BATCH_SIZE)
    yield* transactionGroup(ids.slice(at, at + TRANSACTION_BATCH_SIZE), reader);
}

/** Only corroboration. No amount of chain absence can override either journal. */
export async function excludePreparedSpend(p: PreparedBinding, core: RpcClientPeer, spaced: RpcClientPeer,
    walletIds: ReadonlySet<string>, reader: TransactionReader) {
  const previous = await spacedCommitment(spaced, p.space);
  check((previous === null ? null : previous.state_root) === p.priorRoot &&
    await spacedCommitment(spaced, p.space, p.root) === null);
  const num = await spaced.call("getdelegation", p.space);
  check(typeof num === "string" && num.length > 0);
  const d = record(await spaced.call("getnum", num));
  check(hash(d.txid) && Number.isSafeInteger(d.n) && outpoint(d.txid + ":" + String(d.n)) && d.spent === false);
  const pool = (await mempoolIds(core)).sort();
  const inPool = new Set(pool);
  check(inPool.size === pool.length);
  for await (const [id,tx] of transactionEvidence(pool, walletIds, reader)) {
    check(Array.isArray(tx.vout) && tx.vout.length);
    if (inPool.has(id)) {
      check(Array.isArray(tx.vin) && tx.vin.length > 0);
      for (const item of tx.vin) {
        const vin = record(item);
        check(hash(vin.txid) && Number.isSafeInteger(vin.vout) && (vin.txid !== d.txid || vin.vout !== d.n));
      }
    }
    for (const output of tx.vout) {
      const script = record(record(output).scriptPubKey).hex;
      check(typeof script === "string" && /^(?:[0-9a-f]{2})*$/.test(script) &&
        !carriesCommitmentRoot({vout:[output]}, p.root));
    }
  }
  const coin = record(await core.call("gettxout", d.txid, d.n, true));
  // Unrelated mempool churn cannot change the authority of the two
  // acknowledged histories. Check the exact delegate including the mempool.
  check(hash(coin.bestblock) && coin.bestblock === record(await core.call("getblockchaininfo")).bestblockhash);
}
