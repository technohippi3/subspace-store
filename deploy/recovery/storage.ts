/** Bounded immutable storage for the restricted SSH recovery protocol. */
import { createHash, hash as hashBytes, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  type BigIntStats,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";

export const MAX_OBJECT = 1024 * 1024;
export const MAX_REQUEST = 4 * 1024 * 1024;
export const MAX_SEQUENCE = 1_000_000;
export const MAX_PAGE = 8192;
export const SHA = /^[0-9a-f]{64}$/;
export const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// Linux x86_64 O_NOATIME = 0o1000000 (0x40000)
const O_NOATIME = (constants as { O_NOATIME?: number }).O_NOATIME ?? 0o1000000;

export const storageOps = {
  fsync(fd: number): void {
    fsyncSync(fd);
  },
};

export class Refused extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export function requireCondition(condition: unknown, code = "invalid-request"): asserts condition {
  if (!condition) throw new Refused(code);
}

export function exact(value: unknown, fields: string): asserts value is Record<string, unknown> {
  requireCondition(value !== null && typeof value === "object" && !Array.isArray(value));
  const expected = fields.trim().split(/\s+/).sort().join(",");
  const actual = Object.keys(value as Record<string, unknown>).sort().join(",");
  requireCondition(actual === expected);
}

export function integer(value: unknown, minimum = 0, maximum = MAX_SEQUENCE): number {
  requireCondition(typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum);
  return value;
}

export function digest(value: unknown): string {
  requireCondition(typeof value === "string" && SHA.test(value));
  return value;
}

export function decode(value: unknown, sha: unknown): Buffer {
  const expected = digest(sha);
  requireCondition(
    typeof value === "string" &&
      value.length <= 4 * Math.floor((MAX_OBJECT + 2) / 3) &&
      value.length % 4 === 0 &&
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value),
  );
  const data = Buffer.from(value, "base64");
  requireCondition(
    data.length <= MAX_OBJECT && createHash("sha256").update(data).digest("hex") === expected,
    "digest-mismatch",
  );
  return data;
}

export function fdChild(parentFd: number, name: string): string {
  return `/proc/self/fd/${parentFd}/${name}`;
}

export function openRoot(path: unknown): number {
  requireCondition(typeof path === "string" && path.startsWith("/") && !path.includes("\0"));
  const parts = path.slice(1).split("/");
  requireCondition(parts.length > 0 && parts.every(p => p.length > 0 && p !== "." && p !== ".."));
  let fd = openSync("/", DIRECTORY_FLAGS);
  try {
    for (const part of parts) {
      const child = openSync(fdChild(fd, part), DIRECTORY_FLAGS);
      closeSync(fd);
      fd = child;
    }
    const info = fstatSync(fd);
    requireCondition(info.uid === (process.geteuid?.() ?? 0) && (info.mode & 0o077) === 0, "unsafe-directory");
    return fd;
  } catch (error) {
    try { closeSync(fd); } catch { /* already closed */ }
    throw error;
  }
}

