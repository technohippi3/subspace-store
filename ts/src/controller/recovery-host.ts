import { captureTransaction, delegateSpend, mempoolIds, spacedCommitment, transactionBlock } from "./chain-rpc.ts";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { RecoveryInventory, RecoveryStatement } from "../application/reconciliation-records.ts";
import { BatchDatabase, type ControllerRecoveryRow } from "./database.ts";
import { ControllerError, refuse } from "./errors.ts";
import { NO_ATTACH } from "./issuance.ts";
import { journalEvidence, latest, type ControllerEvent, type ControllerJournal } from "./journal.ts";
import { proofPushHistory } from "./preparation.ts";
import { orphanProof, proofOutstanding } from "./batch-prover.ts";
import { provingPipelineFact } from "./preparation-facts.ts";
import { preparationHistory, requirePreparationIdle } from "./preparation-history.ts";
import { type Batch } from "./records.ts";
import { RecoveryInventoryRegistry } from "./host.ts";
import {
  boundStatement,
  queryRootAnchors,
  reconcileBound,
  validateRemoteSnapshotPrefixes,
  validateSnapshot,
  type RpcClientPeer,
  type RunnerHost,
  type SubsClientPeer,
} from "../runtime/controller-recovery.ts";
import type { RecoveryCommand } from "../storage/ssh-journal.ts";

export const RESTORE_REQUIRED_MESSAGE = "the controller's database lacks journaled batches; run restore first";

const CLOSED_STATES = new Set<Batch["state"]>(["rebuilt", "final", "fulfilled", "superseded"]);
const PREPARING_STATES = new Set<Batch["state"]>(["frozen", "staged", "committed_local", "proved", "checkpointed"]);
const COMMITTED_UNSENT_STATES = new Set<Batch["state"]>(["committed_local", "proved", "checkpointed"]);
const WATCHED_STATES = new Set<Batch["state"]>(["broadcast", "broadcast_uncertain", "mined"]);
const LIVE_STATES = new Set<Batch["state"]>([
  "frozen", "staged", "committed_local", "proved", "checkpointed",
  "issuing", "releasing", "rebuilding", "broadcast", "broadcast_uncertain", "mined", "final",
]);

export interface SubsProcessControl {
  readonly dataDir: string;
  stop(): Promise<void> | void;
  start(): Promise<void> | void;
}

export interface UnmanagedStoreRegistry {
  readonly boundEntries?: boolean;
  readonly offlineRecovery?: boolean;
  readonly inventory?: RecoveryInventory;
  ordersMap?(): ReadonlyMap<string, { readonly name: string; readonly status: string; readonly recipient_spk: string }>;
  order(oid: string): { readonly name: string; readonly status: string; readonly recipient_spk: string };
  restoreIssuing?(oid: string): void;
  unissue?(oid: string): void;
  unready?(oid: string): void;
  journalOk?(oid: string): boolean;
}

export interface WalletSpendMatch {
  readonly txid: string;
  readonly rootSeen: boolean;
}

export interface RecoveryHostControllerOptions {
  readonly databasePath: string;
  readonly journal: ControllerJournal;
  readonly store: UnmanagedStoreRegistry | RecoveryInventoryRegistry;
  readonly btc: RpcClientPeer;
  readonly spaced: RpcClientPeer;
  readonly subs: SubsClientPeer;
  readonly subsRead: SubsClientPeer;
  readonly subsProcess?: SubsProcessControl;
  readonly operatorWallet: string;
  readonly capabilities?: { readonly attach_txid: boolean };
  readonly snapshotDir: string;
  readonly readyTimeoutSeconds?: number;
  readonly network?: "regtest" | "mainnet";
  readonly recoveryBackend?: RecoveryCommand;
  readonly walletSpendWithRoot?: (outpoint: string, root: string) => Promise<readonly WalletSpendMatch[]> | readonly WalletSpendMatch[];
  readonly commitmentObservationOverride?: (b: Batch) => Promise<RecoveryStatement["entries"][number]["observation"]> | RecoveryStatement["entries"][number]["observation"];
  readonly onInsertReplayRow?: (row: Batch) => void;
  readonly onBeforeReplay?: (recovery: number | null) => void;
}

