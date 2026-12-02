/** Lifetime fencing and supervised startup for shipped native services. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;
const ROLES = ["store", "subs", "proxy"] as const;

type Role = typeof ROLES[number];

type ServiceConfig = {
  readonly user: string;
  readonly group: string;
  readonly command: string[];
  readonly credentials: Record<string, string>;
  readonly externalCredentials?: Record<string, string>;
};

type InstallationConfig = {
  readonly version: 1;
  readonly installation: string;
  readonly baseDirectory: string;
  readonly releaseDirectory: string;
  readonly currentPath: string;
  readonly runtimeDirectory: string;
  readonly trustKey: string;
  readonly storeConfig: string;
  readonly runnerConfig: string;
  readonly secretsConfig: string;
  readonly recoveryConfig: string;
  readonly walletBackupDirectory: string;
  readonly network: "regtest" | "mainnet";
  readonly minimumFreeBytes: number;
  readonly services: Record<Role, ServiceConfig>;
  readonly commands: Record<string, unknown>;
  readonly operator: { readonly url: string; readonly credentialFile: unknown };
  readonly publicOrigin: string;
  readonly tls: {
    readonly certificateFile: string;
    readonly privateKeyFile: string;
    readonly caFile: string;
    readonly listenPort: number;
    readonly listenAddress: "127.0.0.1" | "0.0.0.0";
  };
  readonly profile?: string;
  readonly nativeRpc?: unknown;
  readonly proverUrl?: unknown;
  _file: string;
};

export function require(condition: boolean, _code?: string): asserts condition {
  if (!condition) throw Error("refused");
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every(key => Object.hasOwn(value, key)) && keys.every(key => required.includes(key) || optional.includes(key));
}

export function readJsonText(path: string, maximum = 65536): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    const owner = process.geteuid ? process.geteuid() : 0;
    require(info.isFile() && info.nlink === 1 && info.size <= maximum && (info.uid === 0 || info.uid === owner) &&
      (info.mode & 0o022) === 0);
    const bytes = Buffer.alloc(maximum + 1);
    let count = 0;
    while (count < bytes.length) {
      const amount = readSync(fd, bytes, count, bytes.length - count, null);
      if (amount === 0) break;
      count += amount;
    }
    require(count <= maximum);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count));
  } finally {
    closeSync(fd);
  }
}

export function readJsonFile(path: string, maximum = 65536): unknown {
  return JSON.parse(readJsonText(path, maximum)) as unknown;
}

function safeAbsolute(value: unknown): value is string {
  return typeof value === "string" && /^\/[a-zA-Z0-9_./-]{1,4095}$/.test(value) && !value.split("/").includes("..");
}

function externalCredentialPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !value.split("/").includes("..");
}

export function installationConfig(path: string): InstallationConfig {
  const value: unknown = readJsonFile(path);
  const required = ["version", "installation", "baseDirectory", "releaseDirectory", "currentPath", "runtimeDirectory",
    "trustKey", "storeConfig", "runnerConfig", "secretsConfig", "recoveryConfig", "walletBackupDirectory", "network",
    "minimumFreeBytes", "services", "commands", "operator", "publicOrigin", "tls"];
  require(object(value) && hasExactKeys(value, required, ["profile", "nativeRpc", "proverUrl"]) && value.version === 1);
  require(typeof value.installation === "string" && ID.test(value.installation));
  require(value.network === "regtest" || value.network === "mainnet");
  for (const name of ["baseDirectory", "releaseDirectory", "currentPath", "runtimeDirectory", "trustKey", "storeConfig",
    "runnerConfig", "secretsConfig", "recoveryConfig", "walletBackupDirectory"]) require(safeAbsolute(value[name]));
  require(Number.isInteger(value.minimumFreeBytes) && (value.minimumFreeBytes as number) >= 0);
  require(object(value.services) && hasExactKeys(value.services, [...ROLES]));
  for (const role of ROLES) {
    const service: unknown = value.services[role];
    require(object(service) && hasExactKeys(service, ["user", "group", "command", "credentials"], ["externalCredentials"]));
    require(typeof service.user === "string" && /^[a-z_][a-z0-9_-]{0,30}$/.test(service.user) && service.user !== "root");
    require(typeof service.group === "string" && /^[a-z_][a-z0-9_-]{0,30}$/.test(service.group) && service.group !== "root");
    require(Array.isArray(service.command) && service.command.length > 0 && service.command.every(item => typeof item === "string"));
    require(object(service.credentials) && Object.entries(service.credentials).every(([credential, output]) =>
      ID.test(credential) && typeof output === "string" && ID.test(output)));
    if (Object.hasOwn(service, "externalCredentials")) {
      require(object(service.externalCredentials) && Object.entries(service.externalCredentials).every(([credential, source]) =>
        ID.test(credential) && externalCredentialPath(source)));
    }
  }
  if (Object.hasOwn(value, "profile")) {
    require(value.profile === "existing-native-linux-x86_64-systemd255" && Object.hasOwn(value, "nativeRpc") && Object.hasOwn(value, "proverUrl"));
  }
  require(object(value.commands) && hasExactKeys(value.commands, ["preflight", "reconcile", "controllerReadiness"]));
  require(object(value.operator) && hasExactKeys(value.operator, ["url", "credentialFile"]));
  require(typeof value.operator.url === "string" && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value.operator.url));
  require(typeof value.publicOrigin === "string" && value.publicOrigin.startsWith("https://"));
  require(object(value.tls) && hasExactKeys(value.tls, ["certificateFile", "privateKeyFile", "caFile", "listenPort", "listenAddress"]));
  require((value.tls.listenAddress === "127.0.0.1" || value.tls.listenAddress === "0.0.0.0") &&
    Number.isInteger(value.tls.listenPort) && (value.tls.listenPort as number) >= 1 && (value.tls.listenPort as number) <= 65535);
  const config = value as InstallationConfig;
  config._file = realpathSync(path);
  return config;
}

export function lifecyclePaths(config: InstallationConfig): { lock: string; latch: string; subsLock: string; subsLatch: string } {
  const lifecycle = join(config.baseDirectory, "lifecycle");
  return {
    lock: join(lifecycle, "maintenance.lock"),
    latch: join(lifecycle, "maintenance.json"),
    subsLock: join(lifecycle, "subs.lock"),
    subsLatch: join(lifecycle, "subs-maintenance.json"),
  };
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

export function acquire(path: string, latch: string): number {
  if (exists(latch)) throw Error("maintenance active");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    const owner = process.geteuid ? process.geteuid() : 0;
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o022) !== 0 || (info.uid !== 0 && info.uid !== owner)) {
      throw Error("invalid installation ownership file");
    }
    const child = spawnSync("/usr/bin/flock", ["--shared", "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
      timeout: 5000,
    });
    const named = lstatSync(path);
    if (child.error || child.status !== 0 || named.dev !== info.dev || named.ino !== info.ino || exists(latch)) {
      throw Error("installation maintenance is active");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function expand(config: InstallationConfig, release: string, argumentsList: string[]): string[] {
  const replacements: Record<string, string> = {
    "${STORE_CONFIG}": config.storeConfig,
    "${RUNNER_CONFIG}": config.runnerConfig,
    "${INSTALLATION_CONFIG}": config._file,
    "${RELEASE}": release,
  };
  const result = argumentsList.map(argument => argument.startsWith("${RELEASE}/") ?
    join(release, argument.slice("${RELEASE}/".length)) : replacements[argument] ?? argument);
  require(result.length > 0 && result.every(argument => typeof argument === "string" && !argument.includes("\0") && argument.length <= 4096));
  if (!result[0]!.startsWith("/")) {
    require(!result[0]!.split("/").includes(".."));
    result[0] = join(release, result[0]!);
  }
  return result;
}

async function spawnService(command: string[], release: string, environment: NodeJS.ProcessEnv, ownershipFds: number[]): Promise<ChildProcess> {
  const child = spawn(command[0]!, command.slice(1), {
    cwd: release,
    env: environment,
    stdio: ["inherit", "inherit", "inherit", ...ownershipFds],
  });
  return await new Promise((resolveChild, rejectChild) => {
    child.once("error", rejectChild);
    child.once("spawn", () => {
      child.removeListener("error", rejectChild);
      resolveChild(child);
    });
  });
}

async function waitForService(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"];
  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const signal of signals) {
    const forward = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    };
    listeners.set(signal, forward);
    process.on(signal, forward);
  }
  try {
    return await new Promise(resolveOutcome => {
      child.once("exit", (code, signal) => resolveOutcome({ code, signal }));
    });
  } finally {
    for (const [signal, listener] of listeners) process.removeListener(signal, listener);
  }
}

function closeAll(fds: number[]): void {
  for (const fd of fds.splice(0)) {
    try {
      closeSync(fd);
    } catch {
      // The process is already refusing or exiting; close errors cannot make startup safe.
    }
  }
}

function argumentsConfig(argv: string[]): { config: string; role: Role } {
  let config: string | undefined;
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--config") config = argv[++index];
    else if (argument.startsWith("--config=")) config = argument.slice("--config=".length);
    else positional.push(argument);
  }
  require(typeof config === "string" && config.length > 0 && positional.length === 1 && ROLES.includes(positional[0] as Role));
  return { config, role: positional[0] as Role };
}

async function main(): Promise<void> {
  const fds: number[] = [];
  try {
    const args = argumentsConfig(process.argv.slice(2));
    const config = installationConfig(args.config);
    const state = lifecyclePaths(config);
    if (args.role !== "subs" && exists(join(dirname(state.lock), "recovery.json"))) throw Error("attended recovery is active");
    fds.push(acquire(state.lock, state.latch));
    if (args.role === "subs") fds.push(acquire(state.subsLock, state.subsLatch));
    const release = realpathSync(config.currentPath);
    const command = expand(config, release, config.services[args.role].command);
    const child = await spawnService(command, release, {
      ...process.env,
      SUBSPACE_MAINTENANCE_LOCK: state.lock,
      SUBSPACE_MAINTENANCE_LATCH: state.latch,
    }, fds);
    closeAll(fds);
    const outcome = await waitForService(child);
    if (outcome.signal) {
      closeAll(fds);
      process.kill(process.pid, outcome.signal);
      return;
    }
    process.exitCode = outcome.code ?? 1;
  } catch {
    process.stderr.write("service start refused by installation lifecycle\n");
    process.exitCode = 75;
  } finally {
    closeAll(fds);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
