#!/usr/bin/env node
/** Ed25519 manifests, deterministic release archives and bounded extraction. */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, posix, relative as relativePath, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { canonicalJson, command, ID, publicDirectory, Refused, requireCondition, syncDirectory } from "./common.ts";
import { validatePayload } from "./source-provenance.ts";

export const MAX_ARTIFACT = 4 * 1024 ** 3;
export const INSTALLED_MANIFEST = ".verified-manifest.json";
export const SCHEMAS: Record<string, number> = {
  store: 1,
  controller: 1,
  storeJournal: 2,
  controllerJournal: 3,
  applicationRecords: 3,
  controllerRecords: 2,
  recoveryEnvelope: 1,
};

export function digestFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY);
  const hasher = createHash("sha256");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hasher.update(buf.subarray(0, n));
    }
    return hasher.digest("hex");
  } finally {
    closeSync(fd);
  }
}

export function safePath(value: unknown): asserts value is string {
  requireCondition(
    typeof value === "string" &&
      value.length >= 1 &&
      value.length <= 4096 &&
      !value.startsWith("/") &&
      value.split("/").every(p => p.length > 0 && p !== "." && p !== ".." && /^[a-zA-Z0-9_.@+,:=-]+$/.test(p)),
    "unsafe-release-path",
  );
}

export function protectedReleasePath(pathInput: string, options: { missing?: boolean } = {}): void {
  const { missing = false } = options;
  requireCondition(isAbsolute(pathInput), "unsafe-release-directory");
  const ancestors: string[] = [];
  let cur = pathInput;
  while (true) {
    ancestors.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const uid = process.geteuid?.() ?? 0;
  for (const dir of ancestors) {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info) {
      if (missing) continue;
      throw new Refused("unsafe-release-directory");
    }
    const stickyAncestor = dir !== pathInput && info.uid === 0 && (info.mode & 0o1000) !== 0;
    requireCondition(
      info.isDirectory() &&
        !info.isSymbolicLink() &&
        (info.uid === 0 || info.uid === uid) &&
        ((info.mode & 0o022) === 0 || stickyAncestor),
      "unsafe-release-directory",
    );
  }
}

export function verifyInstalledRelease(destinationInput: string, manifest: Record<string, any>): void {
  const destination = resolve(destinationInput);
  protectedReleasePath(destination);
  const expectedFiles = manifest.files as Record<string, { sha256: string; size: number; executable: boolean }>;
  const expected = new Set(Object.keys(expectedFiles));
  requireCondition(!expected.has(INSTALLED_MANIFEST), "reserved-release-path");
  const directories = new Set<string>([""]);
  for (const name of expected) {
    safePath(name);
    let p = posix.dirname(name);
    while (p !== "." && p !== "") {
      directories.add(p);
      p = posix.dirname(p);
    }
  }
  const seen = new Set<string>();
  const uid = process.geteuid?.() ?? 0;
  const walk = (parent: string) => {
    const relDir = relativePath(destination, parent).split("\\").join("/");
    requireCondition(relDir === "" || directories.has(relDir), "installed-release-file-set-differs");
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      const full = join(parent, entry.name);
      const rel = relativePath(destination, full).split("\\").join("/");
      const info = lstatSync(full);
      if (info.isDirectory() && !info.isSymbolicLink()) {
        requireCondition(
          directories.has(rel) && (info.uid === 0 || info.uid === uid) && (info.mode & 0o022) === 0,
          "unsafe-release-directory",
        );
        walk(full);
        continue;
      }
      requireCondition(expected.has(rel) || rel === INSTALLED_MANIFEST, "installed-release-file-set-differs");
      let fd: number;
      try {
        fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch {
        throw new Refused("unsafe-release-file");
      }
      try {
        const fInfo = fstatSync(fd);
        requireCondition(
          fInfo.isFile() && fInfo.nlink === 1 && (fInfo.uid === 0 || fInfo.uid === uid) && (fInfo.mode & 0o022) === 0,
          "unsafe-release-file",
        );
        if (rel === INSTALLED_MANIFEST) {
          requireCondition(fInfo.size <= 16 * 1024 * 1024 && (fInfo.mode & 0o111) === 0, "unsafe-release-file");
          continue;
        }
        const spec = expectedFiles[rel]!;
        requireCondition(
          fInfo.size === spec.size && (fInfo.mode & 0o777) === (spec.executable ? 0o755 : 0o644),
          "installed-release-modified",
        );
        const hasher = createHash("sha256");
        const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, spec.size)));
        let remaining = spec.size;
        while (remaining > 0) {
          const n = readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
          requireCondition(n > 0, "installed-release-modified");
          hasher.update(buf.subarray(0, n));
          remaining -= n;
        }
        const probe = Buffer.allocUnsafe(1);
        requireCondition(readSync(fd, probe, 0, 1, null) === 0, "installed-release-modified");
        requireCondition(hasher.digest("hex") === spec.sha256, "installed-release-modified");
        seen.add(rel);
      } finally {
        closeSync(fd);
      }
    }
  };
  walk(destination);
  requireCondition(seen.size === expected.size && [...expected].every(k => seen.has(k)), "installed-release-file-set-differs");
}

