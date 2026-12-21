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
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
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

interface CommandOptions {
  input?: Buffer;
  maximum?: number;
  timeout?: number;
  cwd?: string;
  /** Only offline installer commands may retain this open flock description. */
  updater?: number | undefined;
  serviceInput?: number;
  /** Interpret only documented exits for this command. Never expose child output or status in refusal details. */
  exitRefusals?: ReadonlyMap<number, string>;
}

export const commandOps = {
  run(
    args: string[],
    options: CommandOptions = {},
  ): Buffer {
    const { input, maximum = 4 * 1024 * 1024, timeout = 30, cwd } = options;
    requireCondition(
      Array.isArray(args) &&
        args.length > 0 &&
        args.every(a => typeof a === "string" && !a.includes("\0") && a.length <= 4096),
    );
    // A file-size resource limit is inherited by SQLite and snapshot writers.
    // Limit only the response pipe, including when this command is nested.
    requireCondition(Number.isSafeInteger(maximum) && maximum > 0);
    const { updater } = options;
    requireCondition(options.serviceInput === undefined || (input === undefined && updater === undefined));
    const stdin = options.serviceInput ?? (input !== undefined ? "pipe" : "ignore");
    const proc = spawnSync(args[0]!, args.slice(1), {
      input,
      stdio: updater === undefined ? [stdin, "pipe", "ignore"] : [stdin, "pipe", "ignore", updater],
      maxBuffer: maximum,
      timeout: timeout * 1000,
      cwd,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    if ((proc.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS")
      throw new Refused("oversize-response");
    if (proc.error || proc.signal) throw new Refused("command-unavailable");
    if (proc.status !== 0)
      throw new Refused((proc.status === null ? undefined : options.exitRefusals?.get(proc.status)) ?? "command-refused");
    requireCondition(Buffer.isBuffer(proc.stdout) && proc.stdout.length <= maximum, "oversize-response");
    return proc.stdout;
  },
};

export function command(
  args: string[],
  options: CommandOptions = {},
): Buffer {
  return commandOps.run(args, options);
}

// A replacement can spend five minutes fetching a snapshot, wait for
// both service controls and wait for readiness before ordinary inspection.
export const secretUnitSeconds = 35;
export const restoreSeconds = 300;
export const offlineWorkerSeconds = 300 + 2 * 40 + 120 + restoreSeconds;
export const reapSeconds = 15;
export const reconcileSeconds = secretUnitSeconds + offlineWorkerSeconds + reapSeconds + 35;

export function claimUpdater(cfg: Record<string, any>, fd: number): number {
  const dir = dirname(paths(cfg).lock);
  try {
    const held = fstatSync(fd), named = lstatSync(join(dir, "updater.lock")), parent = lstatSync(dir);
    requireCondition(parent.isDirectory() && parent.uid === 0 && (parent.mode & 0o022) === 0 &&
      held.isFile() && held.nlink === 1 && held.dev === named.dev && held.ino === named.ino &&
      (held.mode & 0o077) === 0 && held.uid === 0 && process.geteuid?.() === 0, "unsafe-updater-lock");
  } catch { throw new Refused("unsafe-updater-lock"); }
  const result = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
    stdio: ["ignore", "ignore", "ignore", fd], timeout: 5_000,
  });
  requireCondition(result.status === 0 && !result.error, "installation-update-busy");
  return fd;
}

function workerUnit(cfg: Record<string, any>): string {
  requireCondition(typeof cfg.installation === "string" && ID.test(cfg.installation));
  return "subspace-" + cfg.installation + "-offline.service";
}

/** Failure cleanup runs while this installer still owns updater.lock.
 * A wrapper can die while the transient worker is still running. */
export function stopOfflineWorker(cfg: Record<string, any>): void {
  try { command(["/usr/bin/systemctl", "stop", workerUnit(cfg)], { timeout: reapSeconds }); }
  catch { /* An inactive unit may already have been collected. Keep the failure latch. */ }
}

/** Keep a single service cgroup even if the initiating SSH session, the
 * wrapper, or main.ts dies first. Offline commands consume no standard input.
 * --pipe passes the locked open description to the service as descriptor 0.
 * A new installer cannot acquire updater.lock while this worker is live. */
export function offlineWorker(cfg: Record<string, any>, args: string[], cwd: string, updater: number,
    seconds = offlineWorkerSeconds): Buffer {
  requireCondition(args.length > 0 && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= offlineWorkerSeconds);
  return command(["/usr/bin/systemd-run", "--quiet", "--no-ask-password", "--wait", "--collect", "--pipe",
    "--unit=" + workerUnit(cfg), "--service-type=exec",
    "--property=KillMode=control-group", "--property=KillSignal=SIGKILL", "--property=UMask=0077",
    "--property=RuntimeMaxSec=" + seconds + "s", "--property=TimeoutStopSec=5s",
    "--working-directory=" + cwd, "--expand-environment=no", "--", ...args],
    { serviceInput: claimUpdater(cfg, updater), timeout: seconds + reapSeconds });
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
  const optionalFields = new Set(["profile", "nativeRpc"]);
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
    requireCondition(value.profile === "existing-native-linux-x86_64-systemd255" && "nativeRpc" in value);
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
