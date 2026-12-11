#!/usr/bin/env node
/** One bounded request on stdin, one scrubbed JSON response on stdout.
 *
 * Install as an SSH forced command with a fixed administrator-owned root and
 * installation ID. It deliberately implements no shell, delete or overwrite.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, readSync, writeSync } from "node:fs";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  decode,
  digest,
  directory,
  entries,
  exact,
  filename,
  integer,
  MAX_OBJECT,
  MAX_PAGE,
  MAX_REQUEST,
  openRoot,
  publish,
  read,
  Refused,
  requireCondition,
  SAFE_ID,
  storageOps,
} from "./storage.ts";

const SNAPSHOT_PART = /^@?[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;

export function parseStrictJson(raw: string): unknown {
  let index = 0;
  const skipWs = () => {
    while (index < raw.length) {
      const ch = raw.charCodeAt(index);
      if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0a && ch !== 0x0d) break;
      index++;
    }
  };
  const parseString = (): string => {
    requireCondition(raw[index] === '"');
    let cursor = index + 1;
    while (cursor < raw.length) {
      const ch = raw.charCodeAt(cursor);
      requireCondition(ch >= 0x20);
      if (ch === 0x22) {
        const token = raw.slice(index, cursor + 1);
        index = cursor + 1;
        return JSON.parse(token) as string;
      }
      if (ch === 0x5c) {
        cursor++;
        requireCondition(cursor < raw.length);
      }
      cursor++;
    }
    throw new Refused("invalid-request");
  };
  const parseValue = (): unknown => {
    skipWs();
    requireCondition(index < raw.length);
    const ch = raw[index]!;
    if (ch === '"') return parseString();
    if (ch === "{") {
      index++;
      skipWs();
      const out: Record<string, unknown> = {};
      if (raw[index] === "}") { index++; return out; }
      while (true) {
        skipWs();
        const key = parseString();
        requireCondition(!Object.hasOwn(out, key));
        skipWs();
        requireCondition(raw[index] === ":");
        index++;
        out[key] = parseValue();
        skipWs();
        if (raw[index] === "}") { index++; return out; }
        requireCondition(raw[index] === ",");
        index++;
      }
    }
    if (ch === "[") {
      index++;
      skipWs();
      const out: unknown[] = [];
      if (raw[index] === "]") { index++; return out; }
      while (true) {
        out.push(parseValue());
        skipWs();
        if (raw[index] === "]") { index++; return out; }
        requireCondition(raw[index] === ",");
        index++;
      }
    }
    if (raw.startsWith("true", index)) { index += 4; return true; }
    if (raw.startsWith("false", index)) { index += 5; return false; }
    if (raw.startsWith("null", index)) { index += 4; return null; }
    const numMatch = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(raw.slice(index));
    requireCondition(numMatch !== null);
    index += numMatch![0].length;
    const parsed = Number(numMatch![0]);
    requireCondition(Number.isFinite(parsed));
    return parsed;
  };
  const value = parseValue();
  skipWs();
  requireCondition(index === raw.length);
  return value;
}

export function encoded(value: unknown): Buffer {
  const canonical = (item: unknown): string => {
    if (Array.isArray(item)) return `[${item.map(canonical).join(",")}]`;
    if (item !== null && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",")}}`;
    }
    return JSON.stringify(item);
  };
  return Buffer.from(canonical(value), "utf8");
}

function sleepMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function acquireProtocolLock(lockFd: number): void {
  const deadline = performance.now() + 2000;
  while (true) {
    requireCondition(performance.now() < deadline, "storage-busy");
    const res = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "ignore", lockFd],
      timeout: 5_000,
    });
    if (res.status === 0) return;
    requireCondition(res.status === 1 && !res.error, "storage-unavailable");
    const remaining = deadline - performance.now();
    requireCondition(remaining > 0, "storage-busy");
    sleepMs(Math.min(10, Math.ceil(remaining)));
  }
}

export function journal(root: number, request: Record<string, unknown>): Record<string, unknown> {
  const operation = request.op;
  requireCondition(request.stream === "store" || request.stream === "controller");
  const parent = directory(root, request.stream);
  try {
    const names = entries(parent);
    if (operation === "journal-append") {
      exact(request, "version op stream sequence sha256 data");
      const sequence = integer(request.sequence, 1);
      const data = decode(request.data, request.sha256);
      requireCondition(sequence <= names.length + 1, "journal-gap");
      publish(parent, filename(sequence), data);
      return { sequence, sha256: request.sha256 };
    }
    if (operation === "journal-read") {
      exact(request, "version op stream after limit");
      const after = integer(request.after);
      const limit = integer(request.limit, 1, MAX_PAGE);
      requireCondition(after <= names.length, "journal-gap");
      const result: { sequence: number; sha256: string; data: string }[] = [];
      let total = 0;
      for (const name of names.slice(after, after + limit)) {
        const data = read(parent, name);
        if (result.length > 0 && total + data.length > 8 * MAX_OBJECT) break;
        total += data.length;
        result.push({
          sequence: Number(name.slice(0, -5)),
          sha256: createHash("sha256").update(data).digest("hex"),
          data: data.toString("base64"),
        });
      }
      storageOps.fsync(parent);
      return { entries: result, head: names.length };
    }
    exact(request, "version op stream");
    requireCondition(operation === "journal-head");
    const sha = names.length > 0 ? createHash("sha256").update(read(parent, names[names.length - 1]!)).digest("hex") : null;
    storageOps.fsync(parent);
    return { sequence: names.length, sha256: sha };
  } finally {
    closeSync(parent);
  }
}

export function blob(root: number, request: Record<string, unknown>): Record<string, unknown> {
  const operation = request.op;
  exact(request, operation === "blob-put" ? "version op sha256 data" : "version op sha256");
  const sha = digest(request.sha256);
  const parent = directory(root, "blobs");
  try {
    if (operation === "blob-put") {
      const data = decode(request.data, sha);
      publish(parent, sha, data);
      return { sha256: sha, size: data.length };
    }
    requireCondition(operation === "blob-get");
    const data = read(parent, sha);
    requireCondition(createHash("sha256").update(data).digest("hex") === sha, "digest-mismatch");
    storageOps.fsync(parent);
    return { sha256: sha, data: data.toString("base64") };
  } finally {
    closeSync(parent);
  }
}

export function safePath(path: unknown): asserts path is string {
  requireCondition(typeof path === "string" && path.length <= 4096);
  const parts = path.split("/");
  requireCondition(
    parts.length <= 128 &&
      parts.every(p => p.length <= 100 && SNAPSHOT_PART.test(p) && p !== "." && p !== ".."),
    "unsafe-path",
  );
  requireCondition(
    ["registry.db", "controller.db", "manifest.json", "core-wallet.backup", "spaced-wallet.export"].includes(path) ||
      (parts.length > 1 && parts[0] === "subs"),
    "unsafe-path",
  );
}

function validateManifest(root: number, manifest: unknown, installation: string, snapshotName: string): void {
  exact(manifest, "format kind installation snapshot journals files authentication");
  requireCondition(
    typeof manifest.authentication === "string" &&
      manifest.authentication.length >= 1 &&
      manifest.authentication.length <= 256,
  );
  requireCondition(
    manifest.format === 1 && manifest.installation === installation && manifest.snapshot === snapshotName,
    "snapshot-identity",
  );
  exact(manifest.journals, "store controller");
  for (const [stream, position] of Object.entries(manifest.journals)) {
    exact(position, "sequence sha256");
    const sequence = integer(position.sequence);
    const parent = directory(root, stream);
    try {
      const names = entries(parent);
      requireCondition(sequence <= names.length, "snapshot-journal-gap");
      const expected = sequence > 0 ? createHash("sha256").update(read(parent, filename(sequence))).digest("hex") : null;
      requireCondition(position.sha256 === expected, "snapshot-journal-mismatch");
      storageOps.fsync(parent);
    } finally {
      closeSync(parent);
    }
  }
  const files = manifest.files;
  requireCondition(manifest.kind === "checkpoint" || manifest.kind === "wallet-backups");
  const required = manifest.kind === "checkpoint"
    ? ["registry.db", "controller.db", "manifest.json"]
    : ["core-wallet.backup", "spaced-wallet.export", "manifest.json"];
  requireCondition(
    files !== null &&
      typeof files === "object" &&
      !Array.isArray(files) &&
      Object.keys(files).length >= 3 &&
      Object.keys(files).length <= 4096 &&
      required.every(req => Object.hasOwn(files, req)),
  );
  const parent = directory(root, "blobs");
  let total = 0;
  const maxTotal = 16 * 1024 ** 3;
  try {
    for (const [path, item] of Object.entries(files as Record<string, unknown>)) {
      safePath(path);
      exact(item, "size sha256 chunks");
      const size = integer(item.size, 0, maxTotal);
      total += size;
      requireCondition(total <= maxTotal, "snapshot-too-large");
      requireCondition(
        Array.isArray(item.chunks) &&
          item.chunks.length === Math.floor((size + MAX_OBJECT - 1) / MAX_OBJECT),
      );
      const expected = digest(item.sha256);
      const hasher = createHash("sha256");
      let seen = 0;
      for (const chunkSha of item.chunks as unknown[]) {
        const checkedSha = digest(chunkSha);
        const data = read(parent, checkedSha);
        requireCondition(
          createHash("sha256").update(data).digest("hex") === checkedSha &&
            data.length === Math.min(MAX_OBJECT, size - seen),
          "snapshot-blob-mismatch",
        );
        hasher.update(data);
        seen += data.length;
      }
      requireCondition(hasher.digest("hex") === expected, "snapshot-file-mismatch");
    }
    storageOps.fsync(parent);
  } finally {
    closeSync(parent);
  }
}

export function snapshot(root: number, request: Record<string, unknown>, installation: string): Record<string, unknown> {
  const operation = request.op;
  if (operation === "snapshot-list") {
    exact(request, "version op");
    const parent = directory(root, "snapshots");
    try {
      const names: string[] = [];
      for (const item of readdirSync(`/proc/self/fd/${parent}`, { withFileTypes: true })) {
        if (item.name.startsWith(".pending-")) continue;
        requireCondition(
          names.length < 4096 &&
            item.name.endsWith(".json") &&
            SAFE_ID.test(item.name.slice(0, -5)) &&
            item.isFile() &&
            !item.isSymbolicLink(),
          "unsafe-object",
        );
        names.push(item.name.slice(0, -5));
      }
      storageOps.fsync(parent);
      names.sort();
      return { snapshots: names };
    } finally {
      closeSync(parent);
    }
  }
  exact(request, operation === "snapshot-commit" ? "version op snapshot manifest" : "version op snapshot");
  const name = request.snapshot;
  requireCondition(typeof name === "string" && SAFE_ID.test(name) && name !== "." && name !== "..");
  const parent = directory(root, "snapshots");
  try {
    let data: Buffer;
    if (operation === "snapshot-commit") {
      data = encoded(request.manifest);
      requireCondition(data.length <= MAX_OBJECT, "oversize-object");
      validateManifest(root, request.manifest, installation, name);
      publish(parent, `${name}.json`, data);
    } else {
      requireCondition(operation === "snapshot-get");
      data = read(parent, `${name}.json`);
      validateManifest(root, parseStrictJson(data.toString("utf8")), installation, name);
      storageOps.fsync(parent);
    }
    return {
      sha256: createHash("sha256").update(data).digest("hex"),
      manifest: parseStrictJson(data.toString("utf8")),
    };
  } finally {
    closeSync(parent);
  }
}

export function dispatch(root: number, request: unknown, installation: string): Record<string, unknown> {
  requireCondition(
    request !== null &&
      typeof request === "object" &&
      !Array.isArray(request) &&
      (request as Record<string, unknown>).version === 1 &&
      typeof (request as Record<string, unknown>).op === "string",
  );
  const req = request as Record<string, unknown>;
  const operation = req.op;
  if (operation === "journal-append" || operation === "journal-read" || operation === "journal-head") {
    return journal(root, req);
  }
  if (operation === "blob-put" || operation === "blob-get") {
    return blob(root, req);
  }
  if (operation === "snapshot-commit" || operation === "snapshot-get" || operation === "snapshot-list") {
    return snapshot(root, req, installation);
  }
  exact(req, "version op");
  requireCondition(operation === "probe");
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "ascii").trim();
  return {
    installation,
    protocol: 1,
    bootIdSha256: createHash("sha256").update(boot, "utf8").digest("hex"),
  };
}

function parseCliArgs(argv: readonly string[]): { root: string; installation: string } {
  let root: string | undefined;
  let installation: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root" && argv[i + 1] !== undefined) {
      root = argv[++i];
    } else if (argv[i] === "--installation" && argv[i + 1] !== undefined) {
      installation = argv[++i];
    } else {
      throw new Refused("invalid-request");
    }
  }
  requireCondition(typeof root === "string" && typeof installation === "string");
  return { root, installation };
}

function readBoundedStdin(cap: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < cap) {
    const buf = Buffer.allocUnsafe(Math.min(65536, cap - total));
    let n = 0;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") {
        sleepMs(1);
        continue;
      }
      throw error;
    }
    if (n === 0) break;
    chunks.push(buf.subarray(0, n));
    total += n;
  }
  return Buffer.concat(chunks, total);
}

function writeAllStdout(data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    try {
      const n = writeSync(1, data, offset, data.length - offset, null);
      offset += n;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") {
        sleepMs(1);
        continue;
      }
      throw error;
    }
  }
}

function main(): void {
  let rootFd: number | null = null;
  let lockFd: number | null = null;
  try {
    const args = parseCliArgs(process.argv.slice(2));
    requireCondition(SAFE_ID.test(args.installation));
    const data = readBoundedStdin(MAX_REQUEST + 1);
    requireCondition(data.length <= MAX_REQUEST, "oversize-request");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    const request = parseStrictJson(text);
    rootFd = openRoot(args.root);
    lockFd = openSync(
      `/proc/self/fd/${rootFd}/.protocol.lock`,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
    const info = fstatSync(lockFd);
    requireCondition(
      info.isFile() && info.nlink === 1 && info.uid === (process.geteuid?.() ?? 0) && (info.mode & 0o077) === 0,
      "unsafe-object",
    );
    acquireProtocolLock(lockFd);
    const expectedInstallation = Buffer.from(`${args.installation}\n`, "ascii");
    try {
      requireCondition(read(rootFd, ".installation").equals(expectedInstallation), "immutable-conflict");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      publish(rootFd, ".installation", expectedInstallation);
    }
    const response = { ok: true, installation: args.installation, ...dispatch(rootFd, request, args.installation) };
    writeAllStdout(Buffer.concat([encoded(response), Buffer.from("\n")]));
  } catch (error) {
    const code = error instanceof Refused
      ? error.code
      : (error as NodeJS.ErrnoException)?.code === "ENOENT"
        ? "not-found"
        : "storage-unavailable";
    writeAllStdout(Buffer.concat([encoded({ ok: false, code }), Buffer.from("\n")]));
    process.exitCode = 2;
  } finally {
    if (lockFd !== null) try { closeSync(lockFd); } catch { /* ignore */ }
    if (rootFd !== null) try { closeSync(rootFd); } catch { /* ignore */ }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main();
}