function sameSchemas(a: unknown, b: Record<string, number>): boolean {
  if (!a || typeof a !== "object" || Array.isArray(a)) return false;
  const obj = a as Record<string, unknown>;
  const keys = Object.keys(b);
  return Object.keys(obj).length === keys.length && keys.every(k => obj[k] === b[k]);
}

export function verify(
  manifestPath: string,
  signaturePath: string,
  artifactPath: string,
  trustKeyPath: string,
  expectedSchemas: Record<string, number> = SCHEMAS,
): Record<string, any> {
  requireCondition(
    statSync(manifestPath).size <= 16 * 1024 * 1024 && statSync(signaturePath).size === 64,
    "invalid-release-signature",
  );
  const keyInfo = lstatSync(trustKeyPath, { throwIfNoEntry: false });
  const uid = process.geteuid?.() ?? 0;
  requireCondition(
    keyInfo !== undefined &&
      keyInfo.isFile() &&
      !keyInfo.isSymbolicLink() &&
      (keyInfo.uid === 0 || keyInfo.uid === uid) &&
      (keyInfo.mode & 0o022) === 0,
    "unsafe-release-key",
  );
  const rawManifest = readFileSync(manifestPath);
  const rawSignature = readFileSync(signaturePath);
  requireCondition(rawManifest.length <= 16 * 1024 * 1024 && rawSignature.length === 64, "invalid-release-signature");
  const temp = mkdtempSync(join(tmpdir(), "subspace-verify-"));
  try {
    const publicType = command(["/usr/bin/openssl", "pkey", "-pubin", "-in", trustKeyPath, "-text", "-noout"]);
    requireCondition(publicType.toString("utf8").startsWith("ED25519 Public-Key:"), "unsupported-release-key");
    const savedManifest = join(temp, "manifest");
    const savedSignature = join(temp, "signature");
    writeFileSync(savedManifest, rawManifest);
    writeFileSync(savedSignature, rawSignature);
    command([
      "/usr/bin/openssl", "pkeyutl", "-verify", "-rawin", "-pubin",
      "-inkey", trustKeyPath, "-in", savedManifest, "-sigfile", savedSignature,
    ]);
  } catch (error) {
    if (error instanceof Refused && error.code === "unsupported-release-key") throw new Refused("invalid-release-signature");
    throw new Refused("invalid-release-signature");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }

  const manifest = JSON.parse(rawManifest.toString("utf8")) as Record<string, any>;
  requireCondition(
    manifest &&
      typeof manifest === "object" &&
      !Array.isArray(manifest) &&
      Object.keys(manifest).sort().join(",") === "artifact,files,format,platform,release,rollbackTo,schemas,sourceCommit,upgradeFrom" &&
      manifest.format === 1 &&
      typeof manifest.release === "string" &&
      ID.test(manifest.release) &&
      typeof manifest.sourceCommit === "string" &&
      /^[0-9a-f]{40}$/.test(manifest.sourceCommit),
    "invalid-release-manifest",
  );
  requireCondition(manifest.platform === "linux-x86_64" && sameSchemas(manifest.schemas, expectedSchemas), "unsupported-release-schema");
  requireCondition(Array.isArray(manifest.upgradeFrom) && manifest.upgradeFrom.every((r: unknown) => typeof r === "string" && ID.test(r)));
  requireCondition(Array.isArray(manifest.rollbackTo) && manifest.rollbackTo.every((r: unknown) => typeof r === "string" && ID.test(r)));
  const item = manifest.artifact;
  requireCondition(
    item &&
      typeof item === "object" &&
      Object.keys(item).sort().join(",") === "sha256,size" &&
      typeof item.size === "number" &&
      Number.isInteger(item.size) &&
      item.size > 0 &&
      item.size <= MAX_ARTIFACT &&
      statSync(artifactPath).size === item.size &&
      digestFile(artifactPath) === item.sha256,
    "artifact-digest-mismatch",
  );
  requireCondition(
    manifest.files &&
      typeof manifest.files === "object" &&
      !Array.isArray(manifest.files) &&
      Object.keys(manifest.files).length >= 1 &&
      Object.keys(manifest.files).length <= 100_000,
  );
  requireCondition(!Object.hasOwn(manifest.files, INSTALLED_MANIFEST), "reserved-release-path");
  for (const [p, entry] of Object.entries<any>(manifest.files)) {
    safePath(p);
    requireCondition(
      entry &&
        typeof entry === "object" &&
        Object.keys(entry).sort().join(",") === "executable,sha256,size" &&
        typeof entry.sha256 === "string" &&
        /^[0-9a-f]{64}$/.test(entry.sha256) &&
        typeof entry.size === "number" &&
        Number.isInteger(entry.size) &&
        entry.size >= 0 &&
        entry.size <= 512 * 1024 * 1024 &&
        typeof entry.executable === "boolean",
    );
  }
  manifest._digest = createHash("sha256").update(rawManifest).digest("hex");
  return manifest;
}

