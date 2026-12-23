import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import {
  ownInstallation,
  ownInstallationExclusive,
  ownConfiguredRunnerInstallation,
} from "../../src/runtime/installation-fence.ts";
import { startRuntime } from "../../src/runtime/server.ts";
import { recoveryCommand } from "../../src/runtime/recovery.ts";
import { GENESIS, descriptorFingerprint } from "../../src/bitcoin/identity.ts";
import {
  openHostController,
  OfflineRecoveryRunner,
  RecoveryInventoryRegistry,
  type HostConfig,
} from "../../src/controller/host.ts";
import type { RegistryPort } from "../../src/controller/ports.ts";
import { runtimeFixture, until } from "./runtime-fixture.ts";

const fenceModuleUrl = new URL("../../src/runtime/installation-fence.ts", import.meta.url).href;
const applicationRoot = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const scoped = <A, E>(work: Effect.Effect<A, E, import("effect").Scope.Scope>) => Effect.runPromise(Effect.scoped(work));
const descriptors = { descriptors: [{ desc: "tr(mock-public-expression/*)#fixture" }] };
const fingerprint = descriptorFingerprint(descriptors);

function hostFixtureConfig(root: string, maintenanceLock: string): HostConfig {
  return {
    version: 2,
    network: "regtest",
    maintenance_lock: maintenanceLock,
    store: {
      implementation: "typescript",
      url: "http://127.0.0.1:9",
      operator_token_file: join(root, "unused-token"),
      db: join(root, "store.db"),
      journal_dir: join(root, "store-journal"),
    },
    controller: {
      dir: join(root, "controller"),
      journal_dir: join(root, "controller-journal"),
      journal_name: "runner",
      operator_wallet: "fixture-wallet",
      snapshot_dir: join(root, "snapshots"),
    },
    bitcoind: { url: "http://127.0.0.1:9", cookie_file: join(root, "core-cookie") },
    spaced: { url: "http://127.0.0.1:9", cookie_file: join(root, "spaced-cookie") },
    subs: {
      url: "http://127.0.0.1:9",
      data_dir: join(root, "subs"),
      stop_command: ["/bin/true"],
      start_command: ["/bin/true"],
      capabilities: { attach_txid: true },
    },
    relay: { url: "http://127.0.0.1:9" },
    verifier: join(root, "verifier"),
  };
}

function exclusiveProbe(lockPath: string): number {
  const script = [
    `import { ownInstallationExclusive } from ${JSON.stringify(fenceModuleUrl)};`,
    `try { const release = ownInstallationExclusive(process.argv[1]); release(); process.exit(0); }`,
    `catch { process.exit(3); }`,
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, lockPath], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return child.status ?? -1;
}

test("O126: shared installation ownership survives flock helper exit and excludes an exclusive updater until all owners close", async (t) => {
  const f = await runtimeFixture(t);
  const lock = join(f.root, "maintenance.lock");
  const latch = join(f.root, "maintenance.json");
  writeFileSync(lock, "", { mode: 0o644 });
  const first = ownInstallation(lock, latch);
  const second = ownInstallation(lock, latch);
  try {
    assert.equal(exclusiveProbe(lock), 3);
    first();
    assert.equal(exclusiveProbe(lock), 3);
  } finally {
    first();
    second();
  }
  assert.equal(exclusiveProbe(lock), 0);
  const runnerRelease = ownConfiguredRunnerInstallation({ version: 2, maintenance_lock: lock });
  try {
    assert.equal(exclusiveProbe(lock), 3);
  } finally {
    runnerRelease();
  }
});

