import { execFile } from "node:child_process";
import { SINGLE_USE } from "../http-client.ts";
import { promisify } from "node:util";
import { chmodSync, copyFileSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync, backup } from "node:sqlite";
import { Effect } from "effect";
import { ControllerError, refuse } from "./errors.ts";
import type { CheckpointPorts, CheckpointSnapshot } from "./ports.ts";
import { FileJournal } from "../storage/journal.ts";
import { json as validateJson, type Json } from "../storage/codec.ts";
import type { RecoveryCommand } from "../storage/ssh-journal.ts";
import { acknowledgedControllerPosition, copyAcknowledgedStore, syncSnapshotDirectory, type StoreAcknowledgmentsPendingError } from "./recovery-backend.ts";

export interface LocalCheckpointConfig {
  readonly snapshotDirectory: string; readonly subsDataDirectory: string;
  readonly storeDatabase: string; readonly storeJournalDirectory: string; readonly controllerDatabase: string;
  readonly subsUrl: string; readonly stopCommand: readonly string[]; readonly startCommand: readonly string[];
  readonly commandTimeoutMilliseconds?: number; readonly readyTimeoutMilliseconds?: number;
}
const executeFile = promisify(execFile);
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
function validPath(value: string): boolean { return typeof value === "string" && isAbsolute(value) && !value.includes("\0") && value.length <= 4096; }
function validCommand(value: readonly string[]): boolean {
  return Array.isArray(value) && value.length > 0 && value.length <= 32 && value.every(part => typeof part === "string" && part.length > 0 && part.length <= 4096 && !part.includes("\0"));
}
export function localCheckpointConfig(value: unknown): LocalCheckpointConfig {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join() !== "controllerDatabase,snapshotDirectory,startCommand,stopCommand,storeDatabase,storeJournalDirectory,subsDataDirectory,subsUrl" &&
      Object.keys(value).sort().join() !== "commandTimeoutMilliseconds,controllerDatabase,readyTimeoutMilliseconds,snapshotDirectory,startCommand,stopCommand,storeDatabase,storeJournalDirectory,subsDataDirectory,subsUrl")
    refuse("invalid checkpoint configuration", "invalid");
  const row = value as Record<string, unknown>;
  for (const key of ["snapshotDirectory", "subsDataDirectory", "storeDatabase", "storeJournalDirectory", "controllerDatabase"] as const)
    if (!validPath(row[key] as string)) refuse("invalid checkpoint configuration", "invalid");
  if (!validCommand(row.stopCommand as string[]) || !validCommand(row.startCommand as string[])) refuse("invalid checkpoint control command", "invalid");
  try {
    const url = new URL(String(row.subsUrl));
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
        url.protocol === "http:" && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) throw Error();
  } catch { refuse("invalid checkpoint subs URL", "invalid"); }
  for (const key of ["commandTimeoutMilliseconds", "readyTimeoutMilliseconds"] as const)
    if (row[key] !== undefined && (!Number.isSafeInteger(row[key]) || (row[key] as number) < 1 || (row[key] as number) > 120_000))
      refuse("invalid checkpoint timeout", "invalid");
  return structuredClone(value) as LocalCheckpointConfig;
}
function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function copyTree(source: string, destination: string): void {
  const sourceInformation = lstatSync(source);
  if (!sourceInformation.isDirectory() || sourceInformation.isSymbolicLink()) throw Error("subs data directory is not a real directory");
  mkdirSync(destination, { mode: 0o700 });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name), to = join(destination, entry.name), information = lstatSync(from);
    if (entry.isSymbolicLink() || information.isSymbolicLink()) throw Error("subs data contains a symbolic link");
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) {
      if (entry.name.includes("\0") || information.size > 512 * 1024 * 1024) throw Error("subs data file exceeds checkpoint bounds");
      copyFileSync(from, to);
      const fd = openSync(to, "r");
      try { fsyncSync(fd); } finally { closeSync(fd); }
    } else throw Error("subs data contains a non-file object");
  }
  syncDirectory(destination);
}
function* walk(directory: string, prefix = ""): Generator<readonly [string, string]> {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const path = join(directory, entry.name), relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* walk(path, relative);
    else if (entry.isFile()) yield [relative, path];
    else throw Error("checkpoint contains a non-file object");
  }
}
function vacuumInto(source: string, destination: string): void {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    const escaped = destination.replaceAll("'", "''");
    db.exec(`vacuum into '${escaped}'`);
  } finally { db.close(); }
  const fd = openSync(destination, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function storePosition(journalDirectory: string): Json {
  const entries = new FileJournal(journalDirectory).read(), last = entries.at(-1);
  return { sequence: entries.length, hash: last?.hash ?? null };
}
async function subsAnswers(statusUrl: string): Promise<boolean> {
  try {
    await fetch(statusUrl, { signal: AbortSignal.timeout(1_000), redirect: "error", headers: SINGLE_USE });
    return true;
  } catch (error) {
    const cause = (error as { cause?: { code?: unknown } }).cause?.code;
    if (cause === "ECONNREFUSED") return false;
    return true;
  }
}
async function waitReady(statusUrl: string, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(statusUrl, { signal: AbortSignal.timeout(1_000), redirect: "error", headers: SINGLE_USE });
      if (response.ok) {
        const value = await response.json() as unknown;
        if (value && typeof value === "object" && !Array.isArray(value)) return;
      }
    } catch { /* not ready yet */ }
    await new Promise(done => setTimeout(done, 25));
  }
  throw Error("subs did not answer /status after its start");
}
function statusUrl(config: LocalCheckpointConfig): string { return config.subsUrl.replace(/\/+$/, "") + "/status"; }
async function runControl(command: readonly string[], timeout: number): Promise<void> {
  await executeFile(command[0]!, [...command.slice(1)], { timeout, maxBuffer: 1024 * 1024, windowsHide: true });
}
function snapshotNumber(name: string): number {
  const head = name.split("-", 1)[0]!;
  return /^\d+$/.test(head) ? Number(head) : -1;
}
async function makeSnapshot(config: LocalCheckpointConfig, label: string, controllerJournal: Json): Promise<CheckpointSnapshot> {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(label)) throw Error("invalid checkpoint label");
  validateJson(controllerJournal);
  const snapshotDirectory = resolve(config.snapshotDirectory), subsSource = resolve(config.subsDataDirectory);
  if (!statSync(snapshotDirectory).isDirectory() || !statSync(subsSource).isDirectory()) throw Error("checkpoint directories are unavailable");
  const next = Math.max(0, ...readdirSync(snapshotDirectory).map(snapshotNumber)) + 1;
  const name = `${String(next).padStart(3, "0")}-${label}`;
  const staging = mkdtempSync(join(snapshotDirectory, ".checkpoint-")), staged = join(staging, name), final = join(snapshotDirectory, name);
  const commandTimeout = config.commandTimeoutMilliseconds ?? 10_000, readyTimeout = config.readyTimeoutMilliseconds ?? 10_000;
  mkdirSync(staged, { mode: 0o700 });
  await runControl(config.stopCommand, commandTimeout);
  if (await subsAnswers(statusUrl(config))) throw Error("subs shutdown is not established; nothing was copied");
  copyTree(subsSource, join(staged, "subs"));
  vacuumInto(resolve(config.storeDatabase), join(staged, "registry.db"));
  vacuumInto(resolve(config.controllerDatabase), join(staged, "controller.db"));
  const storeJournal = storePosition(resolve(config.storeJournalDirectory));
  const files: Record<string, string> = {};
  for (const [relative, path] of walk(staged)) files[relative] = sha256(readFileSync(path));
  const manifest = { label, store_journal: storeJournal, controller_journal: controllerJournal, files };
  validateJson(manifest as unknown as Json);
  writeFileSync(join(staged, "manifest.json"), JSON.stringify(manifest, null, 1), { mode: 0o600 });
  const manifestFd = openSync(join(staged, "manifest.json"), "r");
  try { fsyncSync(manifestFd); } finally { closeSync(manifestFd); }
  const mismatches: string[] = [];
  for (const [relative, digest] of Object.entries(files)) {
    if (!relative.startsWith("subs/")) continue;
    const original = join(subsSource, relative.slice("subs/".length));
    if (!existsSync(original) || sha256(readFileSync(original)) !== digest) mismatches.push(relative);
  }
  if (mismatches.length) throw Error(`snapshot objects do not match: ${mismatches.join(",")}`);
  if (await subsAnswers(statusUrl(config))) throw Error("subs restarted during checkpoint; nothing was acknowledged");
  syncDirectory(staged); syncDirectory(staging);
  renameSync(staged, final); syncDirectory(snapshotDirectory); rmSync(staging, { recursive: true, force: true });
  await runControl(config.startCommand, commandTimeout);
  await waitReady(statusUrl(config), readyTimeout);
  return { directory: final, objects: Object.keys(files).length, storeJournal, controllerJournal };
}
export function localCheckpoint(value: unknown): CheckpointPorts {
  const config = localCheckpointConfig(value);
  const failure = (error: unknown) => error instanceof ControllerError ? error :
    new ControllerError({ code: "unavailable", message: error instanceof Error ? error.message : "coordinated checkpoint unavailable" });
  return { snapshot: (label, controllerJournal) => Effect.tryPromise({ try: () => makeSnapshot(config, label, controllerJournal), catch: failure }) };
}