// ---------------------------------------------------------------------------
// Deterministic USTAR tar + mtime=0 gzip builder & extractor
// ---------------------------------------------------------------------------

function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  const oct = value.toString(8).padStart(length - 1, "0") + "\0";
  requireCondition(oct.length <= length, "unsafe-release-path");
  header.write(oct, offset, length, "ascii");
}

function makeUstarHeader(name: string, size: number, mode: number): Buffer {
  const header = Buffer.alloc(512, 0);
  let prefix = "";
  let fileName = name;
  if (Buffer.byteLength(name, "utf8") > 100) {
    const slash = name.lastIndexOf("/", 155);
    requireCondition(slash > 0, "unsafe-release-path");
    prefix = name.slice(0, slash);
    fileName = name.slice(slash + 1);
    requireCondition(Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(fileName, "utf8") <= 100, "unsafe-release-path");
  }
  header.write(fileName, 0, 100, "utf8");
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header[156] = 0x30; // '0' regular file
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) header.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  const chk = sum.toString(8).padStart(6, "0") + "\0 ";
  header.write(chk, 148, 8, "ascii");
  return header;
}

function readCString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString("utf8");
}

function parseOctal(buf: Buffer, offset: number, length: number): number {
  const raw = readCString(buf, offset, length).trim();
  if (!raw) return 0;
  requireCondition(/^[0-7]+$/.test(raw), "unsafe-release-archive");
  return Number.parseInt(raw, 8);
}

export function extract(artifactPath: string, destinationInput: string, manifest: Record<string, any>): void {
  const destination = resolve(destinationInput);
  publicDirectory(destination);
  const compressed = readFileSync(artifactPath);
  const tarBytes = gunzipSync(compressed);
  requireCondition(tarBytes.length % 512 === 0, "unsafe-release-archive");

  const seen = new Set<string>();
  let total = 0;
  let offset = 0;
  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(b => b === 0)) break;
    const fileName = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 155);
    const fullName = prefix ? `${prefix}/${fileName}` : fileName;
    const typeFlag = header[156]!;
    safePath(fullName);
    requireCondition(
      (typeFlag === 0 || typeFlag === 0x30) && !seen.has(fullName) && Object.hasOwn(manifest.files, fullName),
      "unsafe-release-archive",
    );
    const size = parseOctal(header, 124, 12);
    const spec = manifest.files[fullName] as { sha256: string; size: number; executable: boolean };
    total += size;
    requireCondition(
      size === spec.size && total <= MAX_ARTIFACT && seen.size < 100_000 && offset + size <= tarBytes.length,
      "unsafe-release-archive",
    );
    seen.add(fullName);
    const fileData = tarBytes.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    const targetPath = join(destination, fullName);
    publicDirectory(dirname(targetPath), { parents: true, existOk: true });
    const fd = openSync(targetPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
    try {
      let written = 0;
      while (written < fileData.length) {
        written += writeSync(fd, fileData, written, fileData.length - written, null);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    requireCondition(digestFile(targetPath) === spec.sha256, "release-file-digest-mismatch");
    chmodSync(targetPath, spec.executable ? 0o755 : 0o644);
  }
  const expected = Object.keys(manifest.files);
  requireCondition(seen.size === expected.length && expected.every(k => seen.has(k)), "incomplete-release");

  const dirs: string[] = [];
  const collectDirs = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const full = join(cur, entry.name);
        dirs.push(full);
        collectDirs(full);
      }
    }
  };
  collectDirs(destination);
  dirs.sort((a, b) => b.split("/").length - a.split("/").length);
  for (const d of dirs) syncDirectory(d);
  syncDirectory(destination);
}

