import { type RpcClientPeer, HttpRpcPeer, captureTransaction, coreTransactionAbsent, delegateSpend, spacedCommitment, transactionBlock } from "../controller/chain-rpc.ts";
import { BitcoinRpc } from "../bitcoin/rpc.ts";
import { execFile } from "node:child_process";
import { SINGLE_USE } from "../http-client.ts";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, fsyncSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { requirePreparationInventory, requireRecoveryInventory, requireRecoveryProof } from "../controller/proof-recovery.ts";
import { proofReadback, validProver, type BatchProverConfig } from "../controller/prover-http.ts";
import { BatchDatabase } from "../controller/database.ts";
import { FileControllerJournal, RemoteControllerJournal, journalEvidence, latest, type ControllerJournal } from "../controller/journal.ts";
import { requireLatestJournaledBatchState, restoreControllerJournalOwned, validateCompletedControllerReplay } from "../controller/restore.ts";
import { batch as validBatch, outpoint, type Batch } from "../controller/records.ts";
import { RecoveryCommand, backendReference, sameBackend, type RecoveryBackendReference } from "../storage/ssh-journal.ts";
import type { Json } from "../storage/codec.ts";
import type { RecoveryInventory, RecoveryStatement } from "../application/reconciliation-records.ts";
import type { PreparedBinding } from "../application/prepared-recovery.ts";
import { inspectPrepared, missingEntry, excludePreparedSpend, preparedPipeline } from "./prepared-recovery.ts";
import { proofHash, statement as validateStatement, type ControllerReceipt } from "../application/reconciliation-records.ts";
import { relayCommitments } from "../application/restored-delivery.ts";
import { replacingHost } from "./installation-fence.ts";
import type { RuntimeConfig } from "./config.ts";

const executeFile = promisify(execFile);
const fail = (message: string): never => { throw Error(message); };
const object = (value: unknown, message = "invalid recovery object"): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(message);
  return value as Record<string, unknown>;
};
const hex = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
function validPath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && value.length <= 4096 && !value.includes("\0");
}
function validUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4096) return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !!url.hostname && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}
function validCommand(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 32 &&
    value.every(part => typeof part === "string" && part.length > 0 && part.length <= 4096 && !part.includes("\0"));
}
function required(value: unknown, message: string): Record<string, unknown> {
  const row = object(value, message); return row;
}

export type { RpcClientPeer } from "../controller/chain-rpc.ts";

export interface SubsClientPeer {
  get(path: string): Promise<unknown> | unknown;
  post(path: string, body?: unknown): Promise<unknown> | unknown;
}

export interface RunnerHost {
  readonly prover?: BatchProverConfig;
  readonly network: "mainnet" | "regtest";
  readonly store: { readonly url: string; readonly operator_token_file: string; readonly db: string; readonly journal_dir: string };
  readonly controller: { readonly dir: string; readonly journal_dir: string; readonly journal_name?: string; readonly operator_wallet: string; readonly snapshot_dir?: string };
  readonly bitcoind: { readonly url: string; readonly cookie_file: string };
  readonly spaced: { readonly url: string; readonly cookie_file: string };
  readonly subs: { readonly url: string; readonly write_url?: string; readonly data_dir: string; readonly stop_command: string[]; readonly start_command: string[];
    readonly command_timeout?: number; readonly ready_timeout?: number; readonly capabilities: { readonly attach_txid: boolean };
    readonly readClient?: SubsClientPeer; readonly writeClient?: SubsClientPeer };
  readonly relay: { readonly url: string };
  readonly verifier: string;
  readonly recovery_backend?: RecoveryBackendReference;
}

function readHost(file: string, runtime: RuntimeConfig): RunnerHost {
  const raw = readFileSync(file);
  if (raw.length > 65_536) fail("runner recovery configuration exceeds bounds");
  const value = object(JSON.parse(raw.toString("utf8")), "invalid runner recovery configuration");
  for (const key of ["store", "controller", "bitcoind", "spaced", "subs", "relay"]) required(value[key], `invalid runner ${key} configuration`);
  const store = object(value.store), controller = object(value.controller), bitcoind = object(value.bitcoind), spaced = object(value.spaced),
    subs = object(value.subs), relay = object(value.relay);
  const network = value.network === "mainnet" || value.network === "regtest" ? value.network : fail("invalid runner network");
  if (network !== (runtime.network === "main" ? "mainnet" : "regtest")) fail("runner and store recovery networks differ");
  if (store.implementation !== "typescript" || !validUrl(store.url) || !validPath(store.operator_token_file) || !validPath(store.db) || !validPath(store.journal_dir))
    fail("invalid runner store configuration");
  if (resolve(store.db as string) !== resolve(runtime.database) || resolve(store.journal_dir as string) !== resolve(runtime.journalDirectory))
    fail("runner and store recovery paths differ");
  if (!validPath(controller.dir) || !validPath(controller.journal_dir) || typeof controller.operator_wallet !== "string" ||
      !controller.operator_wallet || controller.operator_wallet.length > 256 ||
      controller.journal_name !== undefined && (typeof controller.journal_name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(controller.journal_name)) ||
      controller.snapshot_dir !== undefined && !validPath(controller.snapshot_dir)) fail("invalid runner controller configuration");
  if (!validUrl(bitcoind.url) || !validPath(bitcoind.cookie_file) || !validUrl(spaced.url) || !validPath(spaced.cookie_file))
    fail("invalid runner chain configuration");
  if ((bitcoind.url as string).replace(/\/$/, "") !== runtime.core.url.replace(/\/$/, "") ||
      resolve(bitcoind.cookie_file as string) !== resolve(runtime.core.cookiePath)) fail("runner and store Core configuration differ");
  const capabilities = object(subs.capabilities, "invalid subs capabilities");
  if (!validUrl(subs.url) || subs.write_url !== undefined && !validUrl(subs.write_url) || !validPath(subs.data_dir) ||
      !validCommand(subs.stop_command) || !validCommand(subs.start_command) || typeof capabilities.attach_txid !== "boolean" ||
      subs.command_timeout !== undefined && (typeof subs.command_timeout !== "number" || subs.command_timeout <= 0 || subs.command_timeout > 86_400) ||
      subs.ready_timeout !== undefined && (typeof subs.ready_timeout !== "number" || subs.ready_timeout <= 0 || subs.ready_timeout > 86_400))
    fail("invalid runner subs configuration");
  if (!validUrl(relay.url) || !validPath(value.verifier)) fail("invalid runner relay or verifier configuration");
  const host = value as unknown as RunnerHost;
  const backend = value.recovery_backend === undefined ? undefined : backendReference(value.recovery_backend);
  if ("prover" in value && (!backend || !validProver(value.prover) || (subs.write_url ?? subs.url) !== subs.url))
    fail("invalid recovery proof configuration");
  if (!sameBackend(runtime.recoveryBackend, backend)) fail("runner and store recovery backends differ");
  if (backend && (!validPath(controller.snapshot_dir) || value.version !== 2)) fail("remote recovery requires version 2 and an absolute snapshot directory");
  return backend ? { ...host, recovery_backend: backend } : host;
}

