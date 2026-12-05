import { execFile } from "node:child_process";
import { SINGLE_USE } from "../http-client.ts";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, fsyncSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { BatchDatabase } from "../controller/database.ts";
import { FileControllerJournal, RemoteControllerJournal, journalEvidence, latest, type ControllerJournal } from "../controller/journal.ts";
import { requireLatestJournaledBatchState, restoreControllerJournalOwned, validateCompletedControllerReplay } from "../controller/restore.ts";
import { batch as validBatch, outpoint, type Batch } from "../controller/records.ts";
import { RecoveryCommand, backendReference, sameBackend, type RecoveryBackendReference } from "../storage/ssh-journal.ts";
import type { Json } from "../storage/codec.ts";
import type { RecoveryInventory, RecoveryStatement } from "../application/reconciliation-records.ts";
import { proofHash } from "../application/reconciliation-records.ts";
import { carriesCommitmentRoot } from "../bitcoin/commitment.ts";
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

export interface RpcClientPeer {
  call(method: string, ...params: unknown[]): Promise<unknown> | unknown;
}

export interface SubsClientPeer {
  get(path: string): Promise<unknown> | unknown;
  post(path: string, body?: unknown): Promise<unknown> | unknown;
}

export interface RunnerHost {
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
  if (!sameBackend(runtime.recoveryBackend, backend)) fail("runner and store recovery backends differ");
  if (backend && (!validPath(controller.snapshot_dir) || value.version !== 2)) fail("remote recovery requires version 2 and an absolute snapshot directory");
  return backend ? { ...host, recovery_backend: backend } : host;
}

