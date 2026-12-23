/** Fresh bounded credential copies for the offline maintenance process only. */
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { readJsonFile, require } from "./service-launch.ts";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeAll(fd: number, bytes: Buffer | string): void {
  const data = typeof bytes === "string" ? Buffer.from(bytes) : bytes;
  let offset = 0;
  while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset, null);
}

function copyCookie(source: string, target: string): void {
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    const bytes = Buffer.alloc(4097);
    let count = 0;
    while (count < bytes.length) {
      const amount = readSync(fd, bytes, count, bytes.length - count, null);
      if (amount === 0) break;
      count += amount;
    }
    require(info.isFile() && info.nlink === 1 && count > 0 && count <= 4096 && (info.mode & 0o077) === 0);
    const output = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      writeAll(output, bytes.subarray(0, count));
      fsyncSync(output);
    } finally { closeSync(output); }
    chmodSync(target, 0o600);
  } finally { closeSync(fd); }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, stable((value as Record<string, unknown>)[key])]));
  }
  return value;
}

function atomicJson(path: string, value: unknown): void {
  const temporary = join(dirname(path), `.pending-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeAll(fd, JSON.stringify(stable(value)) + "\n");
    fsyncSync(fd);
    closeSync(fd);
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally {
    try { unlinkSync(temporary); } catch { /* already renamed */ }
  }
}

export type MaintenanceView = {
  readonly storeFile: string;
  readonly runnerFile: string;
  readonly close: () => void;
};

export function maintenanceView(config: Record<string, unknown>, release: string): MaintenanceView {
  require(process.geteuid?.() === 0);
  const runtime: unknown = readJsonFile(config.storeConfig as string);
  const runner: unknown = readJsonFile(config.runnerConfig as string);
  require(object(runtime) && object(runner) && object(config.nativeRpc) && object(runtime.recoveryBackend) && object(runner.recovery_backend));
  const root = config.runtimeDirectory as string;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const directory = mkdtempSync(join(root, "maintenance-"));
  try {
    for (const name of ["core", "spaced"] as const) {
      const rpc: unknown = (config.nativeRpc as Record<string, unknown>)[name];
      require(object(rpc) && typeof rpc.cookiePath === "string");
      copyCookie(rpc.cookiePath, join(directory, `${name}.cookie`));
    }
    const runtimeRecord = runtime as Record<string, any>;
    const runnerRecord = runner as Record<string, any>;
    runtimeRecord.core.cookiePath = join(directory, "core.cookie");
    runnerRecord.bitcoind.cookie_file = join(directory, "core.cookie");
    runnerRecord.spaced.cookie_file = join(directory, "spaced.cookie");
    if (object(runtimeRecord.certificateExport) && object(runtimeRecord.certificateExport.spaced)) runtimeRecord.certificateExport.spaced.cookiePath = join(directory, "spaced.cookie");
    const secrets: unknown = readJsonFile(config.secretsConfig as string);
    require(object(secrets) && typeof secrets.outputRoot === "string");
    const role = join(secrets.outputRoot, "maintenance");
    runtimeRecord.credentials = { operator: join(role, "operator-token"), subs: join(role, "registry-token") };
    runnerRecord.store.operator_token_file = join(role, "operator-token");
    if (runnerRecord.prover) runnerRecord.prover.token_file = join(role, "prover-token");
    const recovery: unknown = readJsonFile(config.recoveryConfig as string);
    require(object(recovery));
    const recoveryRecord = recovery as Record<string, unknown>;
    recoveryRecord.identityFile = join(role, "recovery-ssh-key");
    recoveryRecord.encryptionKeyFile = join(role, "recovery-key");
    const recoveryFile = join(directory, "recovery.json");
    atomicJson(recoveryFile, recoveryRecord);
    const backend = { version: 1, node: join(release, "bin/node"), client: join(release, "client/client.ts"), config: recoveryFile };
    runtimeRecord.recoveryBackend = backend;
    runnerRecord.recovery_backend = backend;
    const storeFile = join(directory, "store.json");
    const runnerFile = join(directory, "runner.json");
    atomicJson(storeFile, runtimeRecord);
    atomicJson(runnerFile, runnerRecord);
    return { storeFile, runnerFile, close: () => rmSync(directory, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
