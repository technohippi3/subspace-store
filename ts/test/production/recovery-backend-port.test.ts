import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { DurableStore } from "../../src/storage/store.ts";
import { dispatch as dispatchRecovery } from "../../../deploy/client/client.ts";
import { RecoveryClient, MAX_PLAIN } from "../../../deploy/client/transport.ts";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
import { checkHostConfig, openHostController, RecoveryInventoryRegistry, type HostConfig } from "../../src/controller/host.ts";
import { RecoveryHostController } from "../../src/controller/recovery-host.ts";
import { NotConfirmedError, Runner, type RunnerControllerPeer } from "../../src/runner.ts";
import { BatchDatabase } from "../../src/controller/database.ts";
import { BoundController } from "../../src/controller/issuance.ts";
import { successorDigest } from "../../src/controller/rebuild-records.ts";
import { RemoteControllerJournal } from "../../src/controller/journal.ts";
import { remoteCheckpoint } from "../../src/controller/checkpoint.ts";
import {
  acknowledgedControllerPosition,
  acknowledgedStorePosition,
  StoreAcknowledgmentsPendingError,
} from "../../src/controller/recovery-backend.ts";
import { nativeServer, readNative, saveNative } from "./controller-preparation-native.ts";
import { scripts } from "./controller-rebuild-fixture.ts";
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

test("O197: a single live store proof covers earlier ciphertext, chunks, exact head and current recovery key", async (t) => {
  const f = fixture(t), root = join(f.root, "remote");
  mkdirSync(root, { mode: 0o700 });
  const helper = fileURLToPath(new URL("../../../deploy/recovery/helper.ts", import.meta.url));
  const key = randomBytes(32), encryptionKeyFile = join(f.root, "encryption");
  const identityFile = join(f.root, "identity"), knownHostsFile = join(f.root, "hosts");
  for (const path of [identityFile, knownHostsFile]) writeFileSync(path, "fixture", { mode: 0o600 });
  writeFileSync(encryptionKeyFile, key, { mode: 0o600 });
  const config = { version: 1, installation: "fixture", host: "fixture.invalid", user: "recovery", port: 22,
    identityFile, knownHostsFile, encryptionKeyFile, connectTimeoutSeconds: 2, operationTimeoutSeconds: 5 };
  const operations: string[] = [];
  let down = false, stale = false, lost = false;
  let previous: Record<string, unknown> | undefined;
  const command = new ControlledCommand(request => {
    if (stale && request.op === "journal-confirm") return previous;
    const client = new RecoveryClient(config, (_cmd, _args, opts) => {
      const req = JSON.parse(String(opts.input));
      operations.push(req.op);
      assert(!Object.hasOwn(req, "seal"));
      assert(!Object.hasOwn(req, "headSha256"));
      if (down) throw Error("helper unavailable");
      return spawnSync(process.execPath, [helper, "--root", root, "--installation", config.installation], opts);
    });
    const response = dispatchRecovery(client, request);
    if (request.op === "journal-confirm") previous = response;
    if (lost && request.op === "journal-append") throw Error("lost acknowledgment");
    return response;
  });
  const journal = new SshJournal(command);
  await scoped(Effect.gen(function* () {
    const store = yield* DurableStore.open({ ...f.config, makeJournal: () => journal });
    const append = (value: string) => store.commit([{ kind: "fixture", key: "row", value }]);
    yield* append("first");
    yield* append("x".repeat(MAX_PLAIN));
    const replay = journal.read();
    Object.assign(replay[0]!, { hash: "0".repeat(64) });
    const live = journal.confirmedHistory();
    assert.notEqual(live[0]!.hash, replay[0]!.hash);
    assert(!Object.hasOwn(live[1]!, "changes"));
    assert.throws(() => Object.assign(live[0]!, { hash: "0".repeat(64) }));
    operations.length = 0;
    assert.equal(yield* store.confirmAll([1, 2, 1]), true);
    assert.deepEqual(operations, ["journal-confirm"]);
    stale = true;
    assert.equal(yield* store.confirm(1), false);
    stale = false;
    lost = true;
    assert.equal((yield* append("last")).acknowledged, false);
    assert.equal(yield* store.confirm(1), false);
    lost = false;
    yield* store.flush();
    assert.equal(yield* store.confirm(3), true);
    for (const path of [join(root, "store", "0000000000000001.json"), join(root, "store", "0000000000000003.json"),
        join(root, "blobs", readdirSync(join(root, "blobs"))[0]!)]) {
      const original = readFileSync(path);
      writeFileSync(path, Buffer.alloc(original.length, 17));
      assert.equal(yield* store.confirm(3), false);
      writeFileSync(path, original);
    }
    writeFileSync(encryptionKeyFile, randomBytes(32));
    assert.equal(yield* store.confirm(1), false);
    writeFileSync(encryptionKeyFile, key);
    down = true;
    assert.equal(yield* store.confirm(3), false);
    down = false;
    assert.equal(yield* store.confirmAll([1, 2, 3]), true);
  }));
  // A restart must rebuild all bindings from authenticated replay, including J2.
  await scoped(Effect.gen(function* () {
    const store = yield* DurableStore.open({ ...f.config, makeJournal: () => new SshJournal(command) });
    operations.length = 0;
    assert.equal(yield* store.confirmAll([1, 2, 3]), true);
    assert.deepEqual(operations, ["journal-confirm"]);
  }));
});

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

