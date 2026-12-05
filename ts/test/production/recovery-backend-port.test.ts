import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { configuration, type RuntimeConfig } from "../../src/runtime/config.ts";
import { startRuntime } from "../../src/runtime/server.ts";
import { recoveryCommand } from "../../src/runtime/recovery.ts";
import { controllerRecovery } from "../../src/runtime/reconciliation.ts";
import { confirmControllerReceipt } from "../../src/runtime/remote-controller-proof.ts";
import {
  RecoveryCommand,
  SshJournal,
  backendReference,
  sameBackend,
} from "../../src/storage/ssh-journal.ts";
import { FileJournal } from "../../src/storage/journal.ts";
import { GENESIS, descriptorFingerprint } from "../../src/bitcoin/identity.ts";
import { proofHash } from "../../src/application/reconciliation-records.ts";
import { checkHostConfig, openHostController, type HostConfig } from "../../src/controller/host.ts";
import { BatchDatabase } from "../../src/controller/database.ts";
import { RemoteControllerJournal } from "../../src/controller/journal.ts";
import {
  acknowledgedControllerPosition,
  acknowledgedStorePosition,
} from "../../src/controller/recovery-backend.ts";
import { runtimeFixture } from "./runtime-fixture.ts";
import { fixture, use, setup } from "./application-fixture.ts";

const scoped = <A, E>(work: Effect.Effect<A, E, import("effect").Scope.Scope>) => Effect.runPromise(Effect.scoped(work));
const text = (dir: string) => readdirSync(dir).sort().map(name => readFileSync(join(dir, name), "utf8")).join("\n");

function v2(config: RuntimeConfig): RuntimeConfig {
  const maintenanceLock = config.database + ".maintenance.lock";
  writeFileSync(maintenanceLock, "", { mode: 0o600 });
  return {
    ...config,
    version: 2,
    maintenanceLock,
    installation: {
      genesis: GENESIS.regtest,
      descriptorHash: descriptorFingerprint({
        descriptors: [{ desc: "tr(mock-public-expression/*)#fixture", active: true, internal: false }],
      }),
    },
  };
}

const reference = (root: string) => ({
  version: 1 as const,
  node: join(root, "missing-node"),
  client: join(root, "client.mjs"),
  config: join(root, "recovery.json"),
});

class ControlledCommand extends RecoveryCommand {
  handler: (request: Record<string, unknown>) => unknown;
  constructor(handler: (request: Record<string, unknown>) => unknown) {
    super("/unused-node", "/unused-client", "/unused-config");
    this.handler = handler;
  }
  override request<T>(request: object): T {
    return this.handler(request as Record<string, unknown>) as T;
  }
}

function item(raw: Buffer, sequence: number) {
  return { sequence, sha256: createHash("sha256").update(raw).digest("hex"), data: raw.toString("base64") };
}