function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function parseSnapshotNumber(name: string): number {
  const head = basename(name).split("-", 1)[0]!;
  return /^\d+$/.test(head) ? Number(head) : -1;
}

export function listFilesWithPrefix(directory: string, prefix: string): Set<string> {
  const out = new Set<string>();
  if (!existsSync(directory)) return out;
  const walk = (cur: string, rel: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(cur, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) out.add(prefix + nextRel);
    }
  };
  walk(directory, "");
  return out;
}

function copyDirectoryTree(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name), to = join(destination, entry.name);
    if (entry.isDirectory()) copyDirectoryTree(from, to);
    else if (entry.isFile()) cpSync(from, to);
  }
}

export class RecoveryHostController {
  readonly db: BatchDatabase;
  readonly journal: ControllerJournal;
  readonly store: UnmanagedStoreRegistry | RecoveryInventoryRegistry;
  btc: RpcClientPeer;
  spaced: RpcClientPeer;
  subs: SubsClientPeer;
  subsRead: SubsClientPeer;
  readonly subsProcess: SubsProcessControl | undefined;
  readonly operatorWallet: string;
  readonly capabilities: { readonly attach_txid: boolean };
  readonly snapshotDir: string;
  readonly readyTimeoutSeconds: number;
  readonly network: "regtest" | "mainnet";
  readonly recoveryBackend: RecoveryCommand | undefined;
  walletSpendWithRootOverride: RecoveryHostControllerOptions["walletSpendWithRoot"] | undefined;
  commitmentObservationOverride: RecoveryHostControllerOptions["commitmentObservationOverride"] | undefined;
  onInsertReplayRow: ((row: Batch) => void) | undefined;
  onBeforeReplay: ((recovery: number | null) => void) | undefined;

