/** Private host configuration and bounded, scrubbed process operations. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;

export class Refused extends Error {
  readonly code: string;
  readonly details: unknown;
  constructor(code: string, details: unknown = null) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

export function requireCondition(condition: unknown, code = "invalid-configuration", details: unknown = null): asserts condition {
  if (!condition) throw new Refused(code, details);
}

export function jsonFile(path: string, maximum = 65536, secret = false): any {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Refused("unsafe-file");
  }
  try {
    const info = fstatSync(fd);
    const uid = process.geteuid?.() ?? 0;
    requireCondition(
      info.isFile() &&
        info.nlink === 1 &&
        info.size <= maximum &&
        (info.uid === 0 || info.uid === uid) &&
        (info.mode & (secret ? 0o077 : 0o022)) === 0,
      "unsafe-file",
    );
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const cap = Math.min(65536, maximum + 1 - total);
      const buf = Buffer.allocUnsafe(cap);
      const n = readSync(fd, buf, 0, cap, null);
      if (n === 0) break;
      chunks.push(buf.subarray(0, n));
      total += n;
      requireCondition(total <= maximum, "oversize-file");
    }
    return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

export function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function publicDirectory(
  path: string,
  options: { parents?: boolean; existOk?: boolean } = {},
): void {
  const { parents = false, existOk = false } = options;
  if (parents && !existsSync(dirname(path))) {
    publicDirectory(dirname(path), { parents: true, existOk: true });
  }
  try {
    mkdirSync(path, { mode: 0o755 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!existOk) throw error;
    const info = lstatSync(path);
    requireCondition(info.isDirectory() && !info.isSymbolicLink(), "unsafe-public-directory");
    return;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    requireCondition(fstatSync(fd).uid === (process.geteuid?.() ?? 0), "unsafe-public-directory");
    fchmodSync(fd, 0o755);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function atomicJson(path: string, value: unknown): void {
  const temporary = join(dirname(path), `.pending-${process.pid}-${randomBytes(8).toString("hex")}`);
  const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  let closed = false;
  try {
    const raw = Buffer.from(canonicalJson(value) + "\n", "utf8");
    let offset = 0;
    while (offset < raw.length) {
      offset += writeSync(fd, raw, offset, raw.length - offset, null);
    }
    fsyncSync(fd);
    closeSync(fd);
    closed = true;
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally {
    if (!closed) try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(temporary); } catch { /* already renamed */ }
  }
}