class Rpc {
  private n = 0;
  private readonly url: string; private readonly cookiePath: string;
  constructor(url: string, cookiePath: string) { this.url = url; this.cookiePath = cookiePath; }
  async call(method: string, ...params: unknown[]): Promise<unknown> {
    const cookie = readFileSync(this.cookiePath, "utf8").trim();
    if (cookie.length > 4096 || !/^[^:\s]+:[^\s]+$/.test(cookie)) fail("RPC credential shape invalid");
    const id = ++this.n;
    const response = await fetch(this.url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { ...SINGLE_USE, "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(cookie).toString("base64") },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    const text = await response.text();
    if (text.length > 16 * 1024 * 1024) fail("RPC response exceeds bounds");
    const row = object(JSON.parse(text), "invalid RPC response") as { id?: unknown; result?: unknown; error?: unknown };
    if (row.id !== id) fail("RPC response identity differs");
    if (row.error !== null && row.error !== undefined) {
      const error = object(row.error), code = error.code, message = error.message;
      const failure = new Error(`RPC ${method} rejected`) as Error & { rpcCode?: unknown; rpcMessage?: unknown };
      failure.rpcCode = code; failure.rpcMessage = message; throw failure;
    }
    if (!response.ok || !("result" in row)) fail("RPC response invalid");
    return row.result;
  }
}
function rpcAbsent(error: unknown): boolean {
  const row = error as { rpcCode?: unknown; rpcMessage?: unknown };
  return row.rpcCode === -5 && typeof row.rpcMessage === "string" && row.rpcMessage.startsWith("No such mempool or blockchain transaction");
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
export function validateRemoteSnapshotPrefixes(directory: string, positions: { storePosition: number; controllerPosition: number }, command: RecoveryCommand): void {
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
  } finally { controller.close(); }
}

async function selectSnapshot(host: RunnerHost, pendingSnapshot: string | null, command: RecoveryCommand | undefined, inventory: RecoveryInventory, controllerPosition: number) {
  const snapshotDirectory = host.controller.snapshot_dir ?? join(host.controller.journal_dir, "snapshots");
  mkdirSync(snapshotDirectory, { recursive: true, mode: 0o700 });
  if (command) {
    const listed = command.request<{ snapshots: string[] }>({ op: "snapshot-list" });
    if (!Array.isArray(listed.snapshots) || listed.snapshots.some(name => typeof name !== "string")) fail("remote snapshot list invalid");
    const names = listed.snapshots.filter(name => snapshotNumber(name) >= 0 && (!pendingSnapshot || name === pendingSnapshot));
    if (!names.length) fail("no acknowledged coordinated snapshot; nothing was done");
    const name = names.reduce((a, b) => snapshotNumber(a) >= snapshotNumber(b) ? a : b);
    const stage = mkdtempSync(join(snapshotDirectory, ".restore-")), destination = join(stage, name);
    const result = command.request<{ snapshot?: unknown; kind?: unknown }>({ op: "snapshot-get", snapshot: name, directory: destination });
    if (result.snapshot !== name || result.kind !== "checkpoint") fail("remote coordinated snapshot identity differs");
    const validated = validateSnapshot(destination, inventory, controllerPosition);
    validateRemoteSnapshotPrefixes(destination, validated, command);
    return { directory: destination, validated };
  }
  if (!existsSync(snapshotDirectory)) fail("no coordinated snapshot; nothing was done");
  const names = readdirSync(snapshotDirectory).filter(name => snapshotNumber(name) >= 0 && (!pendingSnapshot || name === pendingSnapshot) && existsSync(join(snapshotDirectory, name, "manifest.json")));
  if (!names.length) fail("no coordinated snapshot; nothing was done");
  const name = names.reduce((a, b) => snapshotNumber(a) >= snapshotNumber(b) ? a : b), directory = join(snapshotDirectory, name);
  return { directory, validated: validateSnapshot(directory, inventory, controllerPosition) };
}

async function onBestChain(core: Rpc, hash: unknown): Promise<boolean> {
  if (!hex(hash)) return false;
  try { const header = object(await core.call("getblockheader", hash)); return integer(header.confirmations) && header.confirmations >= 1; }
  catch { return false; }
}
async function requireNetworks(host: RunnerHost, inventory: RecoveryInventory, subs: boolean, clients: { core: Rpc; spaced: Rpc }): Promise<void> {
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

function positiveTransaction(raw: unknown, candidate: string, delegate: string, root: string): boolean {
  const tx = object(raw), [txid, vout] = delegate.split(":"), inputs = tx.vin, outputs = tx.vout;
  if (tx.txid !== candidate || !Array.isArray(inputs) || !Array.isArray(outputs)) fail("invalid broadcast readback evidence");
  const spends = (inputs as unknown[]).map(value => {
    const input = object(value, "invalid transaction input");
    if (!hex(input.txid) || !integer(input.vout)) fail("invalid transaction input");
    return input.txid === txid && input.vout === Number(vout);
  }).some(Boolean);
  for (const outputValue of outputs as unknown[]) {
    const output = object(outputValue, "invalid transaction output"), script = object(output.scriptPubKey, "invalid transaction output script").hex;
    if (typeof script !== "string" || !/^(?:[0-9a-f]{2})*$/.test(script)) fail("invalid transaction output script");
  }
  return spends && carriesCommitmentRoot(tx, root);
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
    if (positiveTransaction(tx, candidate as string, delegate, root)) positive.add(candidate as string);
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
      try {
        const raw = await core.call("getrawtransaction", row.txid, true);
        if (positiveTransaction(raw, row.txid as string, delegate, root) && await activeTransaction(core, object(raw), row.txid as string)) positive.add(row.txid as string);
      } catch (error) { if (!rpcAbsent(error)) throw error; }
    }
    if ((rows as unknown[]).length < 100) return positive;
  }
  return fail("operator wallet history exceeds recovery inspection limit");
}
async function captureSigned(core: RpcClientPeer, db: BatchDatabase, journal: ControllerJournal, b: Batch, required = false): Promise<Batch> {
  if (!b.txid || (b.raw && b.ancestors)) return b;
  let raw: unknown = b.raw;
  if (!raw) {
    try { raw = await core.call("getrawtransaction", b.txid, false); }
    catch (error) { if (rpcAbsent(error)) { if (required) fail("captured commitment bytes unavailable"); return b; } throw error; }
  }
  if (typeof raw !== "string" || !/^(?:[0-9a-f]{2})+$/.test(raw)) fail("captured commitment bytes invalid");
  const ancestors: [string, string][] = [], seen = new Set<string>();
  const visit = async (child: string): Promise<void> => {
    const tx = object(await core.call("getrawtransaction", child, true));
    if (!Array.isArray(tx.vin)) fail("invalid transaction inputs");
    for (const inputValue of tx.vin as unknown[]) {
      const input = object(inputValue), parentValue = input.txid;
      if (!hex(parentValue) || !integer(input.vout)) fail("invalid transaction input");
      const parent = parentValue as string;
      if (seen.has(parent)) continue;
      seen.add(parent);
      let parentTx: Record<string, unknown>;
      try { parentTx = object(await core.call("getrawtransaction", parent, true)); }
      catch (error) { if (rpcAbsent(error)) { if (required) fail("commitment ancestor bytes unavailable"); continue; } throw error; }
      if (typeof parentTx.blockhash === "string") {
        if (!await activeTransaction(core, parentTx, parent)) {
          if (required) fail("commitment ancestor chain status unavailable");
          continue;
        }
        continue;
      }
      await visit(parent);
      if (typeof parentTx.hex !== "string" || !/^(?:[0-9a-f]{2})+$/.test(parentTx.hex)) fail("invalid ancestor bytes");
      ancestors.push([parent, parentTx.hex as string]);
    }
  };
  await visit(b.txid);
  const value = db.patch(b.bid, { raw: raw as string, ancestors: JSON.stringify(ancestors) });
  journal.append(value);
  return value;
}
async function positiveBroadcastEvidence(core: RpcClientPeer, spaced: RpcClientPeer, host: RunnerHost, b: Batch): Promise<string | null> {
  if (!b.root || !b.delegate_in || !outpoint(b.delegate_in)) fail("armed recovery batch lacks readback identity");
  // These reads preserve the reference evidence boundary. Only positive
  // delegate+root spends below authorize adoption; absence never does.
  const root = b.root as string, delegate = b.delegate_in as string;
  await Promise.resolve().then(() => spaced.call("getcommitment", b.space, root)).catch(error => { if (!rpcAbsent(error)) throw error; return null; });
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
  await captureSigned(core, db, journal, recordBroadcastAdoption(db, journal, b, txid), true);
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
  for (const original of db.batches()) {
    let b = original;
    const e = b.entry_key ? entries.get(b.entry_key) : undefined;
    if (e) {
      if (e.root !== b.root || e.space !== b.space || e.oids.join() !== [...b.members].sort().join()) fail("controller/store recovery binding differs");
      if (e.delegate && b.delegate_in && e.delegate !== b.delegate_in) fail("controller/store delegate differs");
      if (e.superseded) save(db, journal, b.bid, { state: "superseded", mined_height: null });
      else if (e.closed) save(db, journal, b.bid, { state: "rebuilt" });
      else if (e.delegate) {
        if (b.txid && e.txid && b.txid !== e.txid) fail("controller/store transaction differs");
        let known = e.txid ?? b.txid;
        if (!known) known = await adoptBroadcast(clients.core, clients.spaced, db, journal, host, b);
        else {
          const positive = await positiveBroadcastEvidence(clients.core, clients.spaced, host, b);
          if (positive !== known) fail(positive ? "conflicting positive broadcast readback evidence" : "adopted transaction evidence unavailable");
          if (!b.txid) b = recordBroadcastAdoption(db, journal, b, known);
          if (!b.raw || !b.ancestors) await captureSigned(clients.core, db, journal, b, true);
        }
        if (!known) fail("armed transaction unknown; readback/manual recovery required");
        b = db.get(b.bid);
        if (b.state !== "broadcast" || b.txid !== known || b.intent !== 1 || b.attempted !== 1 || b.delegate_in !== e.delegate)
          save(db, journal, b.bid, { state: "broadcast", txid: known, intent: 1, attempted: 1, delegate_in: e.delegate });
      } else if (b.intent || b.attempted || !await subsHolds(host, inventory, b))
        fail("open entry has an attempted intent or missing local tree; manual recovery required");
    } else if (!["frozen", "staged", "rebuilt", "superseded"].includes(b.state))
      fail("controller batch has no bound store entry; manual recovery required");
  }
  for (const e of inventory.entries) {
    const matches = db.batches().filter(b => b.entry_key === e.entry);
    if (matches.length !== 1 && !e.closed) fail("store entry lacks one controller batch; manual recovery required");
  }
  for (const order of inventory.orders)
    if (["issuing", "ready", "fulfilled"].includes(order.status) && !inventory.entries.some(e => e.oids.includes(order.id)))
      fail("unbound issuance history needs manual recovery");
}

async function transactionPosition(core: RpcClientPeer, txid: string): Promise<{ height: number; depth: number } | null> {
  let tx: Record<string, unknown>;
  try { tx = object(await core.call("getrawtransaction", txid, true)); }
  catch (error) { if (rpcAbsent(error)) return null; throw error; }
  if (typeof tx.blockhash !== "string") return null;
  if (!hex(tx.blockhash)) fail("invalid transaction block identity");
  const header = object(await core.call("getblockheader", tx.blockhash));
  if (!integer(header.height) || !integer(header.confirmations) || header.confirmations < 1) fail("original transaction is not active; locks retained");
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
    const root = await Promise.resolve().then(() => clients.spaced.call("getcommitment", b.space, b.root as string)).catch(error => { if (!rpcAbsent(error)) throw error; return null; });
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
  clients: { core: RpcClientPeer; spaced: RpcClientPeer },
  observeOverride?: (b: Batch) => Promise<RecoveryStatement["entries"][number]["observation"]> | RecoveryStatement["entries"][number]["observation"],
): Promise<RecoveryStatement> {
  const start = object(await clients.core.call("getblockchaininfo"));
  if (start.blocks !== inventory.tipHeight || start.bestblockhash !== inventory.tipHash) fail("store/controller recovery tips differ; retry");
  const wallet = object(await clients.spaced.call("walletgetinfo", host.controller.operator_wallet));
  if (wallet.tip !== inventory.tipHeight) fail("operator wallet is not synced at the recovery tip");
  const known = new Set<string>();
  for (let page = 0; page < 1000; page++) {
    const rows = await clients.spaced.call("walletlisttransactions", host.controller.operator_wallet, 100, page * 100) as unknown;
    if (!Array.isArray(rows)) fail("operator wallet history is malformed");
    for (const row of rows as unknown[]) { const txid = object(row).txid; if (!hex(txid)) fail("operator wallet history is malformed"); known.add(txid as string); }
    if ((rows as unknown[]).length < 100) break;
    if (page === 999) fail("operator wallet history exceeds recovery inspection limit");
  }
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
      save(db, journal, b.bid, { state: phase, mined_height: fact.minedHeight });
    }
    if (walletTxid !== null && !known.has(walletTxid)) fail("operator wallet does not yet know a pending or settled spend; recovery waits");
    rows.push({ entry: e.entry, root: e.root, space: e.space, oids: [...e.oids], delegate: e.delegate, mode, walletTxid, observation: facts });
  }
  const spaces: RecoveryStatement["spaces"] = [];
  for (const space of inventory.spaces) {
    const pipe = object(await hostSubsGet(host, `/spaces/${encodeURIComponent(space)}/pipeline`));
    const chainValue = await Promise.resolve().then(() => clients.spaced.call("getcommitment", space)).catch(error => { if (!rpcAbsent(error)) throw error; return null; });
    const chain = chainValue === null ? null : object(chainValue), chainRoot = chain && hex(chain.state_root) ? chain.state_root : null;
    const rootValue = pipe.root === null || pipe.root === undefined ? null : pipe.root, subsTxidValue = pipe.txid === null || pipe.txid === undefined ? null : pipe.txid;
    if (rootValue !== null && !hex(rootValue)) fail("invalid restored subs root");
    if (subsTxidValue !== null && !hex(subsTxidValue)) fail("invalid restored subs transaction");
    const root = rootValue as string | null, subsTxid = subsTxidValue as string | null;
    const matches = db.batches().filter(b => b.space === space && b.root === root && root !== null && !["rebuilt", "superseded"].includes(b.state));
    const last = matches.at(-1);
    let ahead: string | null = null;
    if (root !== chainRoot) {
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
  return { version: 1, store: inventory.store, sourceSequence: inventory.sourceSequence, sequence: inventory.sequence,
    tipHeight: inventory.tipHeight, tipHash: inventory.tipHash, entries: rows, spaces };
}

async function restoreSubs(host: RunnerHost, inventory: RecoveryInventory, db: BatchDatabase, journal: ControllerJournal, command: RecoveryCommand | undefined, clients: { core: Rpc; spaced: Rpc }): Promise<void> {
  const pendingValue = db.pendingRecovery();
  if (!pendingValue) fail("controller recovery was not established");
  const pending = pendingValue!;
  const selected = await selectSnapshot(host, pending.snapshot, command, inventory, journal.entries().length);
  const files = Object.fromEntries(Object.entries(selected.validated.files).filter(([path]) => path.startsWith("subs/")));
  if (!Object.keys(files).length) fail("snapshot has no subs files; nothing was copied");
  const data = resolve(host.subs.data_dir), exact = existsSync(data) && exactFiles(data, files);
  if (!pending.subs_at) {
    if (existsSync(data) && readdirSync(data).length && !exact) fail("subs data directory is not empty; a restore never overwrites");
    await requireNetworks(host, inventory, false, clients);
    await runControl(host.subs.stop_command, host.subs.command_timeout ?? 300);
    if (!await subsStopped(host.subs.url)) fail("subs shutdown is not established; nothing was copied");
    if (!exact) {
      mkdirSync(resolve(data, ".."), { recursive: true, mode: 0o700 });
      const stage = mkdtempSync(join(resolve(data, ".."), `${data.split("/").pop() ?? "subs"}.restoring-`));
      copyTree(join(selected.directory, "subs"), stage);
      renameSync(stage, data);
    }
    db.markSubsRestored(pending.n, selected.validated.name);
    await runControl(host.subs.start_command, host.subs.command_timeout ?? 300);
    await waitSubsReady(host.subs.url, host.subs.ready_timeout ?? 120);
  } else {
    await requireNetworks(host, inventory, false, clients);
    try { object(await subsRequest(host.subs.url, "/status")); }
    catch {
      await runControl(host.subs.start_command, host.subs.command_timeout ?? 300);
      await waitSubsReady(host.subs.url, host.subs.ready_timeout ?? 120);
    }
  }
  await requireNetworks(host, inventory, true, clients);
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
  try {
    const initialEntries = journal.entries(), journaled = latest(initialEntries);
    const missing = [...journaled.keys()].filter(bid => !db.batches().some(b => b.bid === bid));
    let pending = db.pendingRecovery();
    if (missing.length && (!pending || pending.replayed_at)) {
      db.beginRecovery(journalEvidence(initialEntries));
      pending = db.pendingRecovery();
    }
    const clients = { core: new Rpc(host.bitcoind.url, host.bitcoind.cookie_file), spaced: new Rpc(host.spaced.url, host.spaced.cookie_file) };
    if (pending) {
      await restoreSubs(host, inventory, db, journal, command, clients);
      if (!(pending.replayed_at && pending.reconciled_at)) restoreControllerJournalOwned(db, journal);
      for (const recovery of db.pendingRecoveries()) validateCompletedControllerReplay(db, journal, recovery);
    }
    requireLatestJournaledBatchState(db, journal, { allowInterruptedSend: true });
    await reconcileBound(host, inventory, db, journal, clients);
    await requireNetworks(host, inventory, true, clients);
    const statement = await boundStatement(host, inventory, db, journal, clients);
    requireLatestJournaledBatchState(db, journal);
    const proof = proofHash(statement);
    journal.appendEvent("store_reconciliation", { statement: statement as unknown as Json, proofHash: proof });
    const finished = db.pendingRecoveries();
    if (finished.length) db.markReadyAll(finished.map(recovery => recovery.n));
    const position = journal.entries().length;
    return { statement, proofHash: proof, position };
  } finally { db.close(); }
}