  constructor(options: RecoveryHostControllerOptions) {
    this.db = new BatchDatabase(options.databasePath);
    try {
      this.journal = options.journal;
      this.store = options.store;
      this.btc = options.btc;
      this.spaced = options.spaced;
      this.subs = options.subs;
      this.subsRead = options.subsRead;
      this.subsProcess = options.subsProcess;
      this.operatorWallet = options.operatorWallet;
      this.capabilities = options.capabilities ?? { attach_txid: true };
      this.snapshotDir = options.snapshotDir;
      this.readyTimeoutSeconds = options.readyTimeoutSeconds ?? 120;
      this.network = options.network ?? "regtest";
      this.recoveryBackend = options.recoveryBackend;
      this.walletSpendWithRootOverride = options.walletSpendWithRoot;
      this.commitmentObservationOverride = options.commitmentObservationOverride;
      this.onInsertReplayRow = options.onInsertReplayRow;
      this.onBeforeReplay = options.onBeforeReplay;
      // Establish durable recovery requirement on open if journal holds missing batches.
      this.recoveryState();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  batches(space?: string): Batch[] {
    const all = this.db.batches();
    return space === undefined ? all : all.filter(b => b.space === space);
  }

  batch(bid: string): Batch {
    return this.db.get(bid);
  }

  alerts(): unknown[] {
    return this.db.alerts();
  }

  acknowledged(bid: string): Batch | undefined {
    return latest(this.journal.entries()).get(bid);
  }

  journalEntries(): readonly ControllerEvent[] {
    return this.journal.entries();
  }

  journalPosition(): number {
    return this.journal.entries().length;
  }

  journalDown(): boolean {
    try {
      this.journal.entries();
      return false;
    } catch {
      return true;
    }
  }

  missingBatches(): string[] {
    const entries = this.journal.entries();
    const journaled = latest(entries);
    const have = new Set(this.db.batches().map(b => b.bid));
    return [...journaled.keys()]
      .filter(bid => !have.has(bid))
      .sort((a, b) => (a.length - b.length) || a.localeCompare(b));
  }

  restorePending(): ControllerRecoveryRow | null {
    return this.db.pendingRecovery() ?? null;
  }

  recoveryState(): "required" | "incomplete" | "reconciling" | null {
    let pending = this.restorePending();
    if (!pending || pending.replayed_at) {
      const entries = this.journal.entries();
      const journaled = latest(entries);
      const have = new Set(this.db.batches().map(b => b.bid));
      const missing = [...journaled.keys()].filter(bid => !have.has(bid));
      if (missing.length > 0) {
        this.db.beginRecovery(journalEvidence(entries));
        pending = this.restorePending();
      }
    }
    if (!pending) return null;
    if (!pending.replayed_at) return "required";
    if (!pending.reconciled_at) return "incomplete";
    return "reconciling";
  }

  requireRestored(): void {
    const state = this.recoveryState();
    if (state === "required" || state === "incomplete") {
      throw new ControllerError({ code: "restore_required", message: RESTORE_REQUIRED_MESSAGE });
    }
    requirePreparationIdle(this.journal);
  }

  markSubsRestored(snapshot: string): void {
    requirePreparationIdle(this.journal);
    const pending = this.restorePending();
    if (!pending) refuse("controller recovery was not established", "invalid");
    this.db.markSubsRestored(pending.n, snapshot);
  }

  markRecovered(): void {
    requirePreparationIdle(this.journal);
    if (this.recoveryState() === "reconciling") {
      const pending = this.db.pendingRecoveries().map(r => r.n);
      if (pending.length) this.db.markReadyAll(pending);
    }
  }

  saveBatch(bid: string, fields: Partial<Omit<Batch, "bid">>, journal = true): Batch {
    const updated = this.db.patch(bid, fields);
    if (journal) this.journal.append(updated);
    return updated;
  }

  snapshot(label: string): { readonly dir: string; readonly name: string } {
    mkdirSync(this.snapshotDir, { recursive: true, mode: 0o700 });
    let maxSeq = 0;
    for (const entry of readdirSync(this.snapshotDir)) {
      const seq = parseSnapshotNumber(entry);
      if (seq > maxSeq) maxSeq = seq;
    }
    const name = `${String(maxSeq + 1).padStart(3, "0")}-${label}`;
    const dir = join(this.snapshotDir, name);
    mkdirSync(join(dir, "subs"), { recursive: true, mode: 0o700 });
    const subsFiles: Record<string, string> = {};
    if (this.subsProcess && existsSync(this.subsProcess.dataDir)) {
      copyDirectoryTree(this.subsProcess.dataDir, join(dir, "subs"));
      for (const rel of listFilesWithPrefix(join(dir, "subs"), "subs/")) {
        const subRel = rel.slice("subs/".length);
        subsFiles[rel] = sha256Hex(readFileSync(join(dir, "subs", subRel)));
      }
    }
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ label: name, files: subsFiles }));
    return { dir, name };
  }

  async subsStopped(): Promise<boolean> {
    try {
      await this.subsRead.get("/status");
      return false;
    } catch {
      return true;
    }
  }

  async subsReady(): Promise<boolean> {
    try {
      const res = await this.subsRead.get("/status");
      return Boolean(res && typeof res === "object");
    } catch {
      return false;
    }
  }

  async waitSubsReady(): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutSeconds * 1000;
    while (Date.now() < deadline) {
      if (await this.subsReady()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    refuse("subs did not answer /status after its start", "unavailable");
  }

  listRemoteSnapshots(): string[] {
    if (!this.recoveryBackend) refuse("remote recovery backend is not configured", "invalid");
    let listed: { snapshots?: unknown };
    try {
      listed = this.recoveryBackend.request<{ snapshots?: unknown }>({ op: "snapshot-list" });
    } catch (error) {
      throw new ControllerError({ code: "unavailable", message: error instanceof Error ? error.message : String(error) });
    }
    if (!Array.isArray(listed.snapshots) || listed.snapshots.some(s => typeof s !== "string")) {
      refuse("remote snapshot list invalid", "invalid");
    }
    return listed.snapshots as string[];
  }

  materializeRemoteSnapshot(name: string, destination: string): { snapshot?: unknown; kind?: unknown } {
    if (!this.recoveryBackend) refuse("remote recovery backend is not configured", "invalid");
    let result: { snapshot?: unknown; kind?: unknown };
    try {
      result = this.recoveryBackend.request<{ snapshot?: unknown; kind?: unknown }>({
        op: "snapshot-get",
        snapshot: name,
        directory: destination,
      });
    } catch (error) {
      throw new ControllerError({ code: "unavailable", message: error instanceof Error ? error.message : String(error) });
    }
    if (result.snapshot !== name || result.kind !== "checkpoint") {
      refuse("remote coordinated snapshot identity differs", "invalid");
    }
    const manifest = JSON.parse(readFileSync(join(destination, "manifest.json"), "utf8")) as {
      store_journal: unknown;
      controller_journal: unknown;
    };
    const parsePos = (v: unknown): number => {
      if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const seq = (v as { sequence?: unknown }).sequence;
        if (typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0) return seq;
      }
      return refuse("invalid snapshot journal position", "invalid");
    };
    validateRemoteSnapshotPrefixes(destination, {
      storePosition: parsePos(manifest.store_journal),
      controllerPosition: parsePos(manifest.controller_journal),
    }, this.recoveryBackend);
    return result;
  }

  validateOfflineSnapshot(snapDir: string, manifest?: unknown): void {
    if (!(this.store instanceof RecoveryInventoryRegistry)) return;
    validateSnapshot(snapDir, this.store.inventory, this.journalPosition(), manifest);
  }

  async rootAnchors(options: { readonly attempts?: number; readonly sleepMs?: number; readonly onSleep?: (ms: number) => Promise<void> | void } = {}): Promise<unknown[]> {
    return await queryRootAnchors(this.spaced, options);
  }

  private runnerHostView(): RunnerHost {
    return {
      network: this.network,
      store: { url: "http://127.0.0.1:1", operator_token_file: "/unused", db: "/unused", journal_dir: "/unused" },
      controller: { dir: dirname(this.snapshotDir), journal_dir: dirname(this.snapshotDir), operator_wallet: this.operatorWallet, snapshot_dir: this.snapshotDir },
      bitcoind: { url: "http://127.0.0.1:1", cookie_file: "/unused" },
      spaced: { url: "http://127.0.0.1:1", cookie_file: "/unused" },
      subs: {
        url: "http://127.0.0.1:1",
        data_dir: this.subsProcess?.dataDir ?? "/unused",
        stop_command: ["/bin/true"],
        start_command: ["/bin/true"],
        capabilities: this.capabilities,
        readClient: this.subsRead,
        writeClient: this.subs,
      },
      relay: { url: "http://127.0.0.1:1" },
      verifier: "/unused",
    };
  }

  async reconcileBound(): Promise<void> {
    if (!(this.store instanceof RecoveryInventoryRegistry)) {
      refuse("reconcileBound requires RecoveryInventoryRegistry", "invalid");
    }
    try {
      await reconcileBound(this.runnerHostView(), this.store.inventory, this.db, this.journal, {
        core: this.btc,
        spaced: this.spaced,
      });
    } catch (error) {
      if (error instanceof ControllerError) throw error;
      refuse(error instanceof Error ? error.message : String(error));
    }
  }

  async boundStatement(): Promise<RecoveryStatement> {
    if (!(this.store instanceof RecoveryInventoryRegistry)) {
      refuse("boundStatement requires RecoveryInventoryRegistry", "invalid");
    }
    try {
      return await boundStatement(
        this.runnerHostView(),
        this.store.inventory,
        this.db,
        this.journal,
        { core: this.btc, spaced: this.spaced },
        this.commitmentObservationOverride,
      );
    } catch (error) {
      if (error instanceof ControllerError) throw error;
      refuse(error instanceof Error ? error.message : String(error));
    }
  }

  async subsHolds(b: Batch): Promise<boolean> {
    if (!b.root) return false;
    for (const m of b.members) {
      let handleName: string;
      if (this.store instanceof RecoveryInventoryRegistry) {
        const row = this.store.inventory.orders.find(o => o.id === m);
        if (!row) return false;
        handleName = row.handle;
      } else {
        handleName = this.store.order(m).name;
      }
      const label = handleName.split("@", 1)[0]!;
      let info: unknown;
      try {
        info = await this.subsRead.get(`/spaces/${b.space}/handles/${label}`);
      } catch (error) {
        if (error instanceof Error && /404|not found/i.test(error.message)) return false;
        throw error;
      }
      if (!info || typeof info !== "object" || (info as { commitment_root?: unknown }).commitment_root !== b.root) {
        return false;
      }
    }
    return true;
  }

  async txPosition(txid: string): Promise<{ height: number; confirmations: number } | null> {
    return transactionBlock(this.btc, txid);
  }

  async commitmentSeen(bid: string): Promise<boolean> {
    const b = this.batch(bid);
    if (!b.txid) return false;
    if (await this.txPosition(b.txid)) return true;
    return (await mempoolIds(this.btc)).includes(b.txid);
  }

  async captureBytes(bid: string): Promise<boolean> {
    this.requireRestored();
    return await this.captureBytesInternal(bid);
  }

  private async captureBytesInternal(bid: string): Promise<boolean> {
    const b = this.batch(bid);
    if (!b.txid || (b.raw && b.ancestors)) return Boolean(b.raw && b.ancestors);
    const captured = await captureTransaction(this.btc, b.txid, b.raw);
    if (!captured) return false;
    this.saveBatch(bid, { raw: captured.raw, ancestors: JSON.stringify(captured.ancestors) });
    return true;
  }

  async rebroadcastCommitment(bid: string): Promise<string> {
    this.requireRestored();
    const b = this.batch(bid);
    if (b.state !== "broadcast" && b.state !== "broadcast_uncertain") refuse("nothing to recover");
    if (await this.commitmentSeen(bid)) refuse("the commitment is still on the chain or in the mempool");
    const acked = this.acknowledged(bid);
    if (!b.raw || !b.ancestors || !acked || acked.txid !== b.txid || acked.raw !== b.raw) {
      this.db.pauseMissingCommitmentBytes(bid);
      refuse("no journaled commitment bytes: recovery paused for the owner");
    }
    if ((acked.ancestors ?? null) !== (b.ancestors ?? null)) {
      refuse("the ancestors' bytes aren't the journaled ones; nothing sent");
    }
    const pool = new Set(await mempoolIds(this.btc));
    const ancestors = JSON.parse(b.ancestors) as [string, string][];
    for (const [atxid, araw] of ancestors) {
      if (pool.has(atxid) || await this.txPosition(atxid)) continue;
      await this.btc.call("sendrawtransaction", araw);
    }
    const txid = String(await this.btc.call("sendrawtransaction", b.raw));
    this.saveBatch(bid, { recovery_paused: 0 });
    return txid;
  }

  async readback(bid: string): Promise<Record<string, unknown>> {
    requirePreparationIdle(this.journal);
    const b = this.batch(bid);
    if (b.state !== "broadcast_uncertain") return { adopted: false, reason: "not uncertain" };
    if (!b.root || !b.delegate_in) refuse("uncertain broadcast lacks readback identity");
    const chain = await spacedCommitment(this.spaced, b.space, b.root);
    let mempoolMatch: string | null = null;
    for (const candidate of await mempoolIds(this.btc)) {
      const tx = await this.btc.call("getrawtransaction", candidate, true);
      if (delegateSpend(tx, candidate, b.delegate_in, b.root)) {
        if (mempoolMatch && mempoolMatch !== candidate) refuse("conflicting mempool delegate spends");
        mempoolMatch = candidate;
      }
    }
    const walletMatches = this.walletSpendWithRootOverride && b.delegate_in && b.root
      ? await this.walletSpendWithRootOverride(b.delegate_in, b.root)
      : [];
    const positive = new Set<string>();
    if (mempoolMatch) positive.add(mempoolMatch);
    for (const w of walletMatches) if (w.rootSeen) positive.add(w.txid);
    const evidence = { getcommitment: chain, mempool: mempoolMatch, wallet: walletMatches };
    if (positive.size === 1) {
      const [adoptedTxid] = [...positive];
      this.saveBatch(bid, { state: "broadcast", txid: adoptedTxid!, answer: JSON.stringify({ adopted: adoptedTxid }) });
      await this.captureBytesInternal(bid);
      return { adopted: true, txid: adoptedTxid!, evidence };
    }
    return { adopted: false, txid: null, reason: positive.size > 1 ? "conflicting candidates" : "no commitment transaction found", evidence };
  }

  async attachTxid(bid: string): Promise<unknown> {
    this.requireRestored();
    if (!this.capabilities.attach_txid) refuse(NO_ATTACH);
    const b = this.batch(bid);
    if (!b.txid) refuse("no adopted txid to attach");
    this.journal.appendEvent("attach_txid_intent", { bid, space: b.space, txid: b.txid });
    const answer = await this.subs.post(`/spaces/${b.space}/commit/txid`, { txid: b.txid });
    this.journal.appendEvent("attach_txid_answer", { bid, answer: (answer ?? null) as never });
    return answer;
  }

  // Guarded action entrypoints verifying restore_required before any mutation or send
  freeze(_space: string): never { this.requireRestored(); return refuse("freeze unused on recovery host controller"); }
  issue(_bid: string, _feeRate = 1): never { this.requireRestored(); return refuse("issue unused on recovery host controller"); }
  resume(_bid: string): never { this.requireRestored(); return refuse("resume unused on recovery host controller"); }
  watch(_bid: string): never { this.requireRestored(); return refuse("watch unused on recovery host controller"); }
  verifyCertificates(_bid: string): never { this.requireRestored(); return refuse("verifyCertificates unused on recovery host controller"); }
  checkpoint(_bid: string): never { this.requireRestored(); return refuse("checkpoint unused on recovery host controller"); }
  rollbackLocal(_bid: string): never { this.requireRestored(); return refuse("rollbackLocal unused on recovery host controller"); }

  replay(recovery: number | null): void {
    if (this.onBeforeReplay) this.onBeforeReplay(recovery);
    const entries = this.journal.entries();
    const values = [...latest(entries).values()];
    if (recovery === null) {
      // Idempotent replay verification on an already-current database (e.g. A18).
      const pending = this.restorePending();
      const targetRecovery = pending ? pending.n : this.db.beginRecovery(journalEvidence(entries));
      this.db.replay(values, targetRecovery, journalEvidence(entries), this.onInsertReplayRow);
      if (!pending) {
        this.db.markReconciled(targetRecovery);
        this.db.markReady(targetRecovery);
      }
      return;
    }
    this.db.replay(values, recovery, journalEvidence(entries), this.onInsertReplayRow);
  }

  async restoreFromJournal(): Promise<[string, string][]> {
    requirePreparationIdle(this.journal);
    const pending = this.restorePending();
    if (!pending || !pending.replayed_at) {
      this.replay(pending ? pending.n : null);
    }
    const log = await this.reconcile();
    if (pending) {
      this.db.markReconciled(pending.n);
    }
    return log;
  }

  private async reconcile(): Promise<[string, string][]> {
    requirePreparationIdle(this.journal);
    if (this.store instanceof RecoveryInventoryRegistry) {
      await this.reconcileBound();
      return [];
    }
    const store = this.store;
    const log: [string, string][] = [];
    const orders = store.ordersMap ? store.ordersMap() : new Map<string, { name: string; status: string; recipient_spk: string }>();
    for (const initial of this.batches()) {
      let b = initial;
      const bid = b.bid;
      if (PREPARING_STATES.has(b.state) && b.members.some(m => !orders.has(m))) {
        this.saveBatch(bid, { state: "rebuilt" });
        log.push([bid, "rebuilt: a member is missing from the restored registry"]);
        continue;
      }
      if (COMMITTED_UNSENT_STATES.has(b.state) && !(await this.subsHolds(b))) {
        this.saveBatch(bid, { state: "rebuilt" });
        log.push([bid, "rebuilt: the restored subs doesn't hold its local commitment (the snapshot predates it); its members stay paid"]);
        continue;
      }
      if (b.state === "issuing" && b.intent) {
        this.saveBatch(bid, { state: "broadcast_uncertain", attempted: 1 });
        log.push([bid, "journaled intent without an answer: broadcast_uncertain"]);
      } else if (WATCHED_STATES.has(b.state) || b.state === "final") {
        this.saveBatch(bid, { attempted: 1 }, false);
      }
      b = this.batch(bid);
      if (b.state !== "rebuilt" && b.state !== "superseded" && (b.intent || WATCHED_STATES.has(b.state) || b.state === "final")) {
        for (const m of b.members) {
          if (store.order(m).status === "converted") {
            store.restoreIssuing?.(m);
            log.push([m, "marked issuing again before anything else"]);
          }
        }
      }
    }
    const live = new Set<string>();
    for (const b of this.batches()) {
      if (LIVE_STATES.has(b.state)) {
        for (const m of b.members) live.add(m);
      }
    }
    for (const [oid, info] of orders.entries()) {
      if (live.has(oid)) continue;
      let status = info.status;
      if (status === "ready") {
        store.unready?.(oid);
        status = "issuing";
      }
      if (status === "issuing") {
        store.unissue?.(oid);
        log.push([oid, "issuing with no live batch: paid again"]);
      }
    }
    for (const b of this.batches()) {
      if (b.state === "broadcast_uncertain") {
        const rb = await this.readback(b.bid);
        log.push([b.bid, `readback: ${String(rb.adopted)}`]);
      }
    }
    return log;
  }

  private async batchReadiness(b: Batch, history: readonly ControllerEvent[]): Promise<readonly [string, string]> {
    const st = b.state;
    try {
      const pending = proofOutstanding(history, b, this.journal);
      if (pending) return ["waiting", pending];
    } catch { return ["waiting", "controller proof history or receipt unavailable"]; }
    if (history.some(e => e.bid === b.bid && (e.kind === "proof_push_intent" || e.kind === "proof_push_completion"))) {
      try {
        const pushes = proofPushHistory(history, b.bid, b.space, b.root ?? "");
        if (pushes.unresolved !== null) return ["waiting", "native proof push outcome uncertain, reconcile before continuing"];
        if (COMMITTED_UNSENT_STATES.has(st)) {
          const pipeline = provingPipelineFact(await this.subsRead.get(`/spaces/${b.space}/pipeline`));
          if (pipeline.root !== b.root || !pipeline.pending || pipeline.txid !== null)
            return ["waiting", "native proof pipeline differs from the local commitment"];
          if (pipeline.pendingProofs !== 0 || pipeline.steps.proving !== "complete") {
            if (!pipeline.provingJobActive && pipeline.proofIndex !== null && pushes.completed.has(pipeline.proofIndex))
              return ["waiting", "recorded proof job disappeared at the same index, reconcile without resubmission"];
            return ["waiting", "native proof work remains incomplete"];
          }
        }
      } catch {
        return ["waiting", "native proof history or pipeline unavailable"];
      }
    }
    if (CLOSED_STATES.has(st)) return ["closed", st];
    if (st === "frozen" || st === "staged") return ["reconciled", "not committed locally: the cycle continues from staging"];
    if (COMMITTED_UNSENT_STATES.has(st)) {
      if (await this.subsHolds(b)) return ["reconciled", "subs holds its local commitment; never sent"];
      return ["waiting", "subs doesn't hold its local commitment"];
    }
    if (b.recovery_paused) return ["paused", "recovery paused for the owner"];
    if (st === "issuing") {
      if (!b.attempted) return ["reconciled", "never sent: a resume repeats the binding check, journals the intent again and sends once"];
      return ["waiting", "attempted without an answer"];
    }
    if (st === "broadcast_uncertain") {
      return ["waiting", "uncertain: no transaction carrying its root found yet; read back again (finding nothing proves nothing)"];
    }
    if (await this.commitmentSeen(b.bid)) {
      return ["reconciled", "its transaction is on this node's chain or in its mempool"];
    }
    if (b.raw && b.ancestors) {
      const n = (JSON.parse(b.ancestors) as unknown[]).length;
      const suffix = n ? `, with its ${n} unconfirmed ancestor${n > 1 ? "s" : ""}` : "";
      return ["waiting", `its transaction is on neither this node's chain nor its mempool: rebroadcast the journaled bytes${suffix}`];
    }
    return ["waiting", "its transaction isn't seen and no bytes were journaled"];
  }

  async recoveryReport(): Promise<Record<string, unknown>> {
    const waiting: string[] = [];
    const paused: string[] = [];
    let history: readonly ControllerEvent[] = [];
    try {
      history = this.journal.entries();
      const prep = preparationHistory(history);
      const ids = new Set(this.batches().map(b => b.bid));
      if (orphanProof(history, this.batches())) waiting.push("prover history has no corresponding batch or operation");
      if (history.some(e => (e.kind === "proof_push_intent" || e.kind === "proof_push_completion") &&
          (typeof e.bid !== "string" || !ids.has(e.bid)))) waiting.push("proof history has no corresponding local batch");
      if (prep.owner !== null || prep.unresolved !== null) {
        waiting.push("preparation effect or global pending owner requires reconciliation");
      }
    } catch {
      waiting.push("preparation journal unavailable");
    }
    const state = this.recoveryState();
    if (state === "required" || state === "incomplete") {
      let missing: string[] = [];
      try { missing = this.missingBatches(); } catch { /* journal unavailable */ }
      waiting.push(RESTORE_REQUIRED_MESSAGE + (missing.length ? ` (missing: ${missing.join(", ")})` : ` (the restore is ${state})`));
    }
    const batchesOut: Record<string, unknown> = {};
    for (const b of this.batches()) {
      const [verdict, why] = await this.batchReadiness(b, history);
      batchesOut[b.bid] = { space: b.space, state: b.state, verdict, why };
      if (verdict === "waiting") waiting.push(`${b.bid}: ${why}`);
      else if (verdict === "paused") paused.push(`${b.bid}: ${why}`);
    }
    const spacesOut: Record<string, unknown> = {};
    const spaceNames = [...new Set(this.batches().map(b => b.space))].sort();
    for (const space of spaceNames) {
      const pipe = (await this.subsRead.get(`/spaces/${space}/pipeline`)) as { root?: string | null; txid?: string | null } | null;
      const chain = (await spacedCommitment(this.spaced, space)) as { state_root?: string | null } | null;
      const subsRoot = pipe?.root ?? null;
      const subsTxid = pipe?.txid ?? null;
      const chainRoot = chain?.state_root ?? null;
      const ours = this.batches(space).filter(b => b.root === subsRoot && subsRoot !== null && b.state !== "rebuilt" && b.state !== "superseded");
      const last = ours.at(-1) ?? null;
      const entry: Record<string, unknown> = {
        subs_root: subsRoot,
        subs_txid: subsTxid,
        chain_root: chainRoot,
        batch: last?.bid ?? null,
      };
      if (subsRoot === chainRoot) {
        entry.root = "matches the chain";
      } else if (
        last &&
        (PREPARING_STATES.has(last.state) || last.state === "issuing" || last.state === "broadcast" || last.state === "broadcast_uncertain") &&
        chainRoot === last.prior_root
      ) {
        entry.root = `one local commitment ahead of the chain (${last.bid}, ${last.state})`;
      } else {
        entry.root = "doesn't match the chain";
        waiting.push(`${space}: subs' root ${String(subsRoot)} doesn't match the chain's ${String(chainRoot)}`);
      }
      if (last && last.txid && subsTxid !== last.txid) {
        if (!this.capabilities.attach_txid) {
          entry.attach = "paused: " + NO_ATTACH;
          paused.push(`${space}: subs lacks ${last.bid}'s txid and can't be told`);
        } else if (chainRoot === last.root) {
          entry.attach = `needed: attach ${last.bid}'s adopted txid`;
          waiting.push(`${space}: attach ${last.bid}'s adopted txid to subs`);
        } else {
          entry.attach = `needed once ${last.bid}'s commitment is mined`;
          waiting.push(`${space}: attach ${last.bid}'s txid once it is mined`);
        }
      }
      spacesOut[space] = entry;
    }
    return { ready: waiting.length === 0, waiting, paused, batches: batchesOut, spaces: spacesOut };
  }
}