function makeHostConfig(root: string, maintenanceLock: string): HostConfig {
  return {
    version: 2,
    network: "regtest",
    maintenance_lock: maintenanceLock,
    recovery_backend: reference(root),
    store: {
      implementation: "typescript",
      url: "http://127.0.0.1:9",
      operator_token_file: join(root, "token"),
      db: join(root, "store.db"),
      journal_dir: join(root, "offhost-local-store-mirror"),
    },
    controller: {
      dir: join(root, "controller"),
      journal_dir: join(root, "offhost-local-controller-mirror"),
      journal_name: "runner",
      operator_wallet: "fixture-wallet",
      snapshot_dir: join(root, "explicit-staging"),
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

test("O154: explicit remote configuration refuses local journal fallback before listeners, controller startup or recovery publication", async (t) => {
  const f = await runtimeFixture(t);
  await scoped(startRuntime(f.config));
  const before = text(f.config.journalDirectory);
  const config = { ...v2(f.config), recoveryBackend: reference(f.root) };
  assert.deepEqual(configuration(config), config);
  for (const changed of [
    { ...f.config, recoveryBackend: config.recoveryBackend },
    { ...config, recoveryBackend: undefined },
    { ...config, recoveryBackend: { ...config.recoveryBackend, key: "forbidden" } },
    { ...config, recoveryBackend: { ...config.recoveryBackend, node: "relative" } },
  ]) {
    assert.throws(() => configuration(changed));
  }
  await assert.rejects(scoped(startRuntime(config)), /journal|off-host|unavailable/);
  assert.equal(text(f.config.journalDirectory), before);
  for (const port of Object.values(config.listen)) {
    await assert.rejects(fetch(`http://127.0.0.1:${port}/operator/status`));
  }
  const restored = { ...config, database: join(f.root, "remote-restore.db") };
  await assert.rejects(scoped(recoveryCommand("restore", restored)), /journal|off-host|unavailable/);
  assert.equal(existsSync(restored.database), false);
  assert(!f.calls.some(call => /send|sign|newaddress/.test(call.method)));

  // Controller host configuration is explicit, lazy during check, and refuses open without touching local fallback.
  const lock = join(f.root, "controller-maintenance.lock");
  writeFileSync(lock, "", { mode: 0o600 });
  const hostCfg = makeHostConfig(f.root, lock);
  const checked = checkHostConfig(hostCfg);
  assert.deepEqual(backendReference(hostCfg.recovery_backend), hostCfg.recovery_backend);
  assert.deepEqual(checked.recovery_backend, hostCfg.recovery_backend);
  assert.equal(existsSync(hostCfg.controller.journal_dir), false);
  assert.equal(existsSync(hostCfg.store.journal_dir), false);
  for (const badRef of [
    null,
    { ...hostCfg.recovery_backend, secret: "not-allowed" },
    { ...hostCfg.recovery_backend, node: "relative" },
    { ...hostCfg.recovery_backend, client: hostCfg.recovery_backend!.node },
    { ...hostCfg.recovery_backend, version: true },
  ]) {
    assert.throws(() => backendReference(badRef));
    assert.throws(() => checkHostConfig({ ...hostCfg, recovery_backend: badRef }));
  }
  for (const badHost of [
    { ...hostCfg, version: 1 },
    { ...hostCfg, store: { ...hostCfg.store, implementation: "python" } },
    { ...hostCfg, controller: { ...hostCfg.controller, snapshot_dir: "relative" } },
  ]) {
    assert.throws(() => checkHostConfig(badHost));
  }
  // Even if a valid local controller journal directory exists, remote outage during controller open never falls back to it.
  mkdirSync(hostCfg.controller.journal_dir, { recursive: true, mode: 0o700 });
  await assert.rejects(scoped(openHostController(hostCfg, null)), /off-host recovery unavailable/);
  assert.deepEqual(readdirSync(hostCfg.controller.journal_dir), []);
  assert.equal(existsSync(hostCfg.store.journal_dir), false);
});

test("O155: live decrypted full prefixes and reconciliation receipt reject earlier corruption, same-count payload substitution and unacknowledged controller batch state", async (t) => {
  const f = fixture(t);
  await use(f, store => setup(store, 1));
  const entries = f.journal.read();
  assert(entries.length > 1);
  let down = false;
  const command = new ControlledCommand(request => {
    if (down) throw Error("offhost unavailable");
    return {
      head: entries.length,
      entries: entries.slice(Number(request.after)).map((row, index) =>
        item(Buffer.from(JSON.stringify(row)), Number(request.after) + index + 1)),
    };
  });
  const remote = new SshJournal(command);
  assert.deepEqual(remote.read(), entries);
  down = true;
  assert.throws(() => remote.read(), /unavailable/);
  down = false;
  const corrupt = new ControlledCommand(() => ({
    head: entries.length,
    entries: entries.map((row, index) => ({
      ...item(Buffer.from(JSON.stringify(row)), index + 1),
      ...(index === 0 ? { sha256: "0".repeat(64) } : {}),
    })),
  }));
  assert.throws(() => new SshJournal(corrupt).read(), /digest/);

  const statement = { fixture: "controller recovery" };
  const hash = proofHash(statement);
  const receiptRows = [
    item(Buffer.from(JSON.stringify({ seq: 1, kind: "batch", batch: { bid: "b1" } })), 1),
    item(Buffer.from(JSON.stringify({ seq: 2, kind: "store_reconciliation", statement, proofHash: hash })), 2),
  ];
  let corruptFirst = false, head = 2;
  const reads: number[] = [];
  const controllerCmd = new ControlledCommand(request => {
    if (request.op === "journal-head") return { sequence: head, sha256: receiptRows.at(-1)!.sha256 };
    reads.push(Number(request.after));
    return {
      head,
      entries: receiptRows.map((row, index) => ({
        ...row,
        ...(corruptFirst && index === 0 ? { sha256: "0".repeat(64) } : {}),
      })),
    };
  });
  confirmControllerReceipt(controllerCmd, { position: 2, proofHash: hash }, proofHash);
  assert.deepEqual(reads, [0]);
  corruptFirst = true;
  assert.throws(() => confirmControllerReceipt(controllerCmd, { position: 2, proofHash: hash }, proofHash));
  corruptFirst = false;
  head = 3;
  assert.throws(() => confirmControllerReceipt(controllerCmd, { position: 2, proofHash: hash }, proofHash));

  // SQLite store outbox vs exact remote bytes and controller batch projection vs remote prefix.
  const storeDbPath = join(f.root, "outbox-check.db");
  const storeDb = new DatabaseSync(storeDbPath);
  storeDb.exec("pragma journal_mode=wal");
  storeDb.exec("create table store_meta(id integer,version integer,store text); insert into store_meta values(1,1,'fixture-store');");
  storeDb.exec("create table outbox(seq integer,payload text,acknowledged integer); insert into outbox values(1,'acknowledged-store-record',1);");
  const streams: Record<"store" | "controller", Buffer[]> = {
    store: [Buffer.from("acknowledged-store-record", "utf8")],
    controller: [],
  };
  let remoteDown = false;
  const liveBackend = new ControlledCommand(request => {
    if (remoteDown) throw Error("offhost unavailable");
    const stream = request.stream as "store" | "controller";
    const rows = streams[stream];
    if (request.op === "journal-read") {
      const after = Number(request.after);
      const limit = Number(request.limit);
      return {
        head: rows.length,
        entries: rows.slice(after, after + limit).map((raw, index) => item(raw, after + index + 1)),
      };
    }
    if (request.op === "journal-append") {
      const index = Number(request.sequence) - 1;
      const raw = Buffer.from(String(request.data), "base64");
      if (index === rows.length) rows.push(raw);
      else if (index > rows.length || !rows[index]!.equals(raw)) throw Error("immutable conflict");
      return { sequence: index + 1, sha256: createHash("sha256").update(raw).digest("hex") };
    }
    throw Error(`unexpected op ${String(request.op)}`);
  });

  const controllerDbPath = join(f.root, "controller-projection.db");
  const batchDb = new BatchDatabase(controllerDbPath);
  const frozen = batchDb.freeze("@space", ["o1"], "fixture-digest", null);
  const proved = batchDb.patch(frozen.bid, { state: "proved", root: "a".repeat(64) });
  batchDb.close();
  const remoteControllerJournal = new RemoteControllerJournal(liveBackend);
  remoteControllerJournal.append(proved);

  const controllerSql = new DatabaseSync(controllerDbPath);
  try {
    assert.equal(existsSync(join(f.root, "must-not-create-local-mirror")), false);
    assert.equal(acknowledgedStorePosition(storeDb, liveBackend), 1);
    assert.equal(acknowledgedControllerPosition(controllerSql, liveBackend), 1);

    // Same-count store payload substitution refuses.
    streams.store[0] = Buffer.from("different-with-the-same-count", "utf8");
    assert.throws(() => acknowledgedStorePosition(storeDb, liveBackend), /store remote journal bytes differ/);
    streams.store[0] = Buffer.from("acknowledged-store-record", "utf8");
    assert.equal(acknowledgedStorePosition(storeDb, liveBackend), 1);

    // Local-only unacknowledged controller batch state refuses.
    controllerSql.exec("update batches set digest='local-only-unacknowledged'");
    assert.throws(() => acknowledgedControllerPosition(controllerSql, liveBackend), /controller snapshot differs/);
    controllerSql.exec("update batches set digest='fixture-digest'");
    assert.equal(acknowledgedControllerPosition(controllerSql, liveBackend), 1);

    // Remote outage refuses both store and controller checks without creating any local mirror.
    remoteDown = true;
    assert.throws(() => acknowledgedStorePosition(storeDb, liveBackend), /unavailable/);
    assert.throws(() => acknowledgedControllerPosition(controllerSql, liveBackend), /unavailable/);
    assert.equal(existsSync(join(f.root, "must-not-create-local-mirror")), false);
  } finally {
    controllerSql.close();
    storeDb.close();
  }
});

test("O158: store-owned reconciliation requires identical explicit maintenance backend references on both sides", async (t) => {
  const f = await runtimeFixture(t);
  const config = { ...v2(f.config), recoveryBackend: reference(f.root) };
  const file = join(f.root, "runner.json");
  const base = {
    network: "regtest",
    controller: { journal_dir: f.config.journalDirectory, operator_wallet: "fixture-wallet" },
    spaced: { url: "http://127.0.0.1:9", cookie_file: join(f.root, "spaced-cookie") },
    subs: { url: "http://127.0.0.1:9" },
  };
  assert.deepEqual(backendReference(config.recoveryBackend), config.recoveryBackend);
  writeFileSync(file, JSON.stringify({ ...base, recovery_backend: config.recoveryBackend }));
  assert.equal(typeof controllerRecovery(config, file).run, "function");
  for (const backend of [
    undefined,
    { ...config.recoveryBackend, config: join(f.root, "different-role-config") },
    { ...config.recoveryBackend, version: 2 },
  ]) {
    writeFileSync(file, JSON.stringify({ ...base, ...(backend ? { recovery_backend: backend } : {}) }));
    assert.throws(() => controllerRecovery(config, file));
  }
  writeFileSync(file, JSON.stringify({ ...base, recovery_backend: config.recoveryBackend }));
  assert.throws(() => controllerRecovery(f.config, file));
  assert.equal(sameBackend(config.recoveryBackend, undefined), false);
  assert(!f.calls.length);
});

test("O159: legacy version 1 keeps its original local journal protocol and cannot silently select a remote backend", async (t) => {
  const f = await runtimeFixture(t);
  await scoped(startRuntime(f.config));
  const history = new FileJournal(f.config.journalDirectory).read();
  assert(history.length > 0);
  await scoped(startRuntime(f.config));
  assert(new FileJournal(f.config.journalDirectory).read().length >= history.length);
  assert.throws(() => configuration({ ...f.config, recoveryBackend: reference(f.root) }));
  assert.deepEqual(new FileJournal(f.config.journalDirectory).read().slice(0, history.length), history);
  assert(!f.calls.some(call => /send|sign|newaddress/.test(call.method)));
});