export interface RemoteCheckpointConfig {
  readonly snapshotDirectory: string;
  readonly subsDataDirectory: string;
  readonly storeDatabase: string;
  readonly controllerDatabase: string;
  readonly subsUrl: string;
  readonly stopCommand: readonly string[];
  readonly startCommand: readonly string[];
  readonly backend: Pick<RecoveryCommand, "request">;
  readonly commandTimeoutMilliseconds?: number;
  readonly readyTimeoutMilliseconds?: number;
  readonly copyOptions?: Parameters<typeof copyAcknowledgedStore>[3];
  readonly onSubsStopped?: () => Promise<void> | void;
}

async function makeRemoteSnapshot(config: RemoteCheckpointConfig, label: string, controllerJournal: Json): Promise<CheckpointSnapshot> {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(label)) throw Error("invalid checkpoint label");
  validateJson(controllerJournal);
  if (!validPath(config.snapshotDirectory) || !validPath(config.subsDataDirectory) ||
      !validPath(config.storeDatabase) || !validPath(config.controllerDatabase) ||
      !validCommand(config.stopCommand) || !validCommand(config.startCommand)) {
    refuse("invalid remote checkpoint configuration", "invalid");
  }
  const snapshotDirectory = resolve(config.snapshotDirectory), subsSource = resolve(config.subsDataDirectory);
  mkdirSync(snapshotDirectory, { recursive: true, mode: 0o700 });
  if (!statSync(snapshotDirectory).isDirectory() || !statSync(subsSource).isDirectory()) {
    throw Error("checkpoint directories are unavailable");
  }
  const remoteList = config.backend.request<{ snapshots?: unknown }>({ op: "snapshot-list" });
  if (!remoteList || !Array.isArray(remoteList.snapshots) || remoteList.snapshots.some(item => typeof item !== "string")) {
    throw Error("remote snapshot list unavailable");
  }
  const next = Math.max(0, ...remoteList.snapshots.map(item => snapshotNumber(String(item)))) + 1;
  const name = `${String(next).padStart(3, "0")}-${label}`;
  const staging = mkdtempSync(join(snapshotDirectory, "checkpoint-")), dest = join(staging, name);
  const commandTimeout = config.commandTimeoutMilliseconds ?? 10_000, readyTimeout = config.readyTimeoutMilliseconds ?? 10_000;
  const checkUrl = config.subsUrl.replace(/\/+$/, "") + "/status";
  mkdirSync(dest, { mode: 0o700 });
  await runControl(config.stopCommand, commandTimeout);
  if (await subsAnswers(checkUrl)) throw Error("subs shutdown is not established; nothing was copied");
  if (config.onSubsStopped) await config.onSubsStopped();
  copyTree(subsSource, join(dest, "subs"));
  const storeSequence = await copyAcknowledgedStore(
    resolve(config.storeDatabase),
    config.backend,
    join(dest, "registry.db"),
    config.copyOptions,
  );
  const controllerDest = join(dest, "controller.db");
  const createdFd = openSync(controllerDest, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  closeSync(createdFd);
  const sourceController = new DatabaseSync(resolve(config.controllerDatabase), { readOnly: true });
  try { await backup(sourceController, controllerDest, { rate: 256 }); }
  finally { sourceController.close(); }
  const writerController = new DatabaseSync(controllerDest);
  try { writerController.exec("pragma journal_mode=delete"); }
  finally { writerController.close(); }
  chmodSync(controllerDest, 0o600);

  let controllerSequence: number;
  const copiedController = new DatabaseSync(controllerDest, { readOnly: true });
  try { controllerSequence = acknowledgedControllerPosition(copiedController, config.backend); }
  finally { copiedController.close(); }

  const files: Record<string, string> = {};
  for (const [relative, path] of walk(dest)) files[relative] = sha256(readFileSync(path));
  const manifest = { label, store_journal: storeSequence, controller_journal: controllerSequence, files };
  validateJson(manifest as unknown as Json);
  writeFileSync(join(dest, "manifest.json"), JSON.stringify(manifest, null, 1), { mode: 0o600 });
  const mismatches: string[] = [];
  for (const [relative, digest] of Object.entries(files)) {
    if (!relative.startsWith("subs/")) continue;
    const original = join(subsSource, relative.slice("subs/".length));
    if (!existsSync(original) || sha256(readFileSync(original)) !== digest) mismatches.push(relative);
  }
  if (mismatches.length) throw Error(`snapshot objects do not match: ${mismatches.join(",")}`);
  if (await subsAnswers(checkUrl)) throw Error("subs restarted during checkpoint; nothing was acknowledged");
  syncSnapshotDirectory(dest);
  const uploaded = config.backend.request<{ snapshot?: unknown; kind?: unknown }>({
    op: "snapshot-put", snapshot: name, kind: "checkpoint", directory: dest,
  });
  if (!uploaded || uploaded.snapshot !== name || uploaded.kind !== "checkpoint") {
    throw Error("remote coordinated snapshot upload unacknowledged");
  }
  if (await subsAnswers(checkUrl)) throw Error("subs restarted before checkpoint acknowledgment; nothing resumes");
  await runControl(config.startCommand, commandTimeout);
  await waitReady(checkUrl, readyTimeout);
  const controllerHash = controllerJournal && typeof controllerJournal === "object" && !Array.isArray(controllerJournal) &&
    typeof (controllerJournal as { hash?: unknown }).hash === "string" ? (controllerJournal as { hash: string }).hash : null;
  return {
    directory: dest,
    objects: Object.keys(files).length,
    storeJournal: { sequence: storeSequence, hash: null },
    controllerJournal: { sequence: controllerSequence, hash: controllerHash },
  };
}

export function remoteCheckpoint(config: RemoteCheckpointConfig): CheckpointPorts {
  const failure = (error: unknown): StoreAcknowledgmentsPendingError | ControllerError =>
    error instanceof ControllerError ? error :
      new ControllerError({ code: "unavailable", message: error instanceof Error ? error.message : "remote coordinated checkpoint unavailable" });
  return { snapshot: (label, controllerJournal) => Effect.tryPromise({ try: () => makeRemoteSnapshot(config, label, controllerJournal), catch: failure }) };
}