test("O156: ordinary controller checkpoint holds stopped subs until exact copied prefixes and remote snapshot acknowledgment", async (t) => {
  const f = await runtimeFixture(t);
  const subsControl = fileURLToPath(new URL("./subs-control.mjs", import.meta.url));
  const native = await nativeServer(t, f.root, "http://127.0.0.1:9", "unused-pending-token");
  const subsDir = join(f.root, "subs-data");
  const stagingDir = join(f.root, "staging");
  mkdirSync(subsDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });
  writeFileSync(join(subsDir, "state"), Buffer.from("actual stopped snapshot fixture"), { mode: 0o600 });

  const storeDbPath = join(f.root, "store-v2.db");
  const initStore = new DatabaseSync(storeDbPath);
  initStore.exec("pragma journal_mode=wal");
  initStore.exec("create table store_meta(id integer,version integer,store text); insert into store_meta values(1,1,'fixture-store');");
  initStore.exec("create table outbox(seq integer,payload text,acknowledged integer); insert into outbox values(1,'acknowledged-store-record',1);");
  initStore.close();

  const streams: Record<"store" | "controller", Buffer[]> = {
    store: [Buffer.from("acknowledged-store-record", "utf8")],
    controller: [],
  };
  const snapshots: Record<string, Record<string, Buffer>> = {};
  let refuseUpload = false;

  const walkSnapshot = (dir: string, prefix = ""): Record<string, Buffer> => {
    const out: Record<string, Buffer> = {};
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) Object.assign(out, walkSnapshot(full, rel));
      else if (entry.isFile()) out[rel] = readFileSync(full);
    }
    return out;
  };

  const backend = new ControlledCommand(request => {
    const op = String(request.op);
    if (op === "journal-read") {
      const rows = streams[request.stream as "store" | "controller"];
      const after = Number(request.after);
      const limit = Number(request.limit);
      return {
        head: rows.length,
        entries: rows.slice(after, after + limit).map((raw, idx) => item(raw, after + idx + 1)),
      };
    }
    if (op === "journal-append") {
      const rows = streams[request.stream as "store" | "controller"];
      const idx = Number(request.sequence) - 1;
      const raw = Buffer.from(String(request.data), "base64");
      if (idx === rows.length) rows.push(raw);
      else if (idx > rows.length || !rows[idx]!.equals(raw)) throw Error("immutable conflict");
      return { sequence: idx + 1, sha256: createHash("sha256").update(raw).digest("hex") };
    }
    if (op === "snapshot-list") {
      return { snapshots: Object.keys(snapshots).sort() };
    }
    if (op === "snapshot-put") {
      if (refuseUpload) throw Error("remote upload refused");
      const snapName = String(request.snapshot);
      snapshots[snapName] = walkSnapshot(String(request.directory));
      return { snapshot: snapName, kind: request.kind };
    }
    throw Error(`unexpected backend op ${op}`);
  });

  const controllerDbPath = join(f.root, "controller-v2.db");
  const committedRoot = "a".repeat(64);
  const memberScript = scripts(1)[0]!;

  const nativeState = readNative(f.root);
  nativeState.spaces["@space"]!.root = committedRoot;
  nativeState.spaces["@space"]!.idx = 0;
  nativeState.spaces["@space"]!.pending = true;
  nativeState.spaces["@space"]!.provingComplete = true;
  nativeState.spaces["@space"]!.handles = [{
    name: "n0",
    script_pubkey: memberScript,
    status: "committed",
    parked: false,
    commitment_root: committedRoot,
    commitment_idx: 0,
    publish_status: null,
  }];
  saveNative(f.root, nativeState);

  const batchDigest = successorDigest([{ oid: "o1", name: "n0@space", recipient_spk: memberScript, status: "converted" }]);
  const batchDb = new BatchDatabase(controllerDbPath);
  const frozen = batchDb.freeze("@space", ["o1"], batchDigest, null);
  const proved = batchDb.patch(frozen.bid, { state: "proved", root: committedRoot });
  batchDb.close();
  new RemoteControllerJournal(backend).append(proved);

  const isSubsStopped = async () => {
    try {
      await fetch(native.url + "/status", { signal: AbortSignal.timeout(1_000) });
      return false;
    } catch {
      return true;
    }
  };

  const runCheckpoint = (
    copyOptions?: Parameters<typeof remoteCheckpoint>[0]["copyOptions"],
    onSubsStopped?: () => Promise<void> | void,
  ) =>
    scoped(Effect.gen(function* () {
      const { httpPreparationNative } = yield* Effect.promise(() => import("../../src/controller/preparation-adapters.ts"));
      const prepNative = httpPreparationNative(native.url);
      const controller = yield* BoundController.open(
        { database: controllerDbPath, makeJournal: () => new RemoteControllerJournal(backend) },
        {
          registry: {
            boundEntries: true,
            failing: () => Effect.succeed([]),
            lookup: () => Effect.succeed({ found: false as const }),
            enter: () => Effect.die("unused"),
            arm: () => Effect.die("unused"),
            close: () => Effect.die("unused"),
            order: () => Effect.succeed({ oid: "o1", name: "n0@space", recipient_spk: memberScript, status: "converted" as const }),
          },
          delegate: () => Effect.succeed("d".repeat(64) + ":0"),
          broadcast: () => Effect.die("unused"),
          capture: () => Effect.succeed(null),
          height: () => Effect.succeed(100),
          preparation: {
            registry: {
              converted: () => Effect.succeed(["o1"]),
              inspect: () => Effect.succeed({ oid: "o1", name: "n0@space", recipient_spk: memberScript, status: "converted" as const }),
              batchable: () => Effect.succeed(true),
              pending: () => Effect.succeed(true),
            },
            native: prepNative,
            chainRoot: () => Effect.succeed(null),
          },
          checkpoint: remoteCheckpoint({
            snapshotDirectory: stagingDir,
            subsDataDirectory: subsDir,
            storeDatabase: storeDbPath,
            controllerDatabase: controllerDbPath,
            subsUrl: native.url,
            stopCommand: [process.execPath, subsControl, f.root, native.url, "stop"],
            startCommand: [process.execPath, subsControl, f.root, native.url, "start"],
            backend,
            ...(copyOptions !== undefined ? { copyOptions } : {}),
            ...(onSubsStopped !== undefined ? { onSubsStopped } : {}),
          }),
        },
      );
      return yield* controller.checkpoint("b1");
    }));

  // 1. Failed upload leaves subs stopped and batch proved without promoting b1.
  refuseUpload = true;
  await assert.rejects(runCheckpoint(), /unavailable|upload refused/);
  const checkBatchState = () => {
    const db = new BatchDatabase(controllerDbPath);
    try { return db.get("b1").state; } finally { db.close(); }
  };
  assert.equal(checkBatchState(), "proved");
  assert.equal(await isSubsStopped(), true);
  assert.deepEqual(snapshots, {});
  assert.equal(existsSync(join(f.root, "must-not-create-local-mirror")), false);

  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const startSubs = () => promisify(execFile)(process.execPath, [subsControl, f.root, native.url, "start"], { timeout: 8_000 });
  await startSubs();
  assert.equal(await isSubsStopped(), false);

  // 2. Persistent pending store outbox exhausts 8 attempts without repair or upload, leaving subs stopped and b1 proved.
  {
    const writer = new DatabaseSync(storeDbPath);
    writer.exec("update outbox set acknowledged=0");
    writer.close();
  }
  refuseUpload = false;
  await assert.rejects(
    runCheckpoint({ sleepMs: async () => {} }),
    (err: unknown) => err instanceof StoreAcknowledgmentsPendingError,
  );
  assert.equal(checkBatchState(), "proved");
  assert.equal(await isSubsStopped(), true);
  assert.deepEqual(snapshots, {});
  const attemptFiles = readdirSync(stagingDir)
    .flatMap(d => readdirSync(join(stagingDir, d)).filter(sub => sub.startsWith("store-copies-"))
      .flatMap(sub => readdirSync(join(stagingDir, d, sub)).filter(file => file.endsWith(".db"))));
  assert.equal(attemptFiles.length, 8);

  // 3. Copy deadline exceeded leaves 1 0o600 copy, subs stopped, and b1 proved.
  {
    const writer = new DatabaseSync(storeDbPath);
    writer.exec("update outbox set acknowledged=1");
    writer.close();
  }
  await startSubs();
  let tick = 0;
  const ticks = [0, 0, 31_000];
  const beforeStaging = new Set(readdirSync(stagingDir));
  await assert.rejects(
    runCheckpoint({ nowMs: () => ticks[Math.min(tick++, ticks.length - 1)]! }),
    /copy deadline exceeded/,
  );
  assert.equal(checkBatchState(), "proved");
  assert.equal(await isSubsStopped(), true);
  assert.deepEqual(snapshots, {});
  const deadlineDir = readdirSync(stagingDir).find(d => !beforeStaging.has(d))!;
  const deadlineCopySub = readdirSync(join(stagingDir, deadlineDir)).find(s => s.startsWith("store-copies-"))!;
  const deadlineCopies = readdirSync(join(stagingDir, deadlineDir, deadlineCopySub)).filter(n => n.endsWith(".db"));
  assert.equal(deadlineCopies.length, 1);
  assert.equal(statSync(join(stagingDir, deadlineDir, deadlineCopySub, deadlineCopies[0]!)).mode & 0o777, 0o600);

  // 4. Acknowledged retry succeeds, restarts subs, and promotes b1 to checkpointed.
  await startSubs();
  const completed = await runCheckpoint();
  assert.equal(completed.batch.state, "checkpointed");
  assert.equal(checkBatchState(), "checkpointed");
  assert.equal(await isSubsStopped(), false);
  assert.deepEqual(completed.snapshot.storeJournal, { sequence: 1, hash: null });
  assert.equal((completed.snapshot.controllerJournal as { sequence: number }).sequence, 1);
  assert.deepEqual(Object.keys(snapshots), ["001-b1"]);
  assert.deepEqual(
    Object.keys(snapshots["001-b1"]!).sort(),
    ["controller.db", "manifest.json", "registry.db", "subs/preparation-native.json", "subs/state"],
  );
  for (const name of ["registry.db", "controller.db"]) {
    const copied = new DatabaseSync(join(completed.snapshot.directory, name), { readOnly: true });
    try {
      assert.equal((copied.prepare("pragma journal_mode").get() as { journal_mode: string }).journal_mode, "delete");
    } finally {
      copied.close();
    }
  }
  const uploadedManifest = JSON.parse(snapshots["001-b1"]!["manifest.json"]!.toString("utf8")) as {
    store_journal: number;
    controller_journal: number;
  };
  assert.equal(uploadedManifest.store_journal, 1);
  assert.equal(uploadedManifest.controller_journal, 1);
  assert.equal(existsSync(join(f.root, "must-not-create-local-mirror")), false);
});

