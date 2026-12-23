import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

type Outcome = {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
};

type Running = {
  readonly child: ChildProcess;
  readonly done: Promise<Outcome>;
};

function run(command: string, receipt: string): Running {
  const parts = command.split(" ");
  const child = spawn(parts[0]!, parts.slice(1), {
    env: {
      PATH: "/tmp/no-python-path",
      TMPDIR: "/tmp",
      HOME: "/tmp",
      FIXTURE_RECEIPT: receipt,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  return {
    child,
    done: new Promise(resolveOutcome => child.once("close", (code, signal) => resolveOutcome({ code, signal, stdout, stderr }))),
  };
}

async function waitForReceipt(path: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  throw Error("fixture service did not write its startup receipt");
}

function exclusive(lock: string): number | null {
  return spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", lock, process.execPath, "-e", ""], { encoding: "utf8" }).status;
}

function fixtureServiceSource(): string {
  return `import { readdirSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => process.exit(0));
const receipt = process.env.FIXTURE_RECEIPT;
if (receipt) {
  const descriptors = readdirSync("/proc/self/fd").map(fd => {
    try { return readlinkSync("/proc/self/fd/" + fd); } catch { return null; }
  }).filter(value => value !== null);
  writeFileSync(receipt + ".pending", JSON.stringify({
    role: process.argv[2],
    pid: process.pid,
    configArgument: process.argv[3],
    cwd: process.cwd(),
    maintenanceLock: process.env.SUBSPACE_MAINTENANCE_LOCK,
    maintenanceLatch: process.env.SUBSPACE_MAINTENANCE_LATCH,
    descriptors,
  }));
  renameSync(receipt + ".pending", receipt);
}
setInterval(() => undefined, 1000);
`;
}

test("O126: native service launcher fences fixture services until process exit", async () => {
  const repository = resolve(import.meta.dirname, "../../..");
  const tsRoot = join(repository, "ts");
  const fixtureId = process.env.SUBSPACE_LAUNCH_FIXTURE_ID ?? `direct-${process.pid}`;
  const artifact = join(tmpdir(), `launcher-fixture-${fixtureId}`);
  if (!existsSync(join(artifact, "installation.json"))) {
    const rendered = spawnSync(process.execPath, [join(tsRoot, "tools/render-launcher-fixture.ts"), fixtureId, artifact], { encoding: "utf8" });
    assert.equal(rendered.status, 0, rendered.stderr + rendered.stdout);
  }

  const installation = join(tmpdir(), `subspace-native-launcher-${fixtureId}`);
  const release = join(installation, "release");
  const current = join(installation, "current");
  const etc = join(installation, "etc");
  const lifecycle = join(installation, "base/lifecycle");
  const configPath = join(etc, "installation.json");
  const running: ChildProcess[] = [];
  const servicePids: number[] = [];
  try {
    rmSync(installation, { recursive: true, force: true });
    mkdirSync(join(release, "bin"), { recursive: true });
    mkdirSync(join(release, "native"), { recursive: true });
    mkdirSync(etc, { recursive: true });
    mkdirSync(lifecycle, { recursive: true });
    const node = join(release, "bin/node");
    copyFileSync(process.execPath, node);
    chmodSync(node, 0o755);
    const pinned = spawnSync(node, ["--version"], { encoding: "utf8" });
    assert.equal(pinned.status, 0, pinned.stderr);
    assert.equal(pinned.stdout.trim(), "v24.14.0");
    copyFileSync(join(repository, "deploy/native/service-launch.ts"), join(release, "native/service-launch.ts"));
    copyFileSync(join(repository, "deploy/native/fetch-secrets.ts"), join(release, "native/fetch-secrets.ts"));
    copyFileSync(join(repository, "deploy/native/package.json"), join(release, "native/package.json"));
    writeFileSync(join(release, "fixture-service.mjs"), fixtureServiceSource(), { mode: 0o644 });
    symlinkSync(release, current, "dir");
    copyFileSync(join(artifact, "installation.json"), configPath);
    chmodSync(configPath, 0o644);
    writeFileSync(join(lifecycle, "maintenance.lock"), "", { mode: 0o644 });
    writeFileSync(join(lifecycle, "subs.lock"), "", { mode: 0o644 });

    const commands = Object.fromEntries(["store", "proxy", "subs"].map(role => {
      const unit = readFileSync(join(artifact, "units", `subspace-fixture-${role}.service`), "utf8");
      const command = /^ExecStart=(.+)$/m.exec(unit)?.[1];
      assert.ok(command);
      assert.equal(command, `${current}/bin/node ${current}/native/service-launch.ts --config ${configPath} ${role}`);
      console.log(`O126 rendered ${role} command: ${command}`);
      return [role, command];
    })) as Record<"store" | "proxy" | "subs", string>;

    const fetchCommand = /^ExecStart=(.+)$/m.exec(readFileSync(join(artifact, "units", "subspace-secrets-fixture-store.service"), "utf8"))?.[1];
    assert.equal(fetchCommand, `${release}/bin/node ${release}/native/fetch-secrets.ts --config ${join(etc, "secrets.json")} --role store`);
    console.log(`O126 rendered normal credential command: ${fetchCommand}`);
    const attendedFetchCommand = /^ExecStart=(.+)$/m.exec(readFileSync(join(artifact, "units-attended", "subspace-secrets-fixture-store.service"), "utf8"))?.[1];
    assert.equal(attendedFetchCommand, `${release}/bin/node ${release}/native/fetch-secrets.ts --config %d/source-config --role store`);
    console.log(`O126 rendered attended credential command: ${attendedFetchCommand}`);

    const storeUnit = readFileSync(join(artifact, "units", "subspace-fixture-store.service"), "utf8");
    assert.ok(storeUnit.includes("LoadCredential=operator-token:/run/subspace-secrets-fixture/store/operator-token"));
    assert.ok(storeUnit.includes("LoadCredential=recovery-key:/run/subspace-secrets-fixture/store/recovery-key"));
    assert.ok(storeUnit.includes(`LoadCredential=space-cookie:${join(installation, "base/Node Data/spaced-cookie")}`));
    assert.ok(storeUnit.includes(`LoadCredential=at-cookie:${join(installation, "base/Node@Data/spaced-cookie")}`));
    const proxyUnit = readFileSync(join(artifact, "units", "subspace-fixture-proxy.service"), "utf8");
    assert.ok(proxyUnit.includes("AmbientCapabilities=CAP_NET_BIND_SERVICE"));
    assert.ok(proxyUnit.includes("CapabilityBoundingSet=CAP_NET_BIND_SERVICE"));
    assert.ok(proxyUnit.includes("LoadCredential=tls-cert:/run/subspace-secrets-fixture/proxy/tls-cert"));
    const subsUnit = readFileSync(join(artifact, "units", "subspace-fixture-subs.service"), "utf8");
    assert.ok(subsUnit.includes("Environment=RUST_LOG=error"));
    assert.ok(subsUnit.includes("LoadCredential=registry-token:/run/subspace-secrets-fixture/subs/registry-token"));
    const normalFetchUnit = readFileSync(join(artifact, "units", "subspace-secrets-fixture-store.service"), "utf8");
    assert.ok(normalFetchUnit.includes("LoadCredentialEncrypted=bootstrap:/etc/credstore.encrypted/subspace-fixture-infisical.cred"));
    const attendedFetchUnit = readFileSync(join(artifact, "units-attended", "subspace-secrets-fixture-store.service"), "utf8");
    assert.ok(attendedFetchUnit.includes(`LoadCredential=source-config:${join(etc, "secrets.json")}`));
    assert.ok(attendedFetchUnit.includes(`LoadCredential=offline-operator-token:${join(installation, "runtime/attended/store/operator-token")}`));
    assert.ok(!attendedFetchUnit.includes("LoadCredentialEncrypted="));

    const firstReceipt = join(installation, "store-started.json");
    const first = run(commands.store, firstReceipt);
    running.push(first.child);
    const started = await waitForReceipt(firstReceipt);
    servicePids.push(started.pid as number);
    assert.equal(started.role, "store");
    assert.equal(started.configArgument, configPath);
    assert.equal(started.cwd, release);
    assert.equal(started.maintenanceLock, join(lifecycle, "maintenance.lock"));
    assert.equal(started.maintenanceLatch, join(lifecycle, "maintenance.json"));
    assert.ok((started.descriptors as string[]).includes(join(lifecycle, "maintenance.lock")));

    const lockPath = join(lifecycle, "maintenance.lock");
    const aliveExclusive = exclusive(lockPath);
    assert.notEqual(aliveExclusive, 0);
    console.log(`O126 exclusive ownership while service alive: exit ${aliveExclusive}`);
    first.child.kill("SIGTERM");
    const stopped = await first.done;
    running.splice(running.indexOf(first.child), 1);
    servicePids.splice(servicePids.indexOf(started.pid as number), 1);
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr);
    const exitedExclusive = exclusive(lockPath);
    assert.equal(exitedExclusive, 0);
    console.log(`O126 exclusive ownership after service exit: exit ${exitedExclusive}`);

    async function expectRefused(role: "store" | "proxy" | "subs", label: string): Promise<void> {
      const receipt = join(installation, `${label}.json`);
      const attempt = run(commands[role], receipt);
      running.push(attempt.child);
      const outcome = await attempt.done;
      running.splice(running.indexOf(attempt.child), 1);
      assert.equal(outcome.code, 75, outcome.stdout + outcome.stderr);
      assert.equal(outcome.stderr, "service start refused by installation lifecycle\n");
      assert.equal(outcome.stdout, "");
      assert.equal(existsSync(receipt), false);
    }

    const maintenanceLatch = join(lifecycle, "maintenance.json");
    writeFileSync(maintenanceLatch, "{}\n", { mode: 0o600 });
    await expectRefused("store", "maintenance-latch-refusal");
    await expectRefused("subs", "maintenance-latch-subs-refusal");
    unlinkSync(maintenanceLatch);

    const recovery = join(lifecycle, "recovery.json");
    writeFileSync(recovery, "{}\n", { mode: 0o600 });
    await expectRefused("store", "recovery-store-refusal");
    await expectRefused("proxy", "recovery-proxy-refusal");

    const subsReceipt = join(installation, "subs-started.json");
    const subs = run(commands.subs, subsReceipt);
    running.push(subs.child);
    const subsStarted = await waitForReceipt(subsReceipt);
    servicePids.push(subsStarted.pid as number);
    assert.equal(subsStarted.role, "subs");
    assert.ok((subsStarted.descriptors as string[]).includes(lockPath));
    const subsLockPath = join(lifecycle, "subs.lock");
    assert.ok((subsStarted.descriptors as string[]).includes(subsLockPath));
    assert.notEqual(exclusive(lockPath), 0);
    assert.notEqual(exclusive(subsLockPath), 0);
    subs.child.kill("SIGTERM");
    const subsStopped = await subs.done;
    running.splice(running.indexOf(subs.child), 1);
    servicePids.splice(servicePids.indexOf(subsStarted.pid as number), 1);
    assert.equal(subsStopped.code, 0, subsStopped.stdout + subsStopped.stderr);
    assert.equal(exclusive(subsLockPath), 0);

    writeFileSync(join(lifecycle, "subs-maintenance.json"), "{}\n", { mode: 0o600 });
    await expectRefused("subs", "subs-latch-refusal");
    unlinkSync(join(lifecycle, "subs-maintenance.json"));
    unlinkSync(recovery);
  } finally {
    for (const child of running.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    for (const pid of servicePids.splice(0)) try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
    rmSync(installation, { recursive: true, force: true });
  }
});
