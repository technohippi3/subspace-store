import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, type BinaryLike } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { verifiedSystemdCredential } from "./systemd-credential.ts";

export const MAX_PAGE = 8192;
export const MAX_OBJECT = 1024 * 1024;
export const MAX_PLAIN = MAX_OBJECT - 35;
export const MAX_RECORD = 16 * 1024 * 1024;
export const MAX_LOCAL_MESSAGE = 24 * 1024 * 1024;

export const sha = (data: BinaryLike): string => createHash("sha256").update(data).digest("hex");

export class Refused extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export function require(value: unknown, code = "invalid-request"): asserts value {
  if (!value) throw new Refused(code);
}

export function exact(value: unknown, keys: string): asserts value is Record<string, any> {
  require(
    value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).sort().join() === keys.split(" ").sort().join(),
  );
}

export function integer(value: unknown, min = 0, max = 1_000_000): number {
  require(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max);
  return value;
}

export function digest(value: unknown): string {
  require(typeof value === "string" && /^[0-9a-f]{64}$/.test(value));
  return value;
}

function checkPath(value: unknown): asserts value is string {
  require(typeof value === "string" && isAbsolute(value) && !value.includes("\0") && value.length <= 4096);
}

export function protectedFile(name: unknown, maximum: number, secret = true): Buffer {
  checkPath(name);
  const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    const euid = process.geteuid?.() ?? -1;
    require(
      info.isFile() &&
        info.nlink === 1 &&
        info.size <= maximum &&
        (euid === 0 || info.uid === 0 || info.uid === euid) &&
        ((info.mode & (secret ? 0o077 : 0o022)) === 0 || (secret && verifiedSystemdCredential(name, info))),
      "unsafe-credential-file",
    );
    const data = Buffer.alloc(maximum + 1);
    let length = 0;
    while (length < data.length) {
      const n = readSync(fd, data, length, data.length - length, null);
      if (!n) break;
      length += n;
    }
    require(length <= maximum, "oversize-file");
    return data.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

export interface RecoveryClientConfig {
  version: 1;
  installation: string;
  host: string;
  port: number;
  user: string;
  knownHostsFile: string;
  identityFile: string;
  encryptionKeyFile: string;
  connectTimeoutSeconds: number;
  operationTimeoutSeconds: number;
}

export type SshExecute = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions,
) => Pick<SpawnSyncReturns<Buffer | string>, "status" | "stdout" | "stderr"> & { error?: Error };

export function configuration(value: unknown): RecoveryClientConfig {
  exact(
    value,
    "version installation host port user knownHostsFile identityFile encryptionKeyFile connectTimeoutSeconds operationTimeoutSeconds",
  );
  require(value.version === 1 && typeof value.installation === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(value.installation));
  require(typeof value.host === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,252}$/.test(value.host));
  require(typeof value.user === "string" && /^[a-z_][a-z0-9_-]{0,31}$/.test(value.user));
  integer(value.port, 1, 65535);
  integer(value.connectTimeoutSeconds, 1, 30);
  integer(value.operationTimeoutSeconds, 1, 300);
  for (const key of ["knownHostsFile", "identityFile", "encryptionKeyFile"] as const) {
    checkPath(value[key]);
  }
  return value as RecoveryClientConfig;
}

export class RecoveryClient {
  readonly config: RecoveryClientConfig;
  execute: SshExecute;
  readonly key: Buffer;

  constructor(config: unknown, execute: SshExecute = spawnSync as SshExecute) {
    this.config = configuration(config);
    this.execute = execute;
    this.key = protectedFile(this.config.encryptionKeyFile, 32);
    require(this.key.length === 32, "invalid-encryption-key");
    protectedFile(this.config.identityFile, 16384);
    protectedFile(this.config.knownHostsFile, 1024 * 1024, false);
  }

  request(request: Record<string, unknown>): Record<string, any> {
    const config = this.config;
    const bytes = Buffer.from(JSON.stringify({ version: 1, ...request }));
    require(bytes.length <= 4 * MAX_OBJECT, "oversize-request");
    const args = [
      "-F",
      "/dev/null",
      "-T",
      "-oBatchMode=yes",
      "-oIdentitiesOnly=yes",
      "-oIdentityAgent=none",
      "-oStrictHostKeyChecking=yes",
      "-oUpdateHostKeys=no",
      "-oGlobalKnownHostsFile=/dev/null",
      "-oUserKnownHostsFile=" + config.knownHostsFile,
      "-oConnectTimeout=" + config.connectTimeoutSeconds,
      "-oServerAliveInterval=5",
      "-oServerAliveCountMax=2",
      "-p",
      String(config.port),
      "-i",
      config.identityFile,
      config.user + "@" + config.host,
    ];
    const child = this.execute("/usr/bin/ssh", args, {
      input: bytes,
      timeout: config.operationTimeoutSeconds * 1000,
      maxBuffer: 12 * MAX_OBJECT,
      windowsHide: true,
      env: { PATH: "/usr/bin:/bin", LANG: "C" },
    });
    require(!child.error, "transport-unavailable");
    if (
      child.status !== 0 &&
      /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/.test(child.stderr?.toString() ?? "")
    ) {
      throw new Refused("host-key-rejected");
    }
    let result: Record<string, any>;
    try {
      result = JSON.parse(child.stdout.toString()) as Record<string, any>;
    } catch {
      throw new Refused("transport-unavailable");
    }
    require(result !== null && typeof result === "object" && typeof result.ok === "boolean", "invalid-remote-response");
    if (!result.ok) {
      throw new Refused(typeof result.code === "string" && /^[a-z-]{1,64}$/.test(result.code) ? result.code : "remote-refused");
    }
    require(child.status === 0, "transport-unavailable");
    require(result.installation === config.installation, "installation-mismatch");
    return result;
  }

  aad(context: string): Buffer {
    return Buffer.from("subspace-recovery-v1\n" + this.config.installation + "\n" + context);
  }

  encrypt(data: Buffer, context: string): Buffer {
    require(data.length <= MAX_PLAIN, "oversize-object");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(this.aad(context));
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([Buffer.from("SSREC1\0"), nonce, cipher.getAuthTag(), encrypted]);
  }

  decrypt(data: Buffer, context: string): Buffer {
    require(
      data.length >= 35 && data.length <= MAX_OBJECT && data.subarray(0, 7).equals(Buffer.from("SSREC1\0")),
      "invalid-envelope",
    );
    try {
      const cipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(7, 19));
      cipher.setAAD(this.aad(context));
      cipher.setAuthTag(data.subarray(19, 35));
      return Buffer.concat([cipher.update(data.subarray(35)), cipher.final()]);
    } catch {
      throw new Refused("authentication-failed");
    }
  }

  probe(): Record<string, any> {
    const result = this.request({ op: "probe" });
    require(result.installation === this.config.installation && result.protocol === 1, "installation-mismatch");
    return result;
  }
}

export function base64(value: unknown, maximum = MAX_OBJECT): Buffer {
  require(typeof value === "string" && value.length <= 4 * Math.ceil(maximum / 3));
  const data = Buffer.from(value, "base64");
  require(data.length <= maximum && data.toString("base64") === value);
  return data;
}