async function subsRequest(base: string, path: string, body?: unknown, absent = false): Promise<unknown> {
  const response = await fetch(base.replace(/\/$/, "") + path, { method: body === undefined ? "GET" : "POST", redirect: "error",
    headers: body === undefined ? SINGLE_USE : { ...SINGLE_USE, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000) });
  const text = await response.text();
  if (text.length > 4 * 1024 * 1024) fail("subs response exceeds bounds");
  if (absent && response.status === 404) return null;
  if (!response.ok) fail(`subs HTTP ${response.status}`);
  return text ? JSON.parse(text) : null;
}
async function subsStopped(url: string): Promise<boolean> {
  try { await fetch(url.replace(/\/$/, "") + "/status", { signal: AbortSignal.timeout(2_000), redirect: "error", headers: SINGLE_USE }); return false; }
  catch (error) { return (error as { cause?: { code?: unknown } }).cause?.code === "ECONNREFUSED"; }
}
async function waitSubsReady(url: string, seconds: number): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    try { if (object(await subsRequest(url, "/status"))) return; } catch { /* not ready */ }
    await new Promise(done => setTimeout(done, 250));
  }
  fail("subs did not answer /status after its start");
}
async function runControl(command: readonly string[], seconds: number): Promise<void> {
  await executeFile(command[0]!, [...command.slice(1)], { timeout: seconds * 1000, maxBuffer: 1024 * 1024, windowsHide: true });
}
async function hostSubsGet(host: RunnerHost, path: string, absent = false): Promise<unknown> {
  if (host.subs.readClient) {
    try { return await host.subs.readClient.get(path); }
    catch (error) {
      if (absent && error instanceof Error && /404|not found/i.test(error.message)) return null;
      throw error;
    }
  }
  return await subsRequest(host.subs.url, path, undefined, absent);
}
async function hostSubsPost(host: RunnerHost, path: string, body?: unknown): Promise<unknown> {
  if (host.subs.writeClient) return await host.subs.writeClient.post(path, body);
  return await subsRequest(host.subs.write_url ?? host.subs.url, path, body);
}

function snapshotNumber(name: string): number {
  const head = name.split("-", 1)[0]!;
  return /^\d+$/.test(head) ? Number(head) : -1;
}
function* walkFiles(directory: string, prefix = ""): Generator<readonly [string, string]> {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name), relative = prefix ? `${prefix}/${entry.name}` : entry.name, info = lstatSync(path);
    if (info.isSymbolicLink()) fail("coordinated recovery set contains a symbolic link");
    if (entry.isDirectory()) yield* walkFiles(path, relative);
    else if (entry.isFile()) yield [relative, path];
    else fail("coordinated recovery set contains a non-file object");
  }
}
function journalPosition(value: unknown): number {
  if (integer(value)) return value;
  const row = object(value, "invalid snapshot journal position");
  if (Object.keys(row).sort().join() === "hash,sequence" && integer(row.sequence)) return row.sequence;
  return fail("invalid snapshot journal position");
}
export function validateSnapshot(
  directory: string,
  inventory: Pick<RecoveryInventory, "store" | "sequence">,
  controllerPosition: number,
  explicitManifest?: unknown,
): { readonly name: string; readonly files: Record<string, string>; readonly storePosition: number; readonly controllerPosition: number } {
  const manifest = explicitManifest !== undefined
    ? object(explicitManifest, "invalid coordinated recovery manifest")
    : (() => {
        const manifestPath = join(directory, "manifest.json");
        if (!existsSync(manifestPath) || statSync(manifestPath).size > 4 * 1024 * 1024) fail("coordinated snapshot manifest unavailable");
        return object(JSON.parse(readFileSync(manifestPath, "utf8")), "invalid coordinated recovery manifest");
      })();
  const files = object(manifest.files, "invalid coordinated recovery files") as Record<string, unknown>;
  if (Object.keys(files).length < 1 || Object.keys(files).length > 4096 ||
      Object.entries(files).some(([path, digest]) => path.startsWith("/") || path.split("/").includes("..") || typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)))
    fail("invalid coordinated recovery manifest files");
  const actual = new Map<string, string>();
  for (const [relative, path] of walkFiles(directory)) if (relative !== "manifest.json") actual.set(relative, sha256(readFileSync(path)));
  if (actual.size !== Object.keys(files).length || [...actual].some(([path, digest]) => files[path] !== digest))
    fail("coordinated recovery set does not match its manifest");
  const storePosition = journalPosition(manifest.store_journal), controllerSnapshotPosition = journalPosition(manifest.controller_journal);
  if (storePosition > inventory.sequence || controllerSnapshotPosition > controllerPosition) fail("coordinated snapshot exceeds journal history");
  const db = new DatabaseSync(join(directory, "registry.db"), { readOnly: true });
  try {
    const row = db.prepare("select store from store_meta where id=1").get() as { store?: unknown } | undefined;
    if (!row || row.store !== inventory.store) fail("coordinated snapshot belongs to a different store");
  } finally { db.close(); }
  return { name: directory.split("/").pop()!, files: files as Record<string, string>, storePosition, controllerPosition: controllerSnapshotPosition };
}
function copyTree(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name), to = join(destination, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) {
      cpSync(from, to);
      const fd = openSync(to, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
    } else fail("snapshot subs contains a non-file object");
  }
  const fd = openSync(destination, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
}
function exactFiles(root: string, files: Record<string, string>): boolean {
  const held = new Map<string, string>();
  if (!existsSync(root)) return false;
  for (const [relative, path] of walkFiles(root)) held.set(`subs/${relative}`, sha256(readFileSync(path)));
  return held.size === Object.keys(files).length && [...held].every(([path, digest]) => files[path] === digest);
}