function isRelativeTo(child: string, parent: string): boolean {
  const rel = relativePath(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function build(
  sourceInput: string,
  outputInput: string,
  releaseName: string,
  sourceCommit: string,
  signingKeyInput: string,
  upgradeFrom: string[],
  rollbackTo: string[] = [],
  schemasOverride: Record<string, number> = SCHEMAS,
): Record<string, any> {
  const source = resolve(sourceInput);
  const output = resolve(outputInput);
  const signingKey = resolve(signingKeyInput);
  requireCondition(ID.test(releaseName) && /^[0-9a-f]{40}$/.test(sourceCommit));
  requireCondition(!isRelativeTo(signingKey, source) && !isRelativeTo(output, source), "release-input-overlap");
  const keyInfo = lstatSync(signingKey, { throwIfNoEntry: false });
  requireCondition(keyInfo !== undefined && keyInfo.isFile() && !keyInfo.isSymbolicLink() && (keyInfo.mode & 0o077) === 0, "unsafe-signing-key");
  validatePayload(source, sourceCommit, safePath);
  mkdirSync(output, { recursive: true });

  const allPaths: string[] = [];
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(cur, entry.name);
      const info = lstatSync(full);
      requireCondition(!info.isSymbolicLink(), "unsafe-release-source");
      if (info.isDirectory()) walk(full);
      else allPaths.push(full);
    }
  };
  walk(source);
  allPaths.sort((a, b) => a.localeCompare(b));

  const files: Record<string, { sha256: string; size: number; executable: boolean }> = {};
  const tarChunks: Buffer[] = [];
  let total = 0;
  const forbiddenParts = new Set([".git", ".alchemy", ".env", "__pycache__"]);
  const forbiddenExt = new Set([".pem", ".key", ".db", ".sqlite", ".cookie", ".cred"]);

  for (const full of allPaths) {
    const rel = relativePath(source, full).split("\\").join("/");
    safePath(rel);
    requireCondition(rel !== INSTALLED_MANIFEST, "reserved-release-path");
    const info = statSync(full);
    requireCondition(
      info.isFile() &&
        info.nlink === 1 &&
        !rel.split("/").some(p => forbiddenParts.has(p)) &&
        !forbiddenExt.has(extname(full)),
      "private-release-input",
    );
    total += info.size;
    requireCondition(
      info.size <= 512 * 1024 * 1024 && total <= MAX_ARTIFACT && Object.keys(files).length < 100_000,
      "release-too-large",
    );
    const executable = Boolean(info.mode & 0o111);
    const data = readFileSync(full);
    files[rel] = {
      sha256: createHash("sha256").update(data).digest("hex"),
      size: info.size,
      executable,
    };
    tarChunks.push(makeUstarHeader(rel, info.size, executable ? 0o755 : 0o644));
    tarChunks.push(data);
    const pad = (512 - (info.size % 512)) % 512;
    if (pad > 0) tarChunks.push(Buffer.alloc(pad, 0));
  }
  tarChunks.push(Buffer.alloc(1024, 0));

  const gzipped = gzipSync(Buffer.concat(tarChunks), { level: 9 });
  // Zero gzip header mtime (bytes 4..7) and set OS=0xff/0x03 deterministically
  gzipped.writeUInt32LE(0, 4);
  gzipped[9] = 0xff;

  const artifactPath = join(output, `${releaseName}.tar.gz`);
  writeFileSync(artifactPath, gzipped, { flag: "wx" });

  const manifest = {
    format: 1,
    release: releaseName,
    sourceCommit,
    platform: "linux-x86_64",
    schemas: { ...schemasOverride },
    upgradeFrom,
    rollbackTo,
    artifact: { size: gzipped.length, sha256: digestFile(artifactPath) },
    files,
  };
  const manifestPath = join(output, `${releaseName}.manifest.json`);
  writeFileSync(manifestPath, canonicalJson(manifest) + "\n");
  const sigPath = join(output, `${releaseName}.manifest.sig`);
  command(["/usr/bin/openssl", "pkeyutl", "-sign", "-rawin", "-inkey", signingKey, "-in", manifestPath, "-out", sigPath]);
  return manifest;
}

function main(): void {
  const argv = process.argv.slice(2);
  let source: string | undefined;
  let output: string | undefined;
  let rel: string | undefined;
  let sourceCommit: string | undefined;
  let signingKey: string | undefined;
  const upgradeFrom: string[] = [];
  const rollbackTo: string[] = [];
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!;
      const next = () => { requireCondition(argv[i + 1] !== undefined); return argv[++i]!; };
      if (a === "--source") source = next();
      else if (a === "--output") output = next();
      else if (a === "--release") rel = next();
      else if (a === "--source-commit") sourceCommit = next();
      else if (a === "--signing-key") signingKey = next();
      else if (a === "--upgrade-from") upgradeFrom.push(next());
      else if (a === "--rollback-to") rollbackTo.push(next());
      else throw new Refused("invalid-arguments");
    }
    requireCondition(source && output && rel && sourceCommit && signingKey);
    const result = build(source, output, rel, sourceCommit, signingKey, upgradeFrom, rollbackTo);
    process.stdout.write(JSON.stringify({ ok: true, release: result.release, sha256: result.artifact.sha256 }) + "\n");
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, code: "release-build-refused" }) + "\n");
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main();
}