export const commandOps = {
  run(
    args: string[],
    options: { input?: Buffer; maximum?: number; timeout?: number; cwd?: string } = {},
  ): Buffer {
    const { input, maximum = 4 * 1024 * 1024, timeout = 30, cwd } = options;
    requireCondition(
      Array.isArray(args) &&
        args.length > 0 &&
        args.every(a => typeof a === "string" && !a.includes("\0") && a.length <= 4096),
    );
    const tempDir = mkdtempSync(join(tmpdir(), "subspace-cmd-"));
    const outPath = join(tempDir, "stdout");
    const outFd = openSync(outPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
    try {
      const wrapped = existsSync("/usr/bin/prlimit")
        ? ["/usr/bin/prlimit", `--fsize=${maximum}:${maximum}`, "--", ...args]
        : args;
      const proc = spawnSync(wrapped[0]!, wrapped.slice(1), {
        input,
        stdio: [input !== undefined ? "pipe" : "ignore", outFd, "ignore"],
        timeout: timeout * 1000,
        cwd,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      });
      if (proc.error || proc.signal) throw new Refused("command-unavailable");
      requireCondition(proc.status === 0, "command-refused");
      const info = fstatSync(outFd);
      requireCondition(info.size <= maximum, "oversize-response");
      const buf = Buffer.allocUnsafe(info.size);
      let offset = 0;
      while (offset < info.size) {
        const n = readSync(outFd, buf, offset, info.size - offset, offset);
        if (n === 0) break;
        offset += n;
      }
      return buf.subarray(0, offset);
    } finally {
      try { closeSync(outFd); } catch { /* ignore */ }
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
};

export function command(
  args: string[],
  options: { input?: Buffer; maximum?: number; timeout?: number; cwd?: string } = {},
): Buffer {
  return commandOps.run(args, options);
}

export function sharedLock(path: string): void {
  const fd = openSync(path, constants.O_CREAT | constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
  try {
    const info = fstatSync(fd);
    requireCondition(
      info.isFile() && info.nlink === 1 && (info.uid === 0 || info.uid === (process.geteuid?.() ?? 0)) && (info.mode & 0o022) === 0,
      "unsafe-lifecycle-lock",
    );
    fchmodSync(fd, 0o644);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function lookupPasswdUser(username: string): { name: string; uid: number; gid: number } | null {
  const raw = readFileSync("/etc/passwd", "utf8");
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(":");
    if (parts[0] === username && parts.length >= 4) {
      const uid = Number(parts[2]), gid = Number(parts[3]);
      if (Number.isInteger(uid) && Number.isInteger(gid)) return { name: username, uid, gid };
    }
  }
  return null;
}

export function requirePasswdUser(username: string): { name: string; uid: number; gid: number } {
  const found = lookupPasswdUser(username);
  if (!found) throw new Refused("missing-system-user");
  return found;
}

export function config(path: string): Record<string, any> {
  const value = jsonFile(path);
  const baseFields = [
    "version", "installation", "baseDirectory", "releaseDirectory", "currentPath",
    "runtimeDirectory", "trustKey", "storeConfig", "runnerConfig", "secretsConfig",
    "recoveryConfig", "walletBackupDirectory", "network", "minimumFreeBytes",
    "services", "commands", "operator", "publicOrigin", "tls",
  ];
  const optionalFields = new Set(["profile", "nativeRpc", "proverUrl"]);
  requireCondition(value !== null && typeof value === "object" && !Array.isArray(value) && value.version === 1);
  const keys = Object.keys(value);
  requireCondition(
    baseFields.every(f => keys.includes(f)) &&
      keys.every(k => baseFields.includes(k) || optionalFields.has(k)),
  );
  requireCondition(typeof value.installation === "string" && ID.test(value.installation));
  requireCondition(value.network === "regtest" || value.network === "mainnet");
  const nonPathFields = new Set([
    "version", "installation", "network", "minimumFreeBytes",
    "services", "commands", "operator", "publicOrigin", "tls",
  ]);
  for (const name of baseFields) {
    if (nonPathFields.has(name)) continue;
    requireCondition(
      typeof value[name] === "string" &&
        isAbsolute(value[name]) &&
        /^\/[a-zA-Z0-9_./-]{1,4095}$/.test(value[name]) &&
        !value[name].split("/").includes(".."),
    );
  }
  requireCondition(typeof value.minimumFreeBytes === "number" && Number.isInteger(value.minimumFreeBytes) && value.minimumFreeBytes >= 0);
  requireCondition(
    value.services &&
      typeof value.services === "object" &&
      Object.keys(value.services).sort().join(",") === "proxy,store,subs",
  );
  for (const service of Object.values<Record<string, any>>(value.services)) {
    const sKeys = Object.keys(service);
    requireCondition(
      ["user", "group", "command", "credentials"].every(k => sKeys.includes(k)) &&
        sKeys.every(k => ["user", "group", "command", "credentials", "externalCredentials"].includes(k)) &&
        /^[a-z_][a-z0-9_-]{0,30}$/.test(service.user) &&
        /^[a-z_][a-z0-9_-]{0,30}$/.test(service.group) &&
        service.user !== "root" &&
        service.group !== "root",
    );
    requireCondition(Array.isArray(service.command) && service.command.length > 0);
    requireCondition(
      service.credentials &&
        typeof service.credentials === "object" &&
        !Array.isArray(service.credentials) &&
        Object.entries(service.credentials).every(([k, v]) => ID.test(k) && typeof v === "string" && ID.test(v)),
    );
    for (const [cred, source] of Object.entries<string>(service.externalCredentials ?? {})) {
      requireCondition(ID.test(cred) && typeof source === "string" && isAbsolute(source) && !source.split("/").includes(".."));
    }
  }
  if ("profile" in value) {
    requireCondition(value.profile === "existing-native-linux-x86_64-systemd255" && "nativeRpc" in value && "proverUrl" in value);
  }
  requireCondition(
    value.commands &&
      typeof value.commands === "object" &&
      Object.keys(value.commands).sort().join(",") === "controllerReadiness,preflight,reconcile",
  );
  requireCondition(
    value.operator &&
      typeof value.operator === "object" &&
      Object.keys(value.operator).sort().join(",") === "credentialFile,url" &&
      /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value.operator.url),
  );
  requireCondition(typeof value.publicOrigin === "string" && value.publicOrigin.startsWith("https://"));
  requireCondition(
    value.tls &&
      typeof value.tls === "object" &&
      Object.keys(value.tls).sort().join(",") === "caFile,certificateFile,listenAddress,listenPort,privateKeyFile" &&
      (value.tls.listenAddress === "127.0.0.1" || value.tls.listenAddress === "0.0.0.0") &&
      typeof value.tls.listenPort === "number" &&
      Number.isInteger(value.tls.listenPort) &&
      value.tls.listenPort >= 1 &&
      value.tls.listenPort <= 65535,
  );
  value._file = resolve(path);
  return value;
}

export function paths(cfg: Record<string, any>): {
  lock: string;
  latch: string;
  receipt: string;
  checkpoints: string;
  subsLock: string;
  subsLatch: string;
} {
  const base = String(cfg.baseDirectory);
  return {
    lock: join(base, "lifecycle", "maintenance.lock"),
    latch: join(base, "lifecycle", "maintenance.json"),
    receipt: join(base, "lifecycle", "installed.json"),
    checkpoints: join(base, "checkpoints"),
    subsLock: join(base, "lifecycle", "subs.lock"),
    subsLatch: join(base, "lifecycle", "subs-maintenance.json"),
  };
}

export function expand(cfg: Record<string, any>, release: string, args: string[]): string[] {
  const replacements: Record<string, string> = {
    "${STORE_CONFIG}": cfg.storeConfig,
    "${RUNNER_CONFIG}": cfg.runnerConfig,
    "${INSTALLATION_CONFIG}": cfg._file,
    "${RELEASE}": release,
  };
  const result = args.map(a =>
    typeof a === "string" && a.startsWith("${RELEASE}/")
      ? join(release, a.slice("${RELEASE}/".length))
      : replacements[a] ?? a,
  );
  requireCondition(result.length > 0 && result.every(a => typeof a === "string" && !a.includes("\0") && a.length <= 4096));
  if (!result[0]!.startsWith("/")) {
    requireCondition(!result[0]!.split("/").includes(".."));
    result[0] = join(release, result[0]!);
  }
  return result;
}