function sameBatchValue(left: Batch, right: Batch): boolean {
  const keys = Object.keys(left).sort() as (keyof Batch)[], encode = (value: Batch) => JSON.stringify(keys.map(key => [key, value[key]]));
  return encode(left) === encode(right);
}
export function validateRemoteSnapshotPrefixes(directory: string, positions: { storePosition: number; controllerPosition: number }, command: RecoveryCommand) {
  const store = new DatabaseSync(join(directory, "registry.db"), { readOnly: true });
  try {
    const rows = store.prepare("select seq,payload,acknowledged from outbox order by seq").all() as unknown as { seq: number; payload: string; acknowledged: number }[];
    if (rows.length !== positions.storePosition || rows.some((row, index) => row.seq !== index + 1 || row.acknowledged !== 1))
      fail("store snapshot journal acknowledgments are not a complete acknowledged prefix");
    let after = 0, head: number | undefined;
    while (after < rows.length) {
      const page = command.request<{ entries: { sequence: number; sha256: string; data: string }[]; head: number }>({ op: "journal-read", stream: "store", after, limit: 8192 });
      if (!Array.isArray(page.entries) || !integer(page.head) || head !== undefined && page.head !== head || page.head < rows.length) fail("store remote journal prefix changed");
      head = page.head;
      if (!page.entries.length) fail("store remote journal prefix incomplete");
      for (const item of page.entries) {
        if (item.sequence !== after + 1 || createHash("sha256").update(Buffer.from(item.data, "base64")).digest("hex") !== item.sha256) fail("store remote journal bytes invalid");
        if (after < rows.length && Buffer.from(item.data, "base64").toString("utf8") !== rows[after]!.payload) fail("store snapshot differs from exact remote prefix");
        after++;
        if (after === rows.length) break;
      }
    }
  } finally { store.close(); }
  const controller = new DatabaseSync(join(directory, "controller.db"), { readOnly: true });
  try {
    const entries = new RemoteControllerJournal(command).entries().slice(0, positions.controllerPosition);
    if (entries.length !== positions.controllerPosition) fail("controller snapshot exceeds remote history");
    const expected = latest(entries);
    const actual = new Map<string, Batch>();
    for (const rowValue of controller.prepare("select * from batches").all() as unknown as Record<string, unknown>[]) {
      const value = validBatch({ ...rowValue, members: JSON.parse(String(rowValue.members)) });
      actual.set(value.bid, value);
    }
    if (actual.size !== expected.size || [...actual].some(([bid, value]) => !expected.has(bid) || !sameBatchValue(value, expected.get(bid)!)))
      fail("controller snapshot differs from exact remote prefix");
    return journalEvidence(entries);
  } finally { controller.close(); }
}

async function selectSnapshot(host: RunnerHost, pendingSnapshot: string | null, command: RecoveryCommand | undefined, inventory: RecoveryInventory, controllerPosition: number, stages: string[]) {
  const snapshotDirectory = host.controller.snapshot_dir ?? join(host.controller.journal_dir, "snapshots");
  mkdirSync(snapshotDirectory, { recursive: true, mode: 0o700 });
  if (command) {
    const listed = command.request<{ snapshots: string[] }>({ op: "snapshot-list" });
    if (!Array.isArray(listed.snapshots) || listed.snapshots.some(name => typeof name !== "string")) fail("remote snapshot list invalid");
    const names = listed.snapshots.filter(name => snapshotNumber(name) >= 0 && (!pendingSnapshot || name === pendingSnapshot));
    if (!names.length) fail("no acknowledged coordinated snapshot; nothing was done");
    const name = names.reduce((a, b) => snapshotNumber(a) >= snapshotNumber(b) ? a : b);
    const stage = mkdtempSync(join(snapshotDirectory, ".restore-")), destination = join(stage, name);
    stages.push(stage);
    const result = command.request<{ snapshot?: unknown; kind?: unknown }>({ op: "snapshot-get", snapshot: name, directory: destination });
    if (result.snapshot !== name || result.kind !== "checkpoint") fail("remote coordinated snapshot identity differs");
    const validated = validateSnapshot(destination, inventory, controllerPosition);
    const prefix = validateRemoteSnapshotPrefixes(destination, validated, command);
    return { directory: destination, validated, prefix };
  }
  if (!existsSync(snapshotDirectory)) fail("no coordinated snapshot; nothing was done");
  const names = readdirSync(snapshotDirectory).filter(name => snapshotNumber(name) >= 0 && (!pendingSnapshot || name === pendingSnapshot) && existsSync(join(snapshotDirectory, name, "manifest.json")));
  if (!names.length) fail("no coordinated snapshot; nothing was done");
  const name = names.reduce((a, b) => snapshotNumber(a) >= snapshotNumber(b) ? a : b), directory = join(snapshotDirectory, name);
  return { directory, prefix: undefined, validated: validateSnapshot(directory, inventory, controllerPosition) };
}

async function onBestChain(core: HttpRpcPeer, hash: unknown): Promise<boolean> {
  if (!hex(hash)) return false;
  try { const header = object(await core.call("getblockheader", hash)); return integer(header.confirmations) && header.confirmations >= 1; }
  catch { return false; }
}
async function requireNetworks(host: RunnerHost, inventory: RecoveryInventory, subs: boolean, clients: { core: HttpRpcPeer; spaced: HttpRpcPeer }): Promise<void> {
  const btc = object(await clients.core.call("getblockchaininfo")), sp = object(await clients.spaced.call("getserverinfo"));
  const want = host.network === "mainnet" ? "main" : "regtest";
  if (btc.chain !== want) fail("bitcoind is on another network");
  if (sp.network !== host.network) fail("spaced is on another network");
  const tip = object(sp.tip, "invalid spaced tip");
  if (!await onBestChain(clients.core, tip.hash)) fail("spaced tip is not on the controller node's best chain");
  if (!await onBestChain(clients.core, inventory.tipHash)) fail("store recovery tip is not on the controller node's best chain");
  if (!subs) return;
  for (const [label, endpoint] of [["writes", host.subs.write_url ?? host.subs.url], ["reads", host.subs.url]] as const) {
    const info = object(await subsRequest(endpoint, "/rpc/endpoints"));
    if (info.wallet !== host.controller.operator_wallet) fail(`subs ${label} uses another operator wallet`);
    const proxied = object(await subsRequest(endpoint, "/rpc/spaced", { method: "getserverinfo", params: [] }));
    const result = object(proxied.result, "invalid subs spaced result"), subtip = object(result.tip, "invalid subs spaced tip");
    if (result.network !== host.network) fail(`subs ${label} spaced is on another network`);
    if (!await onBestChain(clients.core, subtip.hash)) fail(`subs ${label} spaced tip is not on the controller node's best chain`);
  }
}