test("O157: fresh-host restore materializes remote snapshot into a private stage, preserves foreign quarantine and refuses unknown armed state", async (t) => {
  const f = await runtimeFixture(t);
  const subsControl = fileURLToPath(new URL("./subs-control.mjs", import.meta.url));
  const native = await nativeServer(t, f.root, "http://127.0.0.1:9", "unused-pending-token");
  const subsDir = join(f.root, "subs-data");
  const stagingDir = join(f.root, "staging");
  mkdirSync(subsDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });
  writeFileSync(join(subsDir, "state"), Buffer.from("actual stopped snapshot fixture"), { mode: 0o600 });

  const storeDbPath = join(f.root, "store-o157.db");
  const initStore = new DatabaseSync(storeDbPath);
  initStore.exec("pragma journal_mode=wal");
  initStore.exec("create table store_meta(id integer,version integer,store text); insert into store_meta values(1,1,'fixture-store');");
  initStore.exec("create table outbox(seq integer,payload text,acknowledged integer); insert into outbox values(1,'acknowledged-store-record',1);");
  initStore.close();

  const streams: Record<"store" | "controller", Buffer[]> = {
    store: [Buffer.from("acknowledged-store-record", "utf8")],
    controller: [],
  };
  const snapshots: Record<string, Record<string, Buffer>> = {};
  let backendDown = false;

  const walkSnapshot = (dir: string, prefix = ""): Record<string, Buffer> => {
    const out: Record<string, Buffer> = {};
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) Object.assign(out, walkSnapshot(full, rel));
      else if (entry.isFile()) out[rel] = readFileSync(full);
    }
    return out;
  };

  const backend = new ControlledCommand(request => {
    if (backendDown) throw Error("remote backend unavailable");
    const op = String(request.op);
    if (op === "journal-read") {
      const rows = streams[request.stream as "store" | "controller"];
      const after = Number(request.after);
      const limit = Number(request.limit);
      return {
        head: rows.length,
        entries: rows.slice(after, after + limit).map((raw, idx) => item(raw, after + idx + 1)),
      };
    }
    if (op === "journal-append") {
      const rows = streams[request.stream as "store" | "controller"];
      const idx = Number(request.sequence) - 1;
      const raw = Buffer.from(String(request.data), "base64");
      if (idx === rows.length) rows.push(raw);
      else if (idx > rows.length || !rows[idx]!.equals(raw)) throw Error("immutable conflict");
      return { sequence: idx + 1, sha256: createHash("sha256").update(raw).digest("hex") };
    }
    if (op === "snapshot-list") {
      return { snapshots: Object.keys(snapshots).sort() };
    }
    if (op === "snapshot-put") {
      const snapName = String(request.snapshot);
      snapshots[snapName] = walkSnapshot(String(request.directory));
      return { snapshot: snapName, kind: request.kind };
    }
    if (op === "snapshot-get") {
      const snapName = String(request.snapshot);
      const dest = String(request.directory);
      const files = snapshots[snapName];
      if (!files) throw Error("missing remote snapshot");
      for (const [rel, data] of Object.entries(files)) {
        const target = join(dest, rel);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, data, { mode: 0o600 });
      }
      return { snapshot: snapName, kind: "checkpoint" };
    }
    throw Error(`unexpected backend op ${op}`);
  });

  const controllerDbPath = join(f.root, "controller-serving.db");
  const committedRoot = "a".repeat(64);
  const memberScript = scripts(1)[0]!;
  const delegate = "d".repeat(64) + ":0";
  const entryKey = "1".repeat(32);

  const nativeState = readNative(f.root);
  nativeState.spaces["@space"]!.root = committedRoot;
  nativeState.spaces["@space"]!.idx = 0;
  nativeState.spaces["@space"]!.pending = true;
  nativeState.spaces["@space"]!.provingComplete = true;
  nativeState.spaces["@space"]!.handles = [{
    name: "n0",
    script_pubkey: memberScript,
    status: "committed",
    parked: false,
    commitment_root: committedRoot,
    commitment_idx: 0,
    publish_status: null,
  }];
  saveNative(f.root, nativeState);

  const batchDigest = successorDigest([{ oid: "o1", name: "n0@space", recipient_spk: memberScript, status: "converted" }]);
  const batchDb = new BatchDatabase(controllerDbPath);
  const frozen = batchDb.freeze("@space", ["o1"], batchDigest, null);
  const proved = batchDb.patch(frozen.bid, { state: "proved", root: committedRoot });
  batchDb.close();
  const servingJournal = new RemoteControllerJournal(backend);
  servingJournal.append(proved);

  await scoped(Effect.gen(function* () {
    const { httpPreparationNative } = yield* Effect.promise(() => import("../../src/controller/preparation-adapters.ts"));
    const prepNative = httpPreparationNative(native.url);
    const controller = yield* BoundController.open(
      { database: controllerDbPath, makeJournal: () => new RemoteControllerJournal(backend) },
      {
        registry: {
          boundEntries: true,
          failing: () => Effect.succeed([]),
          lookup: () => Effect.succeed({ found: false as const }),
          enter: () => Effect.die("unused"),
          arm: () => Effect.die("unused"),
          close: () => Effect.die("unused"),
          order: () => Effect.succeed({ oid: "o1", name: "n0@space", recipient_spk: memberScript, status: "converted" as const }),
        },
        delegate: () => Effect.succeed(delegate),
        broadcast: () => Effect.die("unused"),
        capture: () => Effect.succeed(null),
        height: () => Effect.succeed(100),
        preparation: {
          registry: {
            converted: () => Effect.succeed(["o1"]),
            inspect: () => Effect.succeed({ oid: "o1", name: "n0@space", recipient_spk: memberScript, status: "converted" as const }),
            batchable: () => Effect.succeed(true),
            pending: () => Effect.succeed(true),
          },
          native: prepNative,
          chainRoot: () => Effect.succeed(null),
        },
        checkpoint: remoteCheckpoint({
          snapshotDirectory: stagingDir,
          subsDataDirectory: subsDir,
          storeDatabase: storeDbPath,
          controllerDatabase: controllerDbPath,
          subsUrl: native.url,
          stopCommand: [process.execPath, subsControl, f.root, native.url, "stop"],
          startCommand: [process.execPath, subsControl, f.root, native.url, "start"],
          backend,
        }),
      },
    );
    yield* controller.checkpoint("b1");
  }));

  // Record uncertain broadcast on remote journal after the checkpoint, then dispose the serving host.
  {
    const db = new BatchDatabase(controllerDbPath);
    const uncertain = db.patch("b1", {
      state: "broadcast_uncertain",
      intent: 1,
      attempted: 1,
      delegate_in: delegate,
      entry_key: entryKey,
      root: committedRoot,
    });
    db.close();
    servingJournal.append(uncertain);
  }
  rmSync(subsDir, { recursive: true, force: true });
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(subsDir, { recursive: true });
  const protectedDir = join(f.root, "subs-data.restoring");
  mkdirSync(protectedDir, { recursive: true });
  writeFileSync(join(protectedDir, "foreign"), Buffer.from("preserve ambiguous prior stage"));

  const inventory = {
    version: 1 as const,
    store: "fixture-store",
    sourceSequence: 1,
    sequence: 1,
    tipHeight: 10,
    tipHash: "b".repeat(64),
    orders: [{ id: "o1", handle: "n0@space", recipient: memberScript, status: "issuing" }],
    spaces: ["@space"],
    entries: [{
      entry: entryKey,
      root: committedRoot,
      oids: ["o1"],
      space: "@space",
      closed: false,
      superseded: false,
      delegate,
      txid: null,
      conflictTxid: null,
      revision: 1,
    }],
  };
  const registry = new RecoveryInventoryRegistry(inventory);
  let subsRunning = false;
  const subsPosts: [string, unknown][] = [];
  const subsPeer = {
    get: (path: string) => {
      if (!subsRunning) throw Error("connection refused");
      if (path === "/status") return { spaces: [] };
      if (path.endsWith("/commit/status")) return { status: "none" };
      throw Error(`unexpected subs GET ${path}`);
    },
    post: (path: string, body?: unknown) => {
      subsPosts.push([path, body]);
      return {};
    },
  };
  const rpcPeer = {
    call: (method: string, ...params: unknown[]) => {
      if (method === "gettxspendingprevout") {
        const outputs = Array.isArray(params[0]) ? params[0] as { txid?: unknown; vout?: unknown }[] : [];
        return outputs.map(o => ({ txid: o.txid, vout: o.vout }));
      }
      if (method === "getmempoolentry") {
        throw Object.assign(Error("RPC getmempoolentry rejected"), { rpcCode: -5, rpcMessage: "Transaction not in mempool" });
      }
      if (method === "walletlisttransactions") return [];
      if (method === "getcommitment") return null;
      throw Error(`unexpected RPC ${method}`);
    },
  };
  const replacement = new RecoveryHostController({
    databasePath: join(f.root, "replacement.db"),
    journal: new RemoteControllerJournal(backend),
    store: registry,
    btc: rpcPeer,
    spaced: rpcPeer,
    subs: subsPeer,
    subsRead: subsPeer,
    subsProcess: {
      dataDir: subsDir,
      stop: () => { subsRunning = false; },
      start: () => { subsRunning = true; },
    },
    operatorWallet: "fixture-wallet",
    snapshotDir: stagingDir,
    recoveryBackend: backend,
  });
  t.after(() => replacement.close());

  const runner = new Runner(registry, replacement as unknown as RunnerControllerPeer, { recoveryOnly: true });
  const networkChecks: boolean[] = [];
  runner.requireNetworks = async (subs = true) => { networkChecks.push(subs); };

  const beforeControllerStream = [...streams.controller];
  backendDown = true;
  await assert.rejects(runner.restore(), /unavailable/);
  assert.equal(existsSync(join(subsDir, "state")), false);
  assert.deepEqual(networkChecks, []);

  backendDown = false;
  await assert.rejects(runner.restore(), /armed transaction unknown/);
  assert.equal(readFileSync(join(subsDir, "state"), "utf8"), "actual stopped snapshot fixture");
  assert.equal(readFileSync(join(protectedDir, "foreign"), "utf8"), "preserve ambiguous prior stage");
  assert.deepEqual(streams.controller, beforeControllerStream);
  assert.equal(replacement.batch("b1").state, "broadcast_uncertain");
  assert.equal(replacement.recoveryState(), "incomplete");
  assert.equal(replacement.restorePending()?.reconciled_at, null);
  assert.deepEqual(subsPosts, []);
  await assert.rejects(
    runner.issue("b1", 1, "b1"),
    (err: unknown) => err instanceof NotConfirmedError && /offline recovery cannot prepare, sign or send/.test(err.message),
  );
});