test("O127: exclusive maintenance fences raw TypeScript serve, recovery, controller and runner entrypoints before work", async (t) => {
  const f = await runtimeFixture(t);
  const maintenanceLock = join(f.root, "maintenance.lock");
  writeFileSync(maintenanceLock, "", { mode: 0o644 });
  f.state.chain = "main";
  const holderScript = [
    `import { ownInstallationExclusive } from ${JSON.stringify(fenceModuleUrl)};`,
    `const release = ownInstallationExclusive(process.argv[1]);`,
    `process.stdout.write("locked\\n");`,
    `process.stdin.resume();`,
    `process.stdin.on("end", () => { release(); process.exit(0); });`,
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", holderScript, maintenanceLock], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", data => { output += String(data); });
  try {
    await until(async () => assert.match(output, /locked/));
    const config = {
      ...f.config,
      version: 2 as const,
      network: "main" as const,
      maintenanceLock,
      installation: { genesis: GENESIS.main, descriptorHash: fingerprint },
    };
    await assert.rejects(scoped(startRuntime(config)), /installation maintenance/);
    for (const mode of ["restore", "recover", "reconcile"] as const) {
      await assert.rejects(scoped(recoveryCommand(mode, config, "unused")), /installation maintenance/);
    }
    const hostCfg = hostFixtureConfig(f.root, maintenanceLock);
    await assert.rejects(scoped(openHostController(hostCfg, null)), /installation maintenance/);
    assert.throws(() => ownConfiguredRunnerInstallation({ version: 2, maintenance_lock: maintenanceLock }), /installation maintenance/);
    assert.equal(f.calls.length, 0);
    assert.equal(existsSync(f.config.database), false);
    assert.equal(existsSync(hostCfg.controller.dir), false);
  } finally {
    if (child.exitCode === null) {
      const done = once(child, "exit");
      child.stdin.end();
      await done;
    }
  }
});

test("O128: durable and dangling maintenance latches and unsafe ownership paths refuse both raw ownership helpers", async (t) => {
  const f = await runtimeFixture(t);
  const lock = join(f.root, "maintenance.lock");
  const latch = join(f.root, "maintenance.json");
  writeFileSync(lock, "", { mode: 0o644 });
  const refused = () => {
    assert.throws(() => ownInstallation(lock, latch));
    assert.throws(() => ownConfiguredRunnerInstallation({ version: 2, maintenance_lock: lock }));
  };
  writeFileSync(latch, "{}", { mode: 0o600 });
  refused();
  unlinkSync(latch);

  symlinkSync(join(f.root, "absent-latch-target"), latch);
  refused();
  unlinkSync(latch);

  chmodSync(lock, 0o666);
  refused();
  assert.throws(() => ownInstallationExclusive(lock));
  chmodSync(lock, 0o644);

  unlinkSync(lock);
  symlinkSync(join(f.root, "absent-lock-target"), lock);
  refused();
  assert.throws(() => ownInstallationExclusive(lock));
});