async function activeTransaction(core: RpcClientPeer, tx: Record<string, unknown>, candidate: string): Promise<boolean> {
  if (tx.blockhash !== undefined) {
    if (!hex(tx.blockhash)) fail("invalid transaction block identity");
    const header = object(await core.call("getblockheader", tx.blockhash), "invalid transaction block evidence");
    if (header.hash !== tx.blockhash || !integer(header.height) || !Number.isSafeInteger(header.confirmations)) fail("invalid transaction block evidence");
    return (header.confirmations as number) >= 1;
  }
  try { object(await core.call("getmempoolentry", candidate), "invalid mempool transaction evidence"); return true; }
  catch (error) { if ((error as { rpcCode?: unknown }).rpcCode === -5) return false; throw error; }
}
async function mempoolPositive(core: RpcClientPeer, delegate: string, root: string): Promise<Set<string>> {
  const positive = new Set<string>(), pool = await core.call("getrawmempool");
  if (!Array.isArray(pool)) fail("invalid mempool readback");
  for (const candidate of pool as unknown[]) {
    if (!hex(candidate)) fail("invalid mempool transaction identity");
    const tx = await core.call("getrawtransaction", candidate, true);
    if (delegateSpend(tx, candidate as string, delegate, root)) positive.add(candidate as string);
  }
  return positive;
}
async function walletPositive(core: RpcClientPeer, spaced: RpcClientPeer, wallet: string, delegate: string, root: string): Promise<Set<string>> {
  const positive = new Set<string>();
  for (let page = 0; page < 1000; page++) {
    const rows = await spaced.call("walletlisttransactions", wallet, 100, page * 100) as unknown;
    if (!Array.isArray(rows)) fail("operator wallet history is malformed");
    for (const rowValue of rows as unknown[]) {
      const row = object(rowValue); if (!hex(row.txid)) fail("operator wallet history is malformed");
      let raw: unknown;
      try { raw = await core.call("getrawtransaction", row.txid, true); }
      catch (error) { if (coreTransactionAbsent(error)) continue; throw error; }
      if (delegateSpend(raw, row.txid as string, delegate, root) && await activeTransaction(core, object(raw), row.txid as string)) positive.add(row.txid as string);
    }
    if ((rows as unknown[]).length < 100) return positive;
  }
  return fail("operator wallet history exceeds recovery inspection limit");
}
async function captureSigned(core: RpcClientPeer, db: BatchDatabase, journal: ControllerJournal, b: Batch): Promise<Batch> {
  if (!b.txid || (b.raw && b.ancestors)) return b;
  const captured = await captureTransaction(core, b.txid, b.raw) ?? fail("captured commitment bytes unavailable");
  const value = db.patch(b.bid, { raw: captured.raw, ancestors: JSON.stringify(captured.ancestors) });
  journal.append(value);
  return value;
}
async function positiveBroadcastEvidence(core: RpcClientPeer, spaced: RpcClientPeer, host: RunnerHost, b: Batch): Promise<string | null> {
  if (!b.root || !b.delegate_in || !outpoint(b.delegate_in)) fail("armed recovery batch lacks readback identity");
  // These reads preserve the reference evidence boundary. Only positive
  // delegate+root spends below authorize adoption; absence never does.
  const root = b.root as string, delegate = b.delegate_in as string;
  await spacedCommitment(spaced, b.space, root);
  await hostSubsGet(host, `/spaces/${encodeURIComponent(b.space)}/commit/status`).catch(() => null);
  const positives = await mempoolPositive(core, delegate, root);
  for (const txid of await walletPositive(core, spaced, host.controller.operator_wallet, delegate, root)) positives.add(txid);
  if (positives.size > 1) fail("conflicting positive broadcast readback evidence");
  return [...positives][0] ?? null;
}
function recordBroadcastAdoption(db: BatchDatabase, journal: ControllerJournal, b: Batch, txid: string): Batch {
  const answer = JSON.stringify({ adopted: txid }), journaled = latest(journal.entries()).get(b.bid);
  if (journaled?.state === "broadcast") {
    if (journaled.txid !== txid || journaled.answer !== answer) fail("journaled broadcast adoption differs from positive readback evidence");
    return db.patch(b.bid, { state: "broadcast", txid, answer });
  }
  journal.append(validBatch({ ...b, state: "broadcast", txid, answer }));
  return db.patch(b.bid, { state: "broadcast", txid, answer });
}
async function adoptBroadcast(core: RpcClientPeer, spaced: RpcClientPeer, db: BatchDatabase, journal: ControllerJournal, host: RunnerHost, b: Batch): Promise<string | null> {
  const txid = await positiveBroadcastEvidence(core, spaced, host, b);
  if (!txid) return null;
  await captureSigned(core, db, journal, recordBroadcastAdoption(db, journal, b, txid));
  return txid;
}
async function subsHolds(host: RunnerHost, inventory: RecoveryInventory, b: Batch): Promise<boolean> {
  if (!b.root) return false;
  for (const member of b.members) {
    const order = inventory.orders.find(row => row.id === member);
    if (!order) return false;
    const label = order.handle.split("@", 1)[0]!;
    const info = await hostSubsGet(host, `/spaces/${encodeURIComponent(b.space)}/handles/${encodeURIComponent(label)}`, true);
    if (info === null) return false;
    const row = object(info);
    if (row.commitment_root !== b.root) return false;
  }
  return true;
}
function save(db: BatchDatabase, journal: ControllerJournal, bid: string, fields: Partial<Omit<Batch, "bid">>): Batch {
  const value = db.patch(bid, fields); journal.append(value); return value;
}
export async function reconcileBound(host: RunnerHost, inventory: RecoveryInventory, db: BatchDatabase, journal: ControllerJournal, clients: { core: RpcClientPeer; spaced: RpcClientPeer }): Promise<void> {
  const entries = new Map(inventory.entries.map(row => [row.entry, row]));
  // Check the complete binding inventory before adopting a transaction or
  // advancing an earlier batch. A later pre-entry loss must not downgrade a
  // final predecessor while refusing the recovery as a whole.
  const batches = db.batches();
  const pairs = batches.flatMap(b => {
    const e = b.entry_key ? entries.get(b.entry_key) : undefined;
    if (!e) {
      if (!["frozen", "staged", "rebuilt", "superseded"].includes(b.state))
        fail("controller batch has no bound store entry; manual recovery required");
      return [];
    }
    if (e.root !== b.root || e.space !== b.space || e.oids.join() !== [...b.members].sort().join())
      fail("controller/store recovery binding differs");
    if (e.delegate && b.delegate_in && e.delegate !== b.delegate_in) fail("controller/store delegate differs");
    if (!e.closed && !e.superseded && e.delegate && b.txid && e.txid && b.txid !== e.txid)
      fail("controller/store transaction differs");
    if (!e.closed && !e.superseded && !e.delegate && (b.intent || b.attempted))
      fail("open entry has an attempted intent or missing local tree; manual recovery required");
    return [{ original: b, e }];
  });
  for (const e of inventory.entries) {
    const matches = batches.filter(b => b.entry_key === e.entry);
    if (matches.length !== 1 && !e.closed) fail("store entry lacks one controller batch; manual recovery required");
  }
  for (const order of inventory.orders)
    if (["issuing", "ready", "fulfilled"].includes(order.status) && !inventory.entries.some(e => e.oids.includes(order.id)))
      fail("unbound issuance history needs manual recovery");
  // A matching store entry alone cannot establish that the restored
  // native tree still holds an unarmed commitment. Read all of them
  // before the first adoption, journal append or state change.
  for (const { original, e } of pairs) {
    if (!e.superseded && !e.closed && !e.delegate && !await subsHolds(host, inventory, original))
      fail("open entry has an attempted intent or missing local tree; manual recovery required");
  }
  for (const { original, e } of pairs) {
    let b = original;
    if (e.superseded) save(db, journal, b.bid, { state: "superseded", mined_height: null });
    else if (e.closed) save(db, journal, b.bid, { state: "rebuilt" });
    else if (e.delegate) {
      let known = e.txid ?? b.txid;
      if (!known) known = await adoptBroadcast(clients.core, clients.spaced, db, journal, host, b);
      else {
        const positive = await positiveBroadcastEvidence(clients.core, clients.spaced, host, b);
        if (positive !== known) fail(positive ? "conflicting positive broadcast readback evidence" : "adopted transaction evidence unavailable");
        if (!b.txid) b = recordBroadcastAdoption(db, journal, b, known);
        if (!b.raw || !b.ancestors) await captureSigned(clients.core, db, journal, b);
      }
      if (!known) fail("armed transaction unknown; readback/manual recovery required");
      b = db.get(b.bid);
      if (b.state !== "broadcast" || b.txid !== known || b.intent !== 1 || b.attempted !== 1 || b.delegate_in !== e.delegate)
        save(db, journal, b.bid, { state: "broadcast", txid: known, intent: 1, attempted: 1, delegate_in: e.delegate });
    }
  }
}

