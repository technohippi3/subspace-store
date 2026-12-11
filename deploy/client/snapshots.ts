import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { journalPosition } from "./journals.ts";
import { base64, digest, exact, integer, MAX_OBJECT, MAX_PLAIN, type RecoveryClient, Refused, require, sha } from "./transport.ts";

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;
const SNAPSHOT_PART = /^@?[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;

function safePath(path: unknown): asserts path is string {
  require(typeof path === "string" && path.length <= 4096);
  const parts = path.split("/");
  require(
    parts.length <= 128 &&
      parts.every(part => part.length <= 100 && SNAPSHOT_PART.exec(part)?.[0] === part && !["." , ".."].includes(part)),
    "unsafe-path",
  );
  require(
    ["registry.db", "controller.db", "manifest.json", "core-wallet.backup", "spaced-wallet.export"].includes(path) ||
      (parts.length > 1 && parts[0] === "subs"),
    "unsafe-path",
  );
}

function required(kind: unknown): readonly string[] {
  require(kind === "checkpoint" || kind === "wallet-backups");
  return kind === "checkpoint" ? ["registry.db", "controller.db"] : ["core-wallet.backup", "spaced-wallet.export"];
}

function collect(root: string, relative = "", files: string[] = []): string[] {
  for (const name of readdirSync(join(root, relative))) {
    const path = relative ? relative + "/" + name : name;
    safePath(path === "subs" ? "subs/placeholder" : path);
    const info = lstatSync(join(root, path));
    require(!info.isSymbolicLink(), "unsafe-source");
    if (info.isDirectory()) {
      require(path === "subs" || path.startsWith("subs/"), "unsafe-source");
      collect(root, path, files);
    } else {
      require(info.isFile() && info.nlink === 1 && info.size <= 15 * 1024 ** 3, "unsafe-source");
      files.push(path);
      require(files.length <= 4096, "snapshot-too-large");
    }
  }
  return files.sort();
}

interface OriginalManifest {
  label: string;
  store_journal: number;
  controller_journal: number;
  files: Record<string, string>;
}

function originalManifest(value: unknown, files: readonly string[], kind: unknown): OriginalManifest {
  exact(value, "label store_journal controller_journal files");
  require(typeof value.label === "string" && ID.test(value.label));
  integer(value.store_journal);
  integer(value.controller_journal);
  require(value.files !== null && typeof value.files === "object" && !Array.isArray(value.files));
  require(
    Object.keys(value.files).sort().join() === files.filter(path => path !== "manifest.json").sort().join(),
    "snapshot-files-mismatch",
  );
  require(required(kind).every(path => files.includes(path)), "snapshot-files-mismatch");
  if (kind === "wallet-backups") require(files.length === 3, "snapshot-files-mismatch");
  for (const [path, hash] of Object.entries(value.files)) {
    safePath(path);
    digest(hash);
  }
  return value as OriginalManifest;
}

function readFileBounded(path: string, maximum = MAX_OBJECT): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(maximum + 1);
    let size = 0;
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, buffer.length - size, null);
      if (!n) break;
      size += n;
    }
    require(size <= maximum, "oversize-object");
    return buffer.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const count = writeSync(fd, bytes, offset);
    require(count > 0, "storage-unavailable");
    offset += count;
  }
}

function source(root: unknown): asserts root is string {
  require(typeof root === "string" && isAbsolute(root) && realpathSync(root) === resolve(root), "unsafe-source");
  require(lstatSync(root).isDirectory(), "unsafe-source");
}

