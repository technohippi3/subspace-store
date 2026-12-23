import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(new URL("../..", import.meta.url).pathname);
const runRoot = join(root, "regtest", ".run");
const ports = { subs: 18946, spaced: 18944, spacedProxy: 18945, certrelay: 18950 };
const operatorWallet = "wallet_99";
const fail = (message: string): never => { throw Error(message); };
function pidFile(dir: string) { return join(dir, "pids", "subs.pid"); }
function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(")").at(-1)!.trim().split(/\s+/)[0] !== "Z"; }
  catch { return false; }
}
function currentPid(dir: string): number | null {
  const file = pidFile(dir);
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, "utf8"));
  return Number.isSafeInteger(pid) && pid > 0 && alive(pid) ? pid : null;
}
function cookie(dir: string): string {
  const base = join(dir, "spaced");
  const walk = function* (path: string): Generator<string> {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const next = join(path, entry.name);
      if (entry.isDirectory()) yield* walk(next);
      else if (entry.isFile() && entry.name === ".cookie") yield next;
    }
  };
  if (!existsSync(base)) fail("spaced cookie not written yet");
  const found = [...walk(base)].sort();
  if (!found.length) fail("spaced cookie not written yet");
  return found[0]!;
}
async function waitStatus(): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${ports.subs}/status`, { signal: AbortSignal.timeout(10_000), redirect: "error" });
      if (response.ok) return;
    } catch { /* wait */ }
    await new Promise(done => setTimeout(done, 500));
  }
  fail("subs not ready");
}
function stop(dir: string): void {
  const pid = currentPid(dir);
  if (pid === null) return;
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && alive(pid)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  if (alive(pid)) {
    process.kill(pid, "SIGKILL");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  try { unlinkSync(pidFile(dir)); } catch { /* already absent */ }
}
function recordedProcess(dir: string): { argv: string[]; env: Record<string, string> } | null {
  const file = join(dir, "subs-process.json");
  if (!existsSync(file)) return null;
  const value = JSON.parse(readFileSync(file, "utf8")) as { argv?: unknown; env?: unknown };
  if (!Array.isArray(value.argv) || value.argv.some(part => typeof part !== "string")) return null;
  const env = value.env && typeof value.env === "object" && !Array.isArray(value.env) ? Object.fromEntries(Object.entries(value.env).filter(([,v]) => typeof v === "string")) as Record<string, string> : {};
  return { argv: value.argv as string[], env };
}

async function start(dir: string, explicitBinary?: string, explicitRelay?: string): Promise<void> {
  if (currentPid(dir) !== null) return;
  mkdirSync(join(dir, "logs"), { recursive: true });
  mkdirSync(join(dir, "pids"), { recursive: true });
  const recorded = explicitBinary === undefined && explicitRelay === undefined ? recordedProcess(dir) : null;
  const binary = explicitBinary ?? process.env.SUBSPACE_SUBS_BIN ?? recorded?.argv[0] ?? join(root, "regtest", ".cache", "bin", "subs");
  if (!existsSync(binary) || !statSync(binary).isFile()) fail("subs binary unavailable");
  const relay = explicitRelay ? ["--fabric-seed", explicitRelay] : process.env.SUBSPACE_RELAY === "1" ? ["--fabric-seed", `http://127.0.0.1:${ports.certrelay}`] : [];
  const args = recorded ? recorded.argv.slice(1) : ["--port", String(ports.subs), "--data-dir", join(dir, "subs"), "--wallet", operatorWallet,
    "--rpc-url", `http://127.0.0.1:${ports.spacedProxy}`, "--rpc-cookie", cookie(dir), ...relay];
  const log = openSync(join(dir, "logs", "subs.log"), "a");
  const child = spawn(binary, args, {
      detached: true, stdio: ["ignore", log, log], env: { ...process.env, ...recorded?.env, RUST_LOG: recorded?.env.RUST_LOG ?? "info,subsd=info,subs_core=info" } });
  child.unref();
  writeFileSync(pidFile(dir), String(child.pid), { mode: 0o600 });
  appendFileSync(join(dir, "logs", "subs-control.events"), `${new Date().toISOString()} start ${child.pid}\n`, { mode: 0o600 });
  await waitStatus();
}
async function main(): Promise<number> {
  const args = process.argv.slice(2);
  let operation: string, dir: string, rest: string[];
  if (args[0] === "stop-subs" || args[0] === "start-subs") {
    operation = args[0] === "stop-subs" ? "stop" : "start";
    dir = join(runRoot, args[1] ?? "default");
    rest = args.slice(2);
  } else if (args[0] && (args[1] === "stop" || args[1] === "start")) {
    dir = resolve(args[0]);
    operation = args[1];
    rest = args.slice(2);
  } else return 2;
  if (rest.length > 2) return 2;
  if (operation === "stop") stop(dir);
  else await start(dir, rest[0], rest[1]);
  return 0;
}
main().then(code => { process.exitCode = code; }, error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
