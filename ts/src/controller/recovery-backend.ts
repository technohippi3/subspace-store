import { chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync, backup } from "node:sqlite";
import { ControllerError } from "./errors.ts";
import { RemoteControllerJournal, latest } from "./journal.ts";
import { batch as validBatch, type Batch } from "./records.ts";
import { JOURNAL_PAGE_BYTES, JOURNAL_PAGE_ENTRIES, type RecoveryCommand } from "../storage/ssh-journal.ts";

export const STORE_COPY_ATTEMPTS = 8;
export const STORE_COPY_SECONDS = 30;
const MAXIMUM_REPLAY_ENTRIES = 1_000_000;
const MAXIMUM_REPLAY_BYTES = 512 * 1024 * 1024;

export class StoreAcknowledgmentsPendingError extends ControllerError {
  constructor(message = "store journal acknowledgments are not a complete prefix") {
    super({ code: "unavailable", message });
  }
}

function journalDown(message: string): never {
  throw new ControllerError({ code: "unavailable", message });
}

function sha256Hex(raw: Buffer): string {
  return createHash("sha256").update(raw).digest("hex");
}

function sameBatch(left: Batch, right: Batch): boolean {
  const keys = Object.keys(left).sort() as (keyof Batch)[];
  const encode = (value: Batch) => JSON.stringify(keys.map(key => [key, value[key]]));
  return encode(left) === encode(right);
}

/** Prove a SQLite store outbox against actual decrypted remote journal bytes. */
export function acknowledgedStorePosition(
  connection: DatabaseSync,
  backend: Pick<RecoveryCommand, "request">,
  options: { readonly exactHead?: boolean; readonly position?: number } = {},
): number {
  const exactHead = options.exactHead ?? true;
  let meta: { version?: unknown } | undefined;
  try {
    meta = connection.prepare("select version from store_meta where id=1").get() as { version?: unknown } | undefined;
  } catch {
    journalDown("unsupported store schema");
  }
  if (!meta || meta.version !== 1) journalDown("unsupported store schema");
  let expected: { seq: unknown; payload: unknown; acknowledged: unknown }[];
  try {
    expected = connection.prepare("select seq,payload,acknowledged from outbox order by seq").all() as unknown as {
      seq: unknown; payload: unknown; acknowledged: unknown;
    }[];
  } catch {
    journalDown("store journal acknowledgments are not a complete prefix");
  }
  if (expected.length > MAXIMUM_REPLAY_ENTRIES ||
      expected.some((row, index) => row.seq !== index + 1 || typeof row.payload !== "string" ||
        typeof row.acknowledged !== "number" || !Number.isInteger(row.acknowledged) ||
        (row.acknowledged !== 0 && row.acknowledged !== 1)) ||
      (options.position !== undefined && options.position !== expected.length)) {
    journalDown("store journal acknowledgments are not a complete prefix");
  }
  let pending = false;
  for (const row of expected) {
    if (row.acknowledged === 0) pending = true;
    else if (pending) journalDown("store journal acknowledgment markers have a hole");
  }
  if (pending) throw new StoreAcknowledgmentsPendingError();
  let after = 0, size = 0, head: number | undefined;
  for (;;) {
    let page: { head?: unknown; entries?: unknown };
    try {
      page = backend.request<{ head?: unknown; entries?: unknown }>({
        op: "journal-read", stream: "store", after, limit: JOURNAL_PAGE_ENTRIES,
      });
    } catch {
      journalDown("off-host recovery operation unavailable");
    }
    const current = page?.head;
    if (typeof current !== "number" || !Number.isInteger(current) || current < expected.length ||
        current > MAXIMUM_REPLAY_ENTRIES || !Array.isArray(page.entries) ||
        page.entries.length > JOURNAL_PAGE_ENTRIES || (exactHead && current !== expected.length) ||
        (head !== undefined && current < head)) {
      journalDown("store remote journal prefix differs from database");
    }
    head = current;
    let pageSize = 0;
    for (const rawItem of page.entries) {
      if (!rawItem || typeof rawItem !== "object" || typeof (rawItem as { data?: unknown }).data !== "string") {
        journalDown("store remote journal bytes differ from acknowledged database");
      }
      const item = rawItem as { sequence?: unknown; sha256?: unknown; data: string };
      const raw = Buffer.from(item.data, "base64");
      if (raw.toString("base64") !== item.data) {
        journalDown("store remote journal bytes differ from acknowledged database");
      }
      size += raw.length;
      pageSize += raw.length;
      if (pageSize > JOURNAL_PAGE_BYTES || size > MAXIMUM_REPLAY_BYTES ||
          item.sequence !== after + 1 || item.sha256 !== sha256Hex(raw)) {
        journalDown("store remote journal bytes differ from acknowledged database");
      }
      if (after < expected.length && !raw.equals(Buffer.from(expected[after]!.payload as string, "utf8"))) {
        journalDown("store remote journal bytes differ from acknowledged database");
      }
      after++;
      if (after === expected.length) return expected.length;
    }
    if (expected.length === 0) return 0;
    if (page.entries.length === 0) journalDown("store remote journal prefix incomplete");
  }
}