test("O182: live checkpoint copies retry only pending local acknowledgments and preserve the exact remote prefix", async (t) => {
  const { spawn, execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const f = await runtimeFixture(t);
  const subsControl = fileURLToPath(new URL("./subs-control.mjs", import.meta.url));
  const native = await nativeServer(t, f.root, "http://127.0.0.1:9", "unused-pending-token");
  const subsDir = join(f.root, "subs-o182");
  const stagingDir = join(f.root, "staging-o182");
  mkdirSync(subsDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });
  writeFileSync(join(subsDir, "state"), Buffer.from("actual stopped snapshot fixture"), { mode: 0o600 });

  const storeDbPath = join(f.root, "store-o182.db");
  {
    const initStore = new DatabaseSync(storeDbPath);
    initStore.exec("pragma journal_mode=wal");
    initStore.exec("create table store_meta(id integer,version integer,store text); insert into store_meta values(1,1,'fixture-store');");
    initStore.exec("create table outbox(seq integer,payload text,acknowledged integer); insert into outbox values(1,'acknowledged-store-record',0);");
    initStore.exec("create table checkpoint_projection(value text); insert into checkpoint_projection values('keep committed projection');");
    initStore.close();
  }

  const streams: Record<"store" | "controller", Buffer[]> = {
    store: [
      Buffer.from("acknowledged-store-record", "utf8"),
      Buffer.from("later unrelated acknowledged record", "utf8"),
    ],
    controller: [],
  };
  const snapshots: Record<string, Record<string, Buffer>> = {};
  let failRemoteStoreRead = false;

  const walkSnapshot = (dir: string, prefix = ""): Record<string, Buffer> => {
    const out: Record<string, Buffer> = {};
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) Object.assign(out, walkSnapshot(full, rel));
      else if (entry.isFile()) out[rel] = readFileSync(full);
    }
    return out;
  };

  const backend = new ControlledCommand(request => {
    const op = String(request.op);
    if (op === "journal-read") {
      if (failRemoteStoreRead && request.stream === "store") {
        throw Error("remote store read unavailable");
      }
      const rows = streams[request.stream as "store" | "controller"];
      const after = Number(request.after);
      const limit = Number(request.limit);
      return {
        head: rows.length,
        entries: rows.slice(after, after + limit).map((raw, idx) => item(raw, after + idx + 1)),
      };
    }
    if (op === "journal-append") {
      const rows = streams[request.stream as "store" | "controller"];
      const idx = Number(request.sequence) - 1;
      const raw = Buffer.from(String(request.data), "base64");
      if (idx === rows.length) rows.push(raw);
      else if (idx > rows.length || !rows[idx]!.equals(raw)) throw Error("immutable conflict");
      return { sequence: idx + 1, sha256: createHash("sha256").update(raw).digest("hex") };
    }
    if (op === "snapshot-list") {
      return { snapshots: Object.keys(snapshots).sort() };
    }
    if (op === "snapshot-put") {
      const snapName = String(request.snapshot);
      snapshots[snapName] = walkSnapshot(String(request.directory));
      return { snapshot: snapName, kind: request.kind };
    }
    throw Error(`unexpected backend op ${op}`);
  });

  const controllerDbPath = join(f.root, "controller-o182.db");
  const committedRoot = "a".repeat(64);
  const memberScript = scripts(1)[0]!;
  const nativeState = readNative(f.root);
  nativeState.spaces["@space"]!.root = committedRoot;
  nativeState.spaces["@space"]!.idx = 0;
  nativeState.spaces["@space"]!.pending = true;
  nativeState.spaces["@space"]!.provingComplete = true;
  nativeState.spaces["@space"]!.handles = [{
    name: "n0",
    script_pubkey: memberScript,
    status: "committed",
    parked: false,
    commitment_root: committedRoot,
    commitment_idx: 0,
    publish_status: null,
  }];
  saveNative(f.root, nativeState);

  const batchDigest = successorDigest([{ oid: "o1", name: "n0@space", recipient_spk: memberScript, status: "converted" }]);
  {
    const batchDb = new BatchDatabase(controllerDbPath);
    const frozen = batchDb.freeze("@space", ["o1"], batchDigest, null);
    const proved = batchDb.patch(frozen.bid, { state: "proved", root: committedRoot });
    batchDb.close();
    new RemoteControllerJournal(backend).append(proved);
  }

  const startSubs = () => promisify(execFile)(process.execPath, [subsControl, f.root, native.url, "start"], { timeout: 8_000 });
  const isSubsStopped = async () => {
    try {
      await fetch(native.url + "/status", { signal: AbortSignal.timeout(1_000) });
      return false;
    } catch {
      return true;
    }
  };
  const checkBatchState = () => {
    const db = new BatchDatabase(controllerDbPath);
    try { return db.get("b1").state; } finally { db.close(); }
  };
  const runCheckpoint = (
    copyOptions?: Parameters<typeof remoteCheckpoint>[0]["copyOptions"],
    onSubsStopped?: () => Promise<void> | void,
  ) =>
    scoped(Effect.gen(function* () {
      const { httpPreparationNative } = yield* Effect.promise(() => import("../../src/controller/preparation-adapters.ts"));
      const prepNative = httpPreparationNative(native.url);
      const controller = yield* BoundController.open(
        { database: controllerDbPath, makeJournal: () => new RemoteControllerJournal(backend) },
        {
          registry: {
            boundEntries: true,
            failing: () => Effect.succeed([]),
            lookup: () => Effect.succeed({ found: false as const }),
            enter: () => Effect.die("unused"),
            arm: () => Effect.die("unused"),
            close: () => Effect.die("unused"),
            order: () => Effect.succeed({ oid: "o1", name: "n0@space", recipient_spk: memberScript, status: "converted" as const }),
          },
          delegate: () => Effect.succeed("d".repeat(64) + ":0"),
          broadcast: () => Effect.die("unused"),
          capture: () => Effect.succeed(null),
          height: () => Effect.succeed(100),
          preparation: {
            registry: {
              converted: () => Effect.succeed(["o1"]),
              inspect: () => Effect.succeed({ oid: "o1", name: "n0@space", recipient_spk: memberScript, status: "converted" as const }),
              batchable: () => Effect.succeed(true),
              pending: () => Effect.succeed(true),
            },
            native: prepNative,
            chainRoot: () => Effect.succeed(null),
          },
          checkpoint: remoteCheckpoint({
            snapshotDirectory: stagingDir,
            subsDataDirectory: subsDir,
            storeDatabase: storeDbPath,
            controllerDatabase: controllerDbPath,
            subsUrl: native.url,
            stopCommand: [process.execPath, subsControl, f.root, native.url, "stop"],
            startCommand: [process.execPath, subsControl, f.root, native.url, "start"],
            backend,
            ...(copyOptions !== undefined ? { copyOptions } : {}),
            ...(onSubsStopped !== undefined ? { onSubsStopped } : {}),
          }),
        },
      );
      return yield* controller.checkpoint("b1");
    }));

  // 1. Invalid or remote checkpoint proof failures never enter pending-copy retry (1 copy, never 8).
  for (const failure of ["gap", "flag", "hole", "bytes", "remote", "controller"] as const) {
    await startSubs();
    {
      const db = new DatabaseSync(storeDbPath);
      db.exec("delete from outbox; insert into outbox values(1,'acknowledged-store-record',1);");
      if (failure === "gap") db.exec("update outbox set seq=2");
      else if (failure === "flag") db.exec("update outbox set acknowledged=2");
      else if (failure === "hole") db.exec("update outbox set acknowledged=0; insert into outbox values(2,'later',1);");
      else if (failure === "bytes") db.exec("update outbox set payload='unacknowledged replacement'");
      db.close();
    }
    {
      const cdb = new DatabaseSync(controllerDbPath);
      cdb.prepare("update batches set digest=?").run(batchDigest);
      cdb.close();
    }
    failRemoteStoreRead = failure === "remote";
    const beforeDirs = new Set(readdirSync(stagingDir));
    await assert.rejects(
      runCheckpoint(
        { sleepMs: async () => {} },
        failure === "controller"
          ? () => {
              const cdb = new DatabaseSync(controllerDbPath);
              cdb.prepare("update batches set digest=?").run("f".repeat(64));
              cdb.close();
            }
          : undefined,
      ),
      (err: unknown) => !(err instanceof StoreAcknowledgmentsPendingError),
    );
    failRemoteStoreRead = false;
    const newDir = readdirSync(stagingDir).find(d => !beforeDirs.has(d))!;
    const copiesDir = readdirSync(join(stagingDir, newDir)).find(s => s.startsWith("store-copies-"))!;
    const dbCopies = readdirSync(join(stagingDir, newDir, copiesDir)).filter(n => n.endsWith(".db"));
    assert.equal(dbCopies.length, failure === "controller" ? 0 : 1, `expected exact copy count without retry on ${failure}`);
    assert.equal(checkBatchState(), "proved");
    assert.equal(await isSubsStopped(), true);
    assert.deepEqual(snapshots, {});
  }
  {
    const cdb = new DatabaseSync(controllerDbPath);
    cdb.prepare("update batches set digest=?").run(batchDigest);
    cdb.close();
  }

  // 2. Real separate SQLite writer advances acknowledged=1 AFTER initial pending copy 001.db during the SAME checkpoint call.
  await startSubs();
  {
    const db = new DatabaseSync(storeDbPath);
    db.exec("delete from outbox; insert into outbox values(1,'acknowledged-store-record',0);");
    db.close();
  }
  const signalFile = join(f.root, "pending-copy-observed");
  const writerScript = [
    'const fs = require("node:fs");',
    'const { DatabaseSync } = require("node:sqlite");',
    "const [source, signal] = process.argv.slice(1);",
    'process.stdout.write("ready\\n");',
    "const deadline = performance.now() + 10_000;",
    "const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
    "while (performance.now() < deadline) {",
    "  if (fs.existsSync(signal)) {",
    "    sleep(250);",
    "    const db = new DatabaseSync(source);",
    "    try {",
    '      const row = db.prepare("select acknowledged from outbox where seq=1").get();',
    '      if (!row || row.acknowledged !== 0) throw new Error("expected pending outbox");',
    '      db.exec("update outbox set acknowledged=1 where seq=1");',
    "    } finally { db.close(); }",
    '    process.stdout.write("acknowledged\\n");',
    "    process.exit(0);",
    "  }",
    "  sleep(5);",
    "}",
    'throw new Error("pending checkpoint copy was never observed");',
  ].join("\n");

  const writerProc = spawn(process.execPath, ["-e", writerScript, storeDbPath, signalFile], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let writerStdout = "";
  let writerStderr = "";
  writerProc.stderr.on("data", c => { writerStderr += c.toString("utf8"); });
  const writerReady = new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("SQLite writer did not start")), 10_000);
    writerProc.stdout.on("data", c => {
      writerStdout += c.toString("utf8");
      if (writerStdout.startsWith("ready\n")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
  });
  const writerDone = new Promise<number | null>(r => writerProc.once("close", code => r(code)));

  const beforeLiveDirs = new Set(readdirSync(stagingDir));
  let completed: Awaited<ReturnType<typeof runCheckpoint>>;
  try {
    await writerReady;
    completed = await runCheckpoint({
      onStorePositionCheck: (copied, remote) => {
        try {
          return acknowledgedStorePosition(copied, remote, { exactHead: false });
        } catch (err) {
          if (err instanceof StoreAcknowledgmentsPendingError) {
            const rows = (copied.prepare("select seq,payload,acknowledged from outbox").all() as {
              seq: number; payload: string; acknowledged: number;
            }[]).map(r => ({ ...r }));
            assert.deepEqual(rows, [{ seq: 1, payload: "acknowledged-store-record", acknowledged: 0 }]);
            writeFileSync(signalFile, "observed");
          }
          throw err;
        }
      },
    });
    const code = await writerDone;
    assert.equal(code, 0, writerStderr);
    assert.equal(writerStdout, "ready\nacknowledged\n");
  } finally {
    if (writerProc.exitCode === null) writerProc.kill("SIGKILL");
  }

  assert.equal(completed.batch.state, "checkpointed");
  assert.equal(checkBatchState(), "checkpointed");
  assert.equal(await isSubsStopped(), false);
  assert.deepEqual(completed.snapshot.storeJournal, { sequence: 1, hash: null });
  assert.equal(streams.store.length, 2);

  // Verify the uploaded registry.db has acknowledged=1 and preserved projection, while 001.db retained acknowledged=0.
  {
    const copied = new DatabaseSync(join(completed.snapshot.directory, "registry.db"), { readOnly: true });
    try {
      assert.deepEqual(
        (copied.prepare("select seq,payload,acknowledged from outbox").all() as Record<string, unknown>[]).map(r => ({ ...r })),
        [{ seq: 1, payload: "acknowledged-store-record", acknowledged: 1 }],
      );
      assert.deepEqual(
        { ...(copied.prepare("select value from checkpoint_projection").get() as Record<string, unknown>) },
        { value: "keep committed projection" },
      );
    } finally {
      copied.close();
    }
  }
  const liveDir = readdirSync(stagingDir).find(d => !beforeLiveDirs.has(d))!;
  const liveCopiesSub = readdirSync(join(stagingDir, liveDir)).find(s => s.startsWith("store-copies-"))!;
  const liveCopies = readdirSync(join(stagingDir, liveDir, liveCopiesSub)).filter(n => n.endsWith(".db")).sort();
  assert.ok(liveCopies.length >= 2, `expected pending 001.db plus acknowledged retry copy, got ${liveCopies.join(",")}`);
  {
    const firstPending = new DatabaseSync(join(stagingDir, liveDir, liveCopiesSub, "001.db"), { readOnly: true });
    try {
      assert.deepEqual(
        (firstPending.prepare("select acknowledged from outbox").all() as Record<string, unknown>[]).map(r => ({ ...r })),
        [{ acknowledged: 0 }],
      );
    } finally {
      firstPending.close();
    }
  }
  assert.deepEqual(Object.keys(snapshots), ["001-b1"]);
  assert.deepEqual(
    Object.keys(snapshots["001-b1"]!).sort(),
    ["controller.db", "manifest.json", "registry.db", "subs/state"],
  );
});