async function transactionPosition(core: RpcClientPeer, txid: string): Promise<{ height: number; depth: number } | null> {
  const header = await transactionBlock(core, txid);
  if (!header) return null;
  const chain = object(await core.call("getblockchaininfo"));
  if (!integer(chain.blocks) || (chain.blocks as number) < (header.height as number)) fail("impossible transaction position");
  return { height: header.height as number, depth: (chain.blocks as number) - (header.height as number) };
}
export async function queryRootAnchors(
  spaced: RpcClientPeer,
  options: { readonly attempts?: number; readonly sleepMs?: number; readonly onSleep?: (ms: number) => Promise<void> | void } = {},
): Promise<unknown[]> {
  const attempts = options.attempts ?? 20;
  const sleepMs = options.sleepMs ?? 250;
  if (!Number.isSafeInteger(attempts) || attempts < 1) fail("invalid root anchor attempts");
  for (let attempt = 0; ; attempt++) {
    try {
      const rows = await spaced.call("getrootanchors");
      if (!Array.isArray(rows)) fail("invalid root anchors");
      return rows as unknown[];
    } catch (error) {
      const detail = error instanceof Error ? `${error.message} ${String((error as { rpcMessage?: unknown }).rpcMessage ?? "")}` : "";
      if (attempt >= attempts - 1 || !/Could not (read|open) anchors file/.test(detail)) throw error;
      if (options.onSleep) await options.onSleep(sleepMs);
      else await new Promise(done => setTimeout(done, sleepMs));
    }
  }
}
async function newestAnchor(spaced: RpcClientPeer): Promise<number | null> {
  const rows = await queryRootAnchors(spaced);
  if (!rows.length) return null;
  const first = object(rows[0]), block = object(first.block);
  if (!integer(block.height)) fail("invalid root anchor height");
  return block.height as number;
}
async function commitmentFacts(inventory: RecoveryInventory, clients: { core: RpcClientPeer; spaced: RpcClientPeer }, b: Batch): Promise<RecoveryStatement["entries"][number]["observation"]> {
  if (!b.txid || !b.root) fail("observed recovery batch lacks transaction identity");
  if (b.raw) {
    const decoded = object(await clients.core.call("decoderawtransaction", b.raw));
    if (decoded.txid !== b.txid) fail("archived controller transaction identity differs");
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const start = object(await clients.core.call("getblockchaininfo"));
    if (!integer(start.blocks) || !hex(start.bestblockhash)) fail("invalid commitment observation tip");
    const spacedStart = object(await clients.spaced.call("getserverinfo")), spacedTip = object(spacedStart.tip);
    if (spacedTip.hash !== start.bestblockhash) continue;
    const position = await transactionPosition(clients.core, b.txid as string);
    if (position === null) await clients.core.call("getmempoolentry", b.txid);
    const root = await spacedCommitment(clients.spaced, b.space, b.root as string);
    const anchor = await newestAnchor(clients.spaced);
    const end = object(await clients.core.call("getblockchaininfo")), spacedEnd = object(await clients.spaced.call("getserverinfo")), endSpacedTip = object(spacedEnd.tip);
    if (end.blocks !== start.blocks || end.bestblockhash !== start.bestblockhash || endSpacedTip.hash !== start.bestblockhash) continue;
    if ((start.blocks as number) !== inventory.tipHeight || start.bestblockhash !== inventory.tipHash) fail("commitment recovery tip changed");
    if (position && position.depth !== (start.blocks as number) - position.height) continue;
    const minedHeight = position?.height ?? null;
    const rootRow = root === null ? null : object(root);
    const rootHeight = minedHeight !== null && rootRow && rootRow.state_root === b.root && rootRow.block_height === minedHeight ? minedHeight : null;
    return { txid: b.txid as string, tipHeight: start.blocks as number, tipHash: start.bestblockhash as string, minedHeight, rootHeight, anchorHeight: anchor };
  }
  return fail("Core/spaced changed during commitment observation; retry");
}
export async function boundStatement(
  host: RunnerHost,
  inventory: RecoveryInventory,
  db: BatchDatabase,
  journal: ControllerJournal,
  clients: { core: RpcClientPeer; spaced: RpcClientPeer; transactions?: Pick<BitcoinRpc, "transactions"> },
  observeOverride?: (b: Batch) => Promise<RecoveryStatement["entries"][number]["observation"]> | RecoveryStatement["entries"][number]["observation"],
  prepared?: PreparedBinding,
): Promise<RecoveryStatement> {
  const start = object(await clients.core.call("getblockchaininfo"));
  if (start.blocks !== inventory.tipHeight || start.bestblockhash !== inventory.tipHash) fail("store/controller recovery tips differ; retry");
  const wallet = object(await clients.spaced.call("walletgetinfo", host.controller.operator_wallet));
  if (wallet.tip !== inventory.tipHeight || (prepared && wallet.scanning === true)) fail("operator wallet is not synced at the recovery tip");
  const known = new Set<string>();
  for (let page = 0; page < 1000; page++) {
    const rows = await clients.spaced.call("walletlisttransactions", host.controller.operator_wallet, 100, page * 100) as unknown;
    if (!Array.isArray(rows)) fail("operator wallet history is malformed");
    for (const row of rows as unknown[]) { const txid = object(row).txid; if (!hex(txid)) fail("operator wallet history is malformed"); known.add(txid as string); }
    if ((rows as unknown[]).length < 100) break;
    if (page === 999) fail("operator wallet history exceeds recovery inspection limit");
  }
  for (const delivery of inventory.restoredDeliveries ?? []) {
    const sale = inventory.entries.find(e => e.entry === delivery.entry);
    if (!sale) throw Error("restored delivery lacks store entry");
    for (const [root, height] of relayCommitments(delivery)) {
      if (root === sale.root) continue; // commitmentFacts checks this root below.
      const relay = object(await spacedCommitment(clients.spaced, sale.space, root));
      if (relay.state_root !== root || relay.block_height !== height) fail("delivery relay commitment changed");
    }
  }
  if (prepared) await excludePreparedSpend(prepared, clients.core, clients.spaced, known,
    clients.transactions ?? fail("prepared recovery requires the Core transaction reader"));
  const rows: RecoveryStatement["entries"] = [];
  for (const e of inventory.entries) {
    const mode = e.closed ? "closed" as const : e.superseded ? "superseded" as const : e.delegate ? "observed" as const : "unsent" as const;
    let facts: RecoveryStatement["entries"][number]["observation"] = null, walletTxid = mode === "superseded" ? e.conflictTxid : null;
    if (mode === "observed") {
      const matches = db.batches().filter(b => b.entry_key === e.entry);
      if (matches.length !== 1) fail("store entry lacks one controller batch; manual recovery required");
      const b = matches[0]!;
      const observed = observeOverride ? await observeOverride(b) : await commitmentFacts(inventory, clients, b);
      if (!observed) fail("commitment observation unavailable");
      const fact = observed!;
      facts = fact; walletTxid = fact.txid;
      if (fact.minedHeight !== null && fact.rootHeight !== fact.minedHeight) fail("mined commitment is not included by Spaces; recovery waits");
      const depth = fact.minedHeight === null ? null : inventory.tipHeight - fact.minedHeight;
      const phase = depth === null ? "broadcast" as const : depth >= 150 && fact.rootHeight === fact.minedHeight ? "final" as const : "mined" as const;
      if (prepared) {
        if (phase !== "final" || b.mined_height !== fact.minedHeight || b.txid !== fact.txid)
          fail("prepared predecessor no longer final");
      } else save(db, journal, b.bid, { state: phase, mined_height: fact.minedHeight });
    }
    if (walletTxid !== null && !known.has(walletTxid)) fail("operator wallet does not yet know a pending or settled spend; recovery waits");
    rows.push({ entry: e.entry, root: e.root, space: e.space, oids: [...e.oids], delegate: e.delegate, mode, walletTxid, observation: facts });
  }
  const spaces: RecoveryStatement["spaces"] = [];
  for (const space of inventory.spaces) {
    const pipe = object(await hostSubsGet(host, `/spaces/${encodeURIComponent(space)}/pipeline`));
    const chainValue = await spacedCommitment(clients.spaced, space);
    const chain = chainValue === null ? null : object(chainValue), chainRoot = chain && hex(chain.state_root) ? chain.state_root : null;
    const rootValue = pipe.root === null || pipe.root === undefined ? null : pipe.root, subsTxidValue = pipe.txid === null || pipe.txid === undefined ? null : pipe.txid;
    if (rootValue !== null && !hex(rootValue)) fail("invalid restored subs root");
    if (subsTxidValue !== null && !hex(subsTxidValue)) fail("invalid restored subs transaction");
    const root = rootValue as string | null, subsTxid = subsTxidValue as string | null;
    const matches = db.batches().filter(b => b.space === space && b.root === root && root !== null && !["rebuilt", "superseded"].includes(b.state));
    const last = matches.at(-1);
    let ahead: string | null = null;
    if (prepared) {
      preparedPipeline(prepared, pipe);
      if (last?.bid !== prepared.bid || prepared.priorRoot !== chainRoot || last.txid || subsTxid)
        fail("prepared local tree changed");
    } else if (root !== chainRoot) {
      if (!last || last.prior_root !== chainRoot || !last.entry_key) fail("restored subs tree does not match the chain or a known pending entry");
      ahead = (last as NonNullable<typeof last>).entry_key as string;
    }
    if (last) {
      for (const oid of last.members) {
        const order = inventory.orders.find(row => row.id === oid);
        if (!order) fail("recovery order is missing");
        const label = (order as NonNullable<typeof order>).handle.split("@", 1)[0]!;
        const info = object(await hostSubsGet(host, `/spaces/${encodeURIComponent(space)}/handles/${encodeURIComponent(label)}`));
        if (info.commitment_root !== root || info.script_pubkey !== (order as NonNullable<typeof order>).recipient) fail("restored subs name/recipient binding differs");
      }
      if (last && last.txid && subsTxid !== last.txid) {
        if (root !== chainRoot || !host.subs.capabilities.attach_txid) fail("subs requires a known mined transaction attachment; recovery waits");
        journal.appendEvent("recovery_attach_txid", { bid: last.bid, txid: last.txid as string });
        await hostSubsPost(host, `/spaces/${encodeURIComponent(space)}/commit/txid`, { txid: last.txid as string });
        const again = object(await hostSubsGet(host, `/spaces/${encodeURIComponent(space)}/pipeline`));
        if (again.root !== root || again.txid !== (last.txid as string)) fail("subs did not retain the verified transaction attachment");
      }
    }
    spaces.push({ space, subsRoot: root, chainRoot, subsTxid: last?.txid && subsTxid !== last.txid ? last.txid as string : subsTxid, ahead });
  }
  const end = object(await clients.core.call("getblockchaininfo")), spacedEnd = object(await clients.spaced.call("getserverinfo")), spacedTip = object(spacedEnd.tip);
  if (end.bestblockhash !== inventory.tipHash || spacedTip.hash !== inventory.tipHash) fail("recovery chain changed; retry");
  const base = { store: inventory.store, sourceSequence: inventory.sourceSequence, sequence: inventory.sequence,
    tipHeight: inventory.tipHeight, tipHash: inventory.tipHash, entries: rows, spaces };
  return prepared ? { ...base, version: prepared.proving ? 3 : 2, prepared, closures: inventory.closures! } : { ...base, version: 1 };
}