function context(snapshot: string, path: string, chunk: number): string {
  return "snapshot:" + snapshot + ":" + path + ":" + chunk;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(record)
        .sort()
        .map(key => JSON.stringify(key) + ":" + canonical(record[key]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

function authenticate(client: RecoveryClient, manifest: unknown): asserts manifest is Record<string, any> {
  exact(manifest, "format kind installation snapshot journals files authentication");
  const { authentication, ...unsigned } = manifest;
  require(
    client
      .decrypt(base64(authentication, 256), "snapshot-manifest:" + String(manifest.snapshot))
      .equals(Buffer.from(sha(Buffer.from(canonical(unsigned))))),
    "snapshot-authentication-failed",
  );
}

export function snapshotPut(client: RecoveryClient, request: unknown): Record<string, unknown> {
  exact(request, "op snapshot kind directory");
  require(typeof request.snapshot === "string" && ID.test(request.snapshot));
  const snapshotName = request.snapshot;
  required(request.kind);
  source(request.directory);
  const paths = collect(request.directory);
  require(paths.includes("manifest.json"), "snapshot-files-mismatch");
  const originalBytes = readFileBounded(join(request.directory, "manifest.json"));
  const original = originalManifest(JSON.parse(originalBytes.toString("utf8")), paths, request.kind);
  const existing = () => {
    let result: Record<string, any>;
    try {
      result = client.request({ op: "snapshot-get", snapshot: snapshotName });
    } catch (error) {
      if (error instanceof Refused && error.code === "not-found") return undefined;
      throw error;
    }
    const saved = result.manifest;
    authenticate(client, saved);
    require(
      saved.kind === request.kind &&
        saved.snapshot === snapshotName &&
        saved.installation === client.config.installation &&
        Object.keys(saved.files ?? {}).sort().join() === paths.join(),
      "immutable-conflict",
    );
    const item = saved.files["manifest.json"];
    require(Array.isArray(item?.chunks) && item.chunks.length <= 2, "invalid-remote-response");
    const metadata = (item.chunks as unknown[]).map((hash, index) => {
      const d = digest(hash);
      const object = client.request({ op: "blob-get", sha256: d });
      const bytes = base64(object.data);
      require(sha(bytes) === d, "digest-mismatch");
      return client.decrypt(bytes, context(snapshotName, "manifest.json", index));
    });
    require(Buffer.concat(metadata).equals(originalBytes), "immutable-conflict");
    for (const path of paths.filter(p => p !== "manifest.json")) {
      const fd = openSync(join(request.directory, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const hash = createHash("sha256");
      const buffer = Buffer.alloc(MAX_PLAIN);
      try {
        let n: number;
        while ((n = readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, n));
      } finally {
        closeSync(fd);
      }
      require(hash.digest("hex") === original.files[path], "source-changed");
    }
    return { snapshot: snapshotName, kind: request.kind, files: paths.length, sha256: result.sha256, existing: true };
  };
  const saved = existing();
  if (saved) return saved;
  const journals: Record<string, { sequence: number; sha256: string | null }> = {};
  for (const name of ["store", "controller"] as const) {
    const sequence = name === "store" ? original.store_journal : original.controller_journal;
    const position = journalPosition(client, name, sequence);
    journals[name] = { sequence, sha256: position.remoteSha256 };
  }
  const files: Record<string, { size: number; sha256: string; chunks: string[] }> = {};
  let total = 0;
  for (const path of paths) {
    const fd = openSync(join(request.directory, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const plainHash = createHash("sha256");
    const encryptedHash = createHash("sha256");
    const chunks: string[] = [];
    let size = 0;
    try {
      const buffer = Buffer.alloc(MAX_PLAIN);
      while (true) {
        let offset = 0;
        while (offset < buffer.length) {
          const n = readSync(fd, buffer, offset, buffer.length - offset, null);
          if (!n) break;
          offset += n;
        }
        if (!offset) break;
        total += offset;
        require(total <= 15 * 1024 ** 3, "snapshot-too-large");
        const data = buffer.subarray(0, offset);
        plainHash.update(data);
        const encrypted = client.encrypt(data, context(snapshotName, path, chunks.length));
        const hash = sha(encrypted);
        const ack = client.request({ op: "blob-put", sha256: hash, data: encrypted.toString("base64") });
        require(ack.sha256 === hash && ack.size === encrypted.length, "invalid-remote-response");
        chunks.push(hash);
        encryptedHash.update(encrypted);
        size += encrypted.length;
      }
    } finally {
      closeSync(fd);
    }
    const plaintextDigest = plainHash.digest("hex");
    require(path === "manifest.json" || plaintextDigest === original.files[path], "source-changed");
    if (path === "manifest.json") require(plaintextDigest === sha(originalBytes), "source-changed");
    files[path] = { size, sha256: encryptedHash.digest("hex"), chunks };
  }
  require(collect(request.directory).join() === paths.join(), "source-changed");
  const manifest: Record<string, unknown> = {
    format: 1,
    kind: request.kind,
    installation: client.config.installation,
    snapshot: snapshotName,
    journals,
    files,
  };
  manifest.authentication = client
    .encrypt(Buffer.from(sha(Buffer.from(canonical(manifest)))), "snapshot-manifest:" + snapshotName)
    .toString("base64");
  let result: Record<string, any>;
  try {
    result = client.request({ op: "snapshot-commit", snapshot: snapshotName, manifest });
  } catch (error) {
    const recovered = existing();
    if (recovered) return recovered;
    throw error;
  }
  require(result.manifest?.snapshot === snapshotName, "invalid-remote-response");
  return { snapshot: snapshotName, kind: request.kind, files: paths.length, plaintextBytes: total, sha256: result.sha256 };
}

export function snapshotGet(client: RecoveryClient, request: unknown): Record<string, unknown> {
  exact(request, "op snapshot directory");
  require(
    typeof request.snapshot === "string" &&
      ID.test(request.snapshot) &&
      typeof request.directory === "string" &&
      isAbsolute(request.directory),
  );
  const snapshotName = request.snapshot;
  const targetDir = request.directory;
  require(realpathSync(dirname(targetDir)) === resolve(dirname(targetDir)), "unsafe-destination");
  const result = client.request({ op: "snapshot-get", snapshot: snapshotName });
  const manifest = result.manifest;
  authenticate(client, manifest);
  require(
    manifest.format === 1 && manifest.installation === client.config.installation && manifest.snapshot === snapshotName,
    "snapshot-identity",
  );
  required(manifest.kind);
  exact(manifest.journals, "store controller");
  require(manifest.files !== null && typeof manifest.files === "object" && !Array.isArray(manifest.files));
  const paths = Object.keys(manifest.files).sort();
  require(paths.length >= 3 && paths.length <= 4096 && paths.includes("manifest.json"), "snapshot-files-mismatch");
  for (const name of ["store", "controller"] as const) {
    exact(manifest.journals[name], "sequence sha256");
    const position = journalPosition(client, name, integer(manifest.journals[name].sequence));
    require(position.remoteSha256 === manifest.journals[name].sha256, "snapshot-journal-mismatch");
  }
  mkdirSync(targetDir, { mode: 0o700 });
  const plaintextDigests: Record<string, string> = {};
  let originalBytes: Buffer | undefined;
  let total = 0;
  const directories = new Set<string>([targetDir]);
  for (const path of paths) {
    safePath(path);
    const item = manifest.files[path];
    exact(item, "size sha256 chunks");
    const itemSize = integer(item.size, 0, 16 * 1024 ** 3);
    const itemDigest = digest(item.sha256);
    require(Array.isArray(item.chunks) && item.chunks.length === Math.ceil(itemSize / MAX_OBJECT), "snapshot-chunks-mismatch");
    const destination = join(targetDir, path);
    if (path !== "manifest.json") {
      for (let next = dirname(destination); next !== targetDir; next = dirname(next)) directories.add(next);
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    }
    const fd = path === "manifest.json" ? undefined : openSync(destination, "wx", 0o600);
    const plainHash = createHash("sha256");
    const encryptedHash = createHash("sha256");
    const metadata: Buffer[] = [];
    let encryptedSize = 0;
    try {
      for (const [index, rawHash] of (item.chunks as unknown[]).entries()) {
        const hash = digest(rawHash);
        const object = client.request({ op: "blob-get", sha256: hash });
        const bytes = base64(object.data);
        require(
          object.sha256 === hash &&
            sha(bytes) === hash &&
            bytes.length === Math.min(MAX_OBJECT, itemSize - encryptedSize),
          "snapshot-blob-mismatch",
        );
        encryptedHash.update(bytes);
        encryptedSize += bytes.length;
        const plain = client.decrypt(bytes, context(snapshotName, path, index));
        total += plain.length;
        require(total <= 15 * 1024 ** 3, "snapshot-too-large");
        plainHash.update(plain);
        if (fd === undefined) {
          metadata.push(plain);
          require(metadata.reduce((n, b) => n + b.length, 0) <= MAX_OBJECT, "oversize-object");
        } else {
          writeAll(fd, plain);
        }
      }
      require(encryptedSize === itemSize && encryptedHash.digest("hex") === itemDigest, "snapshot-file-mismatch");
      plaintextDigests[path] = plainHash.digest("hex");
      if (fd === undefined) originalBytes = Buffer.concat(metadata);
      else fsyncSync(fd);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  require(originalBytes !== undefined, "snapshot-files-mismatch");
  const original = originalManifest(JSON.parse(originalBytes.toString("utf8")), paths, manifest.kind);
  for (const [path, hash] of Object.entries(original.files)) {
    require(plaintextDigests[path] === hash, "snapshot-file-mismatch");
  }
  require(original.store_journal === manifest.journals.store.sequence, "snapshot-journal-mismatch");
  require(original.controller_journal === manifest.journals.controller.sequence, "snapshot-journal-mismatch");
  const fd = openSync(join(targetDir, "manifest.json"), "wx", 0o600);
  try {
    writeAll(fd, originalBytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  for (const directory of [...directories].sort((a, b) => b.length - a.length)) syncDirectory(directory);
  syncDirectory(dirname(targetDir));
  return { snapshot: snapshotName, kind: manifest.kind, files: paths.length, plaintextBytes: total };
}
