/** Start pinned loopback subs and install only its per-start registry binding. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, constants, fsyncSync, lstatSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { protectedFile } from "./fetch-secrets.ts";
import { acquire, installationConfig, lifecyclePaths, readJsonFile, require } from "./service-launch.ts";

type RunnerConfig = {
  readonly controller: { readonly operator_wallet: string };
  readonly spaced: { readonly url: string };
  readonly relay: { readonly url: string };
  readonly subs: { readonly url: string; readonly data_dir: string };
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function runnerConfig(path: string): RunnerConfig {
  const value: unknown = readJsonFile(path);
  require(object(value) && object(value.controller) && typeof value.controller.operator_wallet === "string" &&
    object(value.spaced) && typeof value.spaced.url === "string" && object(value.relay) && typeof value.relay.url === "string" &&
    object(value.subs) && typeof value.subs.url === "string" && typeof value.subs.data_dir === "string");
  return value as RunnerConfig;
}

function flock(fd: number, argument: string): void {
  const result = spawnSync("/usr/bin/flock", [argument, "--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", fd], timeout: 5000 });
  require(!result.error && result.status === 0);
}

function fsyncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function prepareConfig(storeConfig: string, dataDirectory: string, credentialDirectory: string): void {
  const token = protectedFile(join(credentialDirectory, "registry-token"), 256);
  require(token.length >= 32 && token.length <= 256);
  const runtime: unknown = readJsonFile(storeConfig);
  require(object(runtime) && object(runtime.listen) && Number.isInteger(runtime.listen.subs));
  const endpoint = "http://127.0.0.1:" + String(runtime.listen.subs);
  const file = join(dataDirectory, "config.db");
  const named = lstatSync(file, { throwIfNoEntry: false });
  require(!named?.isSymbolicLink() && (!named || named.isFile() && named.nlink === 1));
  if (!named) closeSync(openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
  const database = new DatabaseSync(file);
  try {
    const tables = database.prepare("select name from sqlite_master where type='table'").all().map(row => String(row.name));
    require(tables.length === 0 || tables.length === 1 && tables[0] === "config");
    if (tables.length === 1) {
      const columns = database.prepare("pragma table_info(config)").all().map(row => [String(row.name), String(row.type), Number(row.notnull), Number(row.pk)]);
      require(JSON.stringify(columns) === JSON.stringify([["key", "TEXT", 0, 1], ["value", "TEXT", 1, 0]]));
    }
    database.exec("pragma synchronous=full");
    database.exec("begin immediate");
    database.exec("create table if not exists config(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    // Existing jobs require reconciliation with the old controller. Never
    // erase job ownership or start a second submitter during an upgrade.
    require(!database.prepare("select 1 from config where key glob 'job:*' limit 1").get());
    database.exec("delete from config where key in ('prover_endpoint','prover_auth_token')");
    const insert = database.prepare("insert or replace into config values(?,?)");
    for (const [name, data] of Object.entries({
      registry_endpoint: endpoint,
      registry_auth_token: new TextDecoder("utf-8", { fatal: true }).decode(token).trim(),
      registry_auto_sync: "0",
    })) insert.run(name, data);
    database.exec("commit");
  } finally {
    database.close();
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  fsyncDirectory(dataDirectory);
}

async function configured(storeConfig: string, url: string): Promise<void> {
  const runtime: unknown = readJsonFile(storeConfig);
  require(object(runtime) && object(runtime.listen) && Number.isInteger(runtime.listen.subs));
  const endpoint = "http://127.0.0.1:" + String(runtime.listen.subs);
  const response = await fetch(url + "/config", { redirect: "manual", signal: AbortSignal.timeout(3000) });
  require(response.status === 200);
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  require(reader !== undefined);
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.length;
    require(size <= 65536);
    chunks.push(Buffer.from(part.value));
  }
  const raw = Buffer.concat(chunks);
  require(raw.length <= 65536);
  const result: unknown = JSON.parse(raw.toString("utf8"));
  require(object(result) && result.registry_auth_token_set === true && result.registry_endpoint === endpoint && result.registry_auto_sync === false &&
    result.prover_endpoint === null && result.prover_auth_token_set === false);
}

async function stopChild(child: ChildProcess, exitResult: Promise<unknown>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = exitResult;
  child.kill("SIGTERM");
  const done = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>(resolveDone => setTimeout(() => resolveDone(false), 5000)),
  ]);
  if (!done) child.kill("SIGKILL");
  await exited;
}

function installSignals(child: ChildProcess): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  });
}

async function main(): Promise<void> {
  let phase = "configuration";
  let child: ChildProcess | undefined;
  let exitResult: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  const fds: number[] = [];
  try {
    const args = process.argv.slice(2);
    require(args.length === 2 && args[0] === "--config" && typeof args[1] === "string");
    const config = installationConfig(args[1]!);
    const state = lifecyclePaths(config);
    phase = "maintenance locks";
    fds.push(acquire(state.lock, state.latch), acquire(state.subsLock, state.subsLatch));
    phase = "runner configuration";
    const runner = runnerConfig(config.runnerConfig);
    const release = realpathSync(config.currentPath);
    const credentialDirectory = process.env.CREDENTIALS_DIRECTORY;
    require(typeof credentialDirectory === "string" && credentialDirectory.startsWith("/"));
    phase = "writer lock";
    const dataLock = openSync(join(runner.subs.data_dir, "writer.lock"), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    fds.push(dataLock);
    flock(dataLock, "--exclusive");
    phase = "registry configuration";
    prepareConfig(config.storeConfig, runner.subs.data_dir, credentialDirectory);
    phase = "native launch";
    const subsUrl = new URL(runner.subs.url);
    const port = subsUrl.port || (subsUrl.protocol === "http:" ? "80" : subsUrl.protocol === "https:" ? "443" : "");
    require(port !== "");
    const argumentsList = [join(release, "bin/subs"), "--port", port, "--data-dir", runner.subs.data_dir,
      "--wallet", runner.controller.operator_wallet, "--rpc-url", runner.spaced.url,
      "--rpc-cookie", join(credentialDirectory, "spaced-cookie"), "--fabric-seed", runner.relay.url];
    child = spawn(argumentsList[0]!, argumentsList.slice(1), { stdio: ["ignore", "ignore", "ignore", ...fds] });
    exitResult = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolveOutcome =>
      child!.once("exit", (code, signal) => resolveOutcome({ code, signal })));
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      child!.once("error", rejectSpawn);
      child!.once("spawn", () => resolveSpawn());
    });
    installSignals(child);
    phase = "registry readback";
    const deadline = Date.now() + 30000;
    for (;;) {
      require(child.exitCode === null && child.signalCode === null);
      try {
        await configured(config.storeConfig, runner.subs.url);
        break;
      } catch (error) {
        require(Date.now() < deadline);
        await new Promise(resolveWait => setTimeout(resolveWait, 100));
      }
    }
    const outcome = await exitResult;
    process.exitCode = outcome.code ?? 75;
  } catch {
    // Keep credential values, native output and command arguments private.
    process.stderr.write(`subs startup refused during ${phase}\n`);
    if (child && exitResult) await stopChild(child, exitResult);
    process.exitCode = 75;
  } finally {
    for (const fd of fds.splice(0)) try { closeSync(fd); } catch { /* already closed */ }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