async function fenceStopped(host: RunnerHost): Promise<void> {
  await runControl(host.subs.stop_command, host.subs.command_timeout ?? 300);
  if (!await subsStopped(host.subs.url)) fail("subs shutdown is not established; nothing was copied");
}

async function startFenced(host: RunnerHost): Promise<void> {
  await runControl(host.subs.start_command, host.subs.command_timeout ?? 300);
  await waitSubsReady(host.subs.url, host.subs.ready_timeout ?? 120);
}

async function restoreSubs(host: RunnerHost, inventory: RecoveryInventory, db: BatchDatabase, journal: ControllerJournal, command: RecoveryCommand | undefined, replacement: boolean, clients: { core: HttpRpcPeer; spaced: HttpRpcPeer }, stages: string[]) {
  const pendingValue = db.pendingRecovery();
  if (!pendingValue) fail("controller recovery was not established");
  const pending = pendingValue!;
  if (pending.subs_at === null ? pending.snapshot !== null :
      !Number.isFinite(pending.subs_at) || pending.subs_at <= 0 || !pending.snapshot)
    fail("inconsistent native snapshot placement marker");
  const selected = await selectSnapshot(host, pending.snapshot, command, inventory, journal.entries().length, stages);
  const files = Object.fromEntries(Object.entries(selected.validated.files).filter(([path]) => path.startsWith("subs/")));
  if (!Object.keys(files).length) fail("snapshot has no subs files; nothing was copied");
  const data = resolve(host.subs.data_dir), parent = resolve(data, "..");
  await requireNetworks(host, inventory, false, clients);
  if (pending.subs_at === null) {
    const occupied = () => existsSync(data) && readdirSync(data).length > 0;
    if (occupied() && !exactFiles(data, files)) fail("subs data directory is not empty; a restore never overwrites");
    await fenceStopped(host);
    // Decide again under the stopped writer fence. A retry may have reached
    // rename but died before the durable database marker.
    if (occupied()) {
      if (!exactFiles(data, files)) fail("subs data directory changed while stopping");
    } else {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      const stage = mkdtempSync(join(parent, `${data.split("/").pop() ?? "subs"}.restoring-`));
      try {
        copyTree(join(selected.directory, "subs"), stage);
        if (!exactFiles(stage, files)) fail("staged native snapshot differs");
        renameSync(stage, data);
      } catch (error) {
        rmSync(stage, { recursive: true, force: true });
        throw error;
      }
    }
    const fd = openSync(parent, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    db.markSubsRestored(pending.n, selected.validated.name);
    await startFenced(host);
  } else if (replacement || await subsStopped(host.subs.url)) {
    // Start may already have rotated credentials or changed SQLite. Never
    // reinstall a marked snapshot or reuse another process's stopped latch.
    if (!existsSync(data) || !readdirSync(data).length ||
        ("subs/config.db" in files && !existsSync(join(data, "config.db"))))
      fail("restored subs data directory is missing");
    await fenceStopped(host);
    await startFenced(host);
  } else {
    object(await subsRequest(host.subs.url, "/status"));
  }
  await requireNetworks(host, inventory, true, clients);
  return selected;
}

/** TypeScript replacement for runner.recover_store. The parent has already
 * validated the inventory; this function owns controller/host reconciliation
 * and appends exactly one durable statement for this inventory. */
export async function runControllerRecovery(file: string, runtime: RuntimeConfig, inventory: RecoveryInventory): Promise<unknown> {
  const host = readHost(file, runtime);
  mkdirSync(host.controller.dir, { recursive: true, mode: 0o700 });
  const command = host.recovery_backend ? new RecoveryCommand(host.recovery_backend.node, host.recovery_backend.client, host.recovery_backend.config) : undefined;
  const journal = command ? new RemoteControllerJournal(command) : new FileControllerJournal(host.controller.journal_dir, host.controller.journal_name ?? "runner");
  const db = new BatchDatabase(join(host.controller.dir, "controller.db"));
  const stages: string[] = [];
  try {
    const replacement = replacingHost(runtime.maintenanceLock);
    const initialEntries = journal.entries(), journaled = latest(initialEntries);
    const missing = [...journaled.keys()].filter(bid => !db.batches().some(b => b.bid === bid));
    let pending = db.pendingRecovery();
    if (missing.length && (!pending || pending.replayed_at)) {
      db.beginRecovery(journalEvidence(initialEntries));
      pending = db.pendingRecovery();
    }
    const clients = {
      core: new HttpRpcPeer(host.bitcoind.url, host.bitcoind.cookie_file),
      spaced: new HttpRpcPeer(host.spaced.url, host.spaced.cookie_file),
      transactions: new BitcoinRpc({ url:host.bitcoind.url, cookiePath:host.bitcoind.cookie_file, timeoutMs:30_000 }),
    };
    let selected: Awaited<ReturnType<typeof selectSnapshot>> | undefined;
    if (pending) {
      selected = await restoreSubs(host, inventory, db, journal, command, replacement, clients, stages);
      if (!(pending.replayed_at && pending.reconciled_at)) restoreControllerJournalOwned(db, journal);
      for (const recovery of db.pendingRecoveries()) validateCompletedControllerReplay(db, journal, recovery);
    } else if (replacement) {
      // Bootstrap, store-only restore, or a retry after controller completion.
      if (db.batches().some(batch => batch.root) &&
          (!existsSync(host.subs.data_dir) || !readdirSync(host.subs.data_dir).length))
        fail("controller has commitments but native data is missing");
      await requireNetworks(host, inventory, false, clients);
      await fenceStopped(host);
      await startFenced(host);
      await requireNetworks(host, inventory, true, clients);
    }
    const reader = host.prover ? proofReadback(host.prover, host.subs.data_dir, host.subs.url) : undefined;
    const candidate = db.batches().find(b => missingEntry(b, inventory));
    const pipeline = (space: string) => hostSubsGet(host, `/spaces/${encodeURIComponent(space)}/pipeline`);
    // This exception is local to replacement. Every other batch, including
    // retired work, still needs complete proof history on both passes.
    const checkProofs = async (allowInterruptedSend: boolean) => {
      const history = requireLatestJournaledBatchState(db, journal, { allowInterruptedSend });
      const batches = db.batches();
      if (candidate?.state === "committed_local" && replacement && reader && command) {
        requirePreparationInventory(history, batches);
        for (const b of batches) if (b.bid !== candidate.bid)
          await requireRecoveryProof(b, history, journal, reader, pipeline);
      } else await requireRecoveryInventory(history, batches, journal, reader, pipeline);
      return journalEvidence(history);
    };
    const before = await checkProofs(true);
    let prepared: PreparedBinding | undefined;
    let recheck: (() => Promise<PreparedBinding>) | undefined;
    if (candidate && replacement && command && reader && host.prover) {
      const history = requireLatestJournaledBatchState(db, journal);
      selected ??= await selectSnapshot(host, null, command, inventory, history.length, stages);
      const { directory, validated } = selected;
      if (selected.prefix?.sha256 !== journalEvidence(history, validated.controllerPosition).sha256)
        fail("coordinated snapshot controller prefix changed");
      const manifest = readFileSync(join(directory, "manifest.json"));
      const snapshot = { name: validated.name, digest: sha256(manifest),
        controller: validated.controllerPosition, store: validated.storePosition };
      if (candidate.state === "committed_local" &&
          JSON.parse(manifest.toString()).label !== snapshot.name.slice(snapshot.name.indexOf("-") + 1))
        fail("proof snapshot label changed");
      const data = join(directory, "subs"), saved = proofReadback(host.prover, data);
      const inspect = () => inspectPrepared(candidate, inventory, history, snapshot, host.subs.url, journal,
        data, saved, reader, host.subs.data_dir);
      prepared = await inspect();
      if (prepared.prefix.sha256 !== before.sha256) fail("controller prefix changed while inspecting preparation");
      if (prepared.proving) recheck = inspect;
    } else await reconcileBound(host, inventory, db, journal, clients);
    await requireNetworks(host, inventory, true, clients);
    const statement = await boundStatement(host, inventory, db, journal, clients, undefined, prepared);
    if (recheck && proofHash(await recheck()) !== proofHash(prepared)) fail("pending proof changed during recovery");
    const validated = await checkProofs(false);
    const proof = proofHash(statement);
    if (prepared) {
      if (validated.sha256 !== before.sha256) fail("controller prefix changed before prepared recovery");
    }
    if (prepared || inventory.restoredDeliveries?.length)
      validateStatement({ statement, proofHash: proof, position: validated.sequence + 1 }, inventory);
    journal.appendEvent("store_reconciliation", { statement: statement as unknown as Json, proofHash: proof });
    const complete = journal.entries(), last = complete.at(-1);
    if (complete.length !== validated.sequence + 1 || last?.kind !== "store_reconciliation" || last.proofHash !== proof ||
        journalEvidence(complete, validated.sequence).sha256 !== validated.sha256)
      fail("controller history changed during reconciliation");
    const finished = db.pendingRecoveries();
    if (!prepared && finished.length) db.markReadyAll(finished.map(recovery => recovery.n));
    const position = complete.length;
    return { statement, proofHash: proof, position };
  } finally {
    db.close();
    for (const stage of stages) rmSync(stage, { recursive: true, force: true });
  }
}

/** Only the store that confirmed both journals may finish the prepared replay. */
export function completePreparedReplay(file: string, runtime: RuntimeConfig, receipt: ControllerReceipt) {
  const host = readHost(file, runtime), backend = host.recovery_backend;
  if (!backend || !replacingHost(runtime.maintenanceLock) || receipt.statement.version === 1)
    throw Error("prepared completion requires installed recovery");
  const journal = new RemoteControllerJournal(new RecoveryCommand(backend.node, backend.client, backend.config));
  const db = new BatchDatabase(join(host.controller.dir, "controller.db"));
  try {
    const history = requireLatestJournaledBatchState(db, journal), last = history.at(-1);
    if (history.length !== receipt.position || last?.kind !== "store_reconciliation" ||
        last.proofHash !== receipt.proofHash || proofHash(last.statement) !== receipt.proofHash ||
        journalEvidence(history, history.length - 1).sha256 !== receipt.statement.prepared.prefix.sha256)
      fail("prepared recovery head changed");
    const pending = db.pendingRecoveries();
    for (const recovery of pending) validateCompletedControllerReplay(db, journal, recovery);
    if (pending.length) db.markReadyAll(pending.map(item => item.n));
  } finally { db.close(); }
}