/** Prove a controller SQLite batch projection against the complete authenticated remote prefix. */
export function acknowledgedControllerPosition(
  connection: DatabaseSync,
  backend: Pick<RecoveryCommand, "request">,
  options: { readonly position?: number } = {},
): number {
  let entries;
  try {
    entries = new RemoteControllerJournal(backend).entries();
  } catch (error) {
    if (error instanceof ControllerError && error.code === "unavailable") throw error;
    journalDown(error instanceof Error ? error.message : "controller remote journal unavailable");
  }
  const position = options.position ?? entries.length;
  if (!Number.isSafeInteger(position) || position < 0 || position > entries.length) {
    journalDown("controller snapshot exceeds remote history");
  }
  const expected = latest(entries.slice(0, position));
  const actual = new Map<string, Batch>();
  let rows: Record<string, unknown>[];
  try {
    rows = connection.prepare("select * from batches").all() as unknown as Record<string, unknown>[];
  } catch {
    journalDown("controller snapshot differs from exact remote prefix");
  }
  for (const row of rows) {
    let parsed: Batch;
    try {
      parsed = validBatch({ ...row, members: JSON.parse(String(row.members)) });
    } catch {
      journalDown("controller snapshot differs from exact remote prefix");
    }
    actual.set(parsed.bid, parsed);
  }
  if (actual.size !== expected.size ||
      [...actual.entries()].some(([bid, value]) => !expected.has(bid) || !sameBatch(value, expected.get(bid)!))) {
    journalDown("controller snapshot differs from exact remote prefix");
  }
  return position;
}

/** Select a fresh complete local SQLite store copy and prove its exact remote prefix. */
export async function copyAcknowledgedStore(
  sourceDatabasePath: string,
  backend: Pick<RecoveryCommand, "request">,
  destinationPath: string,
  options: {
    readonly nowMs?: () => number;
    readonly sleepMs?: (ms: number) => Promise<void>;
    readonly onStorePositionCheck?: (connection: DatabaseSync, backend: Pick<RecoveryCommand, "request">) => number;
  } = {},
): Promise<number> {
  const clock = options.nowMs ?? (() => performance.now());
  const wait = options.sleepMs ?? (ms => new Promise<void>(done => setTimeout(done, ms)));
  const checkPosition = options.onStorePositionCheck ??
    ((copied, remote) => acknowledgedStorePosition(copied, remote, { exactHead: false }));
  const destination = resolve(destinationPath);
  const attemptsDir = mkdtempSync(join(dirname(dirname(destination)), "store-copies-"));
  const deadline = clock() + STORE_COPY_SECONDS * 1000;
  const checkDeadline = () => {
    if (clock() >= deadline) journalDown("store checkpoint copy deadline exceeded");
  };
  for (let attempt = 0; attempt < STORE_COPY_ATTEMPTS; attempt++) {
    checkDeadline();
    const candidate = join(attemptsDir, `${String(attempt + 1).padStart(3, "0")}.db`);
    const created = openSync(candidate, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    closeSync(created);
    const source = new DatabaseSync(sourceDatabasePath, { readOnly: true });
    try {
      await backup(source, candidate, {
        rate: 256,
        progress: () => {
          checkDeadline();
        },
      });
    } finally {
      source.close();
    }
    const writer = new DatabaseSync(candidate);
    try {
      writer.exec("pragma journal_mode=delete");
    } finally {
      writer.close();
    }
    chmodSync(candidate, 0o600);
    checkDeadline();
    let position: number;
    const copied = new DatabaseSync(candidate, { readOnly: true });
    try {
      position = checkPosition(copied, backend);
    } catch (error) {
      if (error instanceof StoreAcknowledgmentsPendingError) {
        if (attempt + 1 === STORE_COPY_ATTEMPTS) throw error;
        const remainingMs = deadline - clock();
        if (remainingMs <= 0) journalDown("store checkpoint copy deadline exceeded");
        await wait(Math.min(100 * 2 ** attempt, 1000, remainingMs));
        continue;
      }
      throw error;
    } finally {
      copied.close();
    }
    renameSync(candidate, destination);
    return position;
  }
  return journalDown("store checkpoint copy attempts exhausted");
}

/** Validate both copied databases in a staged/materialized snapshot against remote prefixes. */
export function validateSnapshotPrefixes(
  directory: string,
  manifest: { readonly store_journal?: unknown; readonly controller_journal?: unknown },
  backend: Pick<RecoveryCommand, "request">,
): void {
  if (typeof manifest.store_journal !== "number" || !Number.isInteger(manifest.store_journal) || manifest.store_journal < 0 ||
      typeof manifest.controller_journal !== "number" || !Number.isInteger(manifest.controller_journal) || manifest.controller_journal < 0) {
    journalDown("invalid snapshot journal prefix");
  }
  const store = new DatabaseSync(join(directory, "registry.db"), { readOnly: true });
  try {
    acknowledgedStorePosition(store, backend, { exactHead: false, position: manifest.store_journal });
  } finally {
    store.close();
  }
  const controller = new DatabaseSync(join(directory, "controller.db"), { readOnly: true });
  try {
    acknowledgedControllerPosition(controller, backend, { position: manifest.controller_journal });
  } finally {
    controller.close();
  }
}

function walkTree(directory: string, files: string[], directories: string[]): void {
  for (const name of readdirSync(directory)) {
    const full = join(directory, name);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) journalDown("checkpoint staging symlink refused");
    if (info.isDirectory()) {
      directories.push(full);
      walkTree(full, files, directories);
    } else if (info.isFile()) {
      files.push(full);
    } else {
      journalDown("checkpoint staging contains a non-file object");
    }
  }
}

/** Flush all owned staging files and directories deepest-first before remote upload. */
export function syncSnapshotDirectory(directory: string): void {
  const rootInfo = lstatSync(directory);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) journalDown("checkpoint staging symlink refused");
  const files: string[] = [], directories: string[] = [directory];
  walkTree(directory, files, directories);
  for (const file of files) {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  directories.sort((left, right) => right.split("/").length - left.split("/").length);
  for (const dir of directories) {
    const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}