export function directory(parent: number, name: unknown): number {
  requireCondition(typeof name === "string" && SAFE_ID.test(name));
  try {
    mkdirSync(fdChild(parent, name), { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const fd = openSync(fdChild(parent, name), DIRECTORY_FLAGS);
  try {
    const info = fstatSync(fd);
    requireCondition(info.uid === (process.geteuid?.() ?? 0) && (info.mode & 0o077) === 0, "unsafe-directory");
    // A visible child name may have survived a failed or interrupted parent sync.
    storageOps.fsync(parent);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function read(parent: number, name: string, maximum = MAX_OBJECT): Buffer {
  return readObject(parent, name, maximum);
}

// Only the journal page reader may supply a durability witness. Other callers
// always sync, including append retries, snapshots, blobs and metadata itself.
function readObject(parent: number, name: string, maximum: number,
    witnessed?: (stat: BigIntStats, bytes: Buffer) => boolean): Buffer {
  const baseFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd: number;
  try {
    fd = openSync(fdChild(parent, name), baseFlags | O_NOATIME);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    fd = openSync(fdChild(parent, name), baseFlags);
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    requireCondition(
      info.isFile() &&
        info.nlink === 1n &&
        info.uid === BigInt(process.geteuid?.() ?? 0) &&
        (info.mode & 0o077n) === 0n &&
        info.size <= BigInt(maximum),
      "unsafe-object",
    );
    const targetSize = Number(info.size);
    const buf = Buffer.allocUnsafe(targetSize + 1);
    let total = 0;
    while (total <= targetSize) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
      requireCondition(total <= maximum && total <= targetSize, "oversize-object");
    }
    requireCondition(total === targetSize, "readback-mismatch");
    const bytes = buf.subarray(0, total);
    if (!witnessed?.(info, bytes)) storageOps.fsync(fd);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

// The caller owns the installation protocol lock. Manifest workers have
// disjoint names. No other writer may publish into this private directory.
export function publish(parent: number, name: string, data: Buffer): void {
  const targetPath = fdChild(parent, name);
  // Never replace a retry, a conflict or an unsafe object, including a
  // dangling symlink. A retry must reestablish both file and directory sync.
  if (lstatSync(targetPath, { throwIfNoEntry: false }) !== undefined) {
    requireCondition(read(parent, name).equals(data), "immutable-conflict");
    storageOps.fsync(parent);
    return;
  }
  const temporary = `.pending-${randomBytes(16).toString("hex")}`;
  const tempPath = fdChild(parent, temporary);
  let published = false;
  const fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset, null);
      requireCondition(written > 0, "storage-unavailable");
      offset += written;
    }
    storageOps.fsync(fd);
    // One namespace change leaves no interval with two links after a crash.
    requireCondition(lstatSync(targetPath, { throwIfNoEntry: false }) === undefined, "immutable-conflict");
    renameSync(tempPath, targetPath);
    published = true;
  } finally {
    closeSync(fd);
    if (!published) try { unlinkSync(tempPath); } catch { /* best-effort cleanup */ }
  }
  storageOps.fsync(parent);
  requireCondition(read(parent, name).equals(data), "readback-mismatch");
}

// Immutable manifests cover aligned blocks only. They are private helper
// metadata outside both streams. A partial block takes the cold path.
export const BLOCK = 256;
export const PAGE_BYTES = 8 * MAX_OBJECT;
const STAMP_BYTES = 64;
export function journalPage(root: number, parent: number, stream: string, names: readonly string[],
    after: number, limit: number, installation: string,
    consume?: (digest: Buffer) => void, coldDeadline?: bigint) {
  requireCondition(SAFE_ID.test(installation) && (stream === "store" || stream === "controller"));
  let rootSynced = false;
  const result: { sequence: number; sha256: string; data: string }[] = [];
  const end = Math.min(names.length, after + limit);
  let total = 0, scanned = after;
  for (let start = after; start < end;) {
    const stop = Math.min(end, start + BLOCK - start % BLOCK);
    const full = stop - start === BLOCK;
    const marker = `.durable-v1-${stream}-${filename(start + 1)}`;
    let prior: Buffer | undefined;
    const stamps: Buffer[] = [];
    if (full) {
      try {
        prior = read(root, marker, BLOCK * STAMP_BYTES);
        requireCondition(prior.length === BLOCK * STAMP_BYTES, "journal-marker-invalid");
        if (!rootSynced) { storageOps.fsync(root); rootSynced = true; }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    // A live request must not rebuild an entire imported history under
    // the shared lock. Full replay may still initialize every cold block.
    if (coldDeadline !== undefined && full && !prior) requireCondition(process.hrtime.bigint() < coldDeadline, "storage-busy");
    for (let index = start; index < stop; index++) {
      const name = names[index]!;
      let digest: Buffer | undefined;
      const data = readObject(parent, name, MAX_OBJECT, full ? (stat, bytes) => {
        digest = hashBytes("sha256", bytes, "buffer");
        const metadata = hashBytes("sha256",
          [installation, stream, name, stat.dev, stat.ino, stat.ctimeNs, stat.size].join("/"), "buffer");
        if (!prior) {
          stamps.push(digest, metadata);
          return false;
        }
        const offset = (index - start) * STAMP_BYTES;
        // Replaced or imported objects with identical content still need sync.
        requireCondition(prior.subarray(offset, offset + 32).equals(digest), "journal-marker-conflict");
        return prior.subarray(offset + 32, offset + STAMP_BYTES).equals(metadata);
      } : undefined);
      if (!consume && result.length && total + data.length > PAGE_BYTES) break;
      total += data.length;
      scanned++;
      const hash = digest ?? createHash("sha256").update(data).digest();
      if (consume) consume(hash);
      else result.push({ sequence: index + 1, sha256: hash.toString("hex"), data: data.toString("base64") });
    }
    if (scanned !== stop) break;
    if (full && !prior) {
      // Each covered descriptor has synced. Make the namespace durable before
      // publishing the immutable witness, itself synced and read back.
      storageOps.fsync(parent);
      publish(root, marker, Buffer.concat(stamps));
    }
    start = stop;
  }
  // Even a short or empty page reports the head, which may be a newly linked
  // object whose original acknowledgment was lost.
  if (names.length && (scanned < names.length || scanned === after)) read(parent, names.at(-1)!);
  storageOps.fsync(parent);
  return { entries: result, head: names.length };
}

export function entries(parent: number): string[] {
  const values: string[] = [];
  let count = 0;
  for (const item of readdirSync(`/proc/self/fd/${parent}`, { withFileTypes: true })) {
    if (item.name.startsWith(".pending-")) continue;
    requireCondition(count < MAX_SEQUENCE && /^[0-9]{16}\.json$/.test(item.name) &&
      item.isFile() && !item.isSymbolicLink(), "journal-corrupt");
    const sequence = Number(item.name.slice(0, 16));
    requireCondition(sequence >= 1 && sequence <= MAX_SEQUENCE && values[sequence - 1] === undefined, "journal-gap");
    values[sequence - 1] = item.name;
    count++;
  }
  // Each canonical sequence is unique. The maximum equals the count only
  // if every position from one through the observed head exists.
  requireCondition(values.length === count, "journal-gap");
  return values;
}

export function filename(sequence: number): string {
  return `${String(sequence).padStart(16, "0")}.json`;
}