test("O180: persistent recovery markers exclude raw ordinary writers while only the matching fixed read-only recovery paths retain shared ownership", async (t) => {
  const f = await runtimeFixture(t);
  const maintenanceLock = join(f.root, "maintenance.lock");
  const marker = join(f.root, "recovery.json");
  writeFileSync(maintenanceLock, "", { mode: 0o644 });
  const config = {
    ...f.config,
    version: 2 as const,
    maintenanceLock,
    installation: { genesis: GENESIS.regtest, descriptorHash: fingerprint },
  };
  await scoped(startRuntime(config));
  const original = readFileSync(config.database);
  f.calls.length = 0;

  writeFileSync(marker, JSON.stringify({ version: 1, applicationPath: applicationRoot }), { mode: 0o600 });
  await assert.rejects(scoped(startRuntime(config)), /installation maintenance/);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(readFileSync(config.database), original);
  for (const port of Object.values(config.listen)) {
    await assert.rejects(fetch(`http://127.0.0.1:${port}/operator/status`));
  }

  const release = ownInstallation(maintenanceLock, join(f.root, "maintenance.json"), "recovery");
  try {
    assert.equal(exclusiveProbe(maintenanceLock), 3);
  } finally {
    release();
  }

  const restored = { ...config, database: join(f.root, "restored.db") };
  const receipt = await scoped(recoveryCommand("restore", restored));
  assert.equal(receipt.acknowledged, true);
  assert.equal(receipt.sales_paused, true);
  assert.equal(receipt.ready, false);
  assert.equal(f.calls.length, 0);

  // Ordinary controller/runner and duck-typed fake offline_recovery registries must refuse before touching controller dir or RPCs.
  const hostCfg = { ...hostFixtureConfig(f.root, maintenanceLock), controller: {
    ...hostFixtureConfig(f.root, maintenanceLock).controller,
    journal_dir: f.config.journalDirectory,
  } };
  await assert.rejects(scoped(openHostController(hostCfg, null)), /installation maintenance/);
  const fakeOffline = {
    boundEntries: true,
    offlineRecovery: true,
    failing: () => Effect.die("unused"),
    lookup: () => Effect.die("unused"),
    enter: () => Effect.die("unused"),
    arm: () => Effect.die("unused"),
    close: () => Effect.die("unused"),
    order: () => Effect.die("unused"),
  } as unknown as RegistryPort;
  await assert.rejects(scoped(openHostController(hostCfg, fakeOffline)), /installation maintenance/);
  assert.throws(() => new OfflineRecoveryRunner(fakeOffline), /offline recovery capability/);
  assert.equal(existsSync(hostCfg.controller.dir), false);

  // Only the fixed RecoveryInventoryRegistry opens under the valid recovery marker, and its runner cannot send.
  const inventoryRegistry = new RecoveryInventoryRegistry({
    version: 1, store: "fixture", sourceSequence: 0, sequence: 0, tipHeight: 0, tipHash: "a".repeat(64),
    orders: [], entries: [], spaces: [],
  });
  await scoped(Effect.gen(function* () {
    const opened = yield* openHostController(hostCfg, inventoryRegistry);
    assert.equal(opened.offlineRecovery, true);
    assert.equal(exclusiveProbe(maintenanceLock), 3);
    const offlineRunner = new OfflineRecoveryRunner(inventoryRegistry);
    assert.throws(() => offlineRunner.issue(), /offline recovery cannot prepare, sign or send/);
    assert.throws(() => offlineRunner.prepare(), /offline recovery cannot prepare, sign or send/);
    assert.throws(() => offlineRunner.broadcastRefund(), /offline recovery cannot prepare, sign or send/);
  }));

  for (const bytes of [
    JSON.stringify({ version: 1, applicationPath: join(f.root, "other-release") }),
    "{}",
    "x".repeat(65537),
  ]) {
    writeFileSync(marker, bytes);
    await assert.rejects(
      scoped(recoveryCommand("restore", { ...config, database: join(f.root, "must-not-create.db") })),
      /installation maintenance/,
    );
    await assert.rejects(scoped(openHostController(hostCfg, inventoryRegistry)), /installation maintenance/);
    assert.equal(existsSync(join(f.root, "must-not-create.db")), false);
  }
  writeFileSync(marker, JSON.stringify({ version: 1, applicationPath: applicationRoot }));
  chmodSync(marker, 0o644);
  await assert.rejects(
    scoped(recoveryCommand("restore", { ...config, database: join(f.root, "must-not-create.db") })),
    /installation maintenance/,
  );
  await assert.rejects(scoped(openHostController(hostCfg, inventoryRegistry)), /installation maintenance/);
  chmodSync(marker, 0o600);
  unlinkSync(marker);
  symlinkSync(join(f.root, "absent-marker"), marker);
  await assert.rejects(scoped(startRuntime(config)), /installation maintenance/);
  await assert.rejects(scoped(recoveryCommand("restore", restored)), /installation maintenance/);
  await assert.rejects(scoped(openHostController(hostCfg, inventoryRegistry)), /installation maintenance/);
  unlinkSync(marker);
  await assert.rejects(scoped(startRuntime(config)), /requires controller and chain reconciliation/);
  assert(!f.calls.some(call => /send|sign|newaddress/.test(call.method)));
});
