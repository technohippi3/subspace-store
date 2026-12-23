import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GENESIS, descriptorFingerprint } from "../../src/bitcoin/identity.ts";
import { ConfigError, RecoveryInventoryRegistry } from "../../src/controller/host.ts";
import { controllerRecovery } from "../../src/runtime/reconciliation.ts";
import {
  buildRunnerFromHostConfig, runRunnerCli,
  NotConfirmedError,
  publicConfig,
  Runner,
  type PublicPilotConfig,
  type RunnerControllerPeer,
  type RunnerStorePeer,
} from "../../src/runner.ts";
import { runtimeFixture } from "./runtime-fixture.ts";

class PublicWorld {
  readonly calls: [string, unknown[]][] = [];
  btc: Record<string, unknown> = {
    chain: "main",
    blocks: 200,
    headers: 200,
    initialblockdownload: false,
    bestblockhash: "b".repeat(64),
  };
  spaced: Record<string, unknown> = {
    network: "mainnet",
    tip: { hash: "b".repeat(64), height: 200 },
  };
  index: Record<string, unknown> = {
    txindex: { synced: true, best_block_height: 200 },
  };
  wallet: Record<string, unknown> = { tip: 200, scanning: false };
  status: Record<string, unknown> = {
    chain: { network: "main", best_block_hash: "b".repeat(64), blocks: 200 },
    production_ready: true,
    installation_identity: {
      version: 1,
      network: "main",
      genesis: GENESIS.main,
      wallet: "merchant",
      descriptorHash: "d".repeat(64),
    },
    seller: { explicit_limits: true, spaces: [{ space: "space" }] },
  };
  subs: [Record<string, unknown>, Record<string, unknown>] = [
    structuredClone(this.spaced),
    structuredClone(this.spaced),
  ];
  genesis: string = GENESIS.main;
  version = 310200;
  loaded = true;
  batch: Record<string, unknown> = {
    bid: "b1",
    space: "@space",
    state: "checkpointed",
    txid: "c".repeat(64),
    attempted: false,
    fee_rate: 3,
    ancestors: "[]",
  };
  readonly runner: Runner;

  constructor() {
    const world = this;
    const sent = (method: string, ...args: unknown[]) => {
      world.calls.push([method, args]);
      return method === "issue" || method === "resume" ? "b1" : "c".repeat(64);
    };
    const store: RunnerStorePeer = {
      boundEntries: true,
      status: () => structuredClone(world.status),
      broadcast: (...args: unknown[]) => sent("broadcast-refund", ...args),
    };
    const makeSubs = (idx: 0 | 1) => ({
      get: () => ({ wallet: "operator-wallet" }),
      post: (path: string) => {
        if (path !== "/rpc/spaced") throw new AssertionError(`unexpected subs mutation ${path}`);
        return { result: structuredClone(world.subs[idx]) };
      },
    });
    const controller: RunnerControllerPeer = {
      operatorWallet: "operator-wallet",
      capabilities: { attach_txid: true },
      btc: {
        call(method: string, ...args: unknown[]) {
          world.calls.push([method, args]);
          const table: Record<string, unknown> = {
            getblockchaininfo: world.btc,
            getindexinfo: world.index,
            getblockhash: world.genesis,
            getnetworkinfo: { version: world.version },
            getmempoolinfo: { loaded: world.loaded },
            getblockheader: { confirmations: 1 },
            getmempoolentry: { time: 1, height: 200 },
          };
          return structuredClone(table[method]);
        },
      },
      spaced: {
        call(method: string, ...args: unknown[]) {
          world.calls.push([method, args]);
          const table: Record<string, unknown> = {
            getserverinfo: world.spaced,
            walletgetinfo: world.wallet,
          };
          return structuredClone(table[method]);
        },
      },
      subs: makeSubs(0),
      subsRead: makeSubs(1),
      recoveryState: () => null,
      batches: () => [structuredClone(world.batch)],
      recoveryReport: () => ({ phase: world.batch.state }),
      batch: () => structuredClone(world.batch),
      issue: (...args: unknown[]) => sent("issue", ...args),
      resume: (...args: unknown[]) => sent("resume", ...args),
      continuePreparation: (bid, space) => { world.calls.push(["continue", [bid, space]]); return { bid, state: "checkpointed" }; },
      rebroadcastCommitment: (...args: unknown[]) => sent("rebroadcast", ...args),
    };
    const pilot: PublicPilotConfig = {
      version: 1,
      space: "space",
      minimum_fee_rate_sat_vb: 2,
      maximum_fee_rate_sat_vb: 10,
    };
    this.runner = new Runner(store, controller, { network: "mainnet", publicPilot: pilot });
  }
}

class AssertionError extends Error {}

test("A58: explicit TypeScript public pilot configuration is separate from the private baseline and fails before opening peers", () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-a58-"));
  try {
    const base = {
      network: "mainnet",
      store: {
        implementation: "typescript",
        url: "http://127.0.0.1:18952",
        operator_token_file: join(dir, "token"),
        db: join(dir, "store.db"),
        journal_dir: join(dir, "store-journal"),
      },
      controller: {
        dir: join(dir, "controller"),
        journal_dir: join(dir, "controller-journal"),
        operator_wallet: "operator-wallet",
      },
      bitcoind: { url: "http://127.0.0.1:8332", cookie_file: join(dir, "core.cookie") },
      spaced: { url: "http://127.0.0.1:7225", cookie_file: join(dir, "spaced.cookie") },
      subs: {
        url: "http://127.0.0.1:7777",
        data_dir: join(dir, "subs"),
        stop_command: ["/bin/true"],
        start_command: ["/bin/true"],
        capabilities: { attach_txid: true },
      },
      relay: { url: "https://relay.example.test" },
      verifier: join(dir, "verifier"),
      public_pilot: {
        version: 1,
        space: "space",
        minimum_fee_rate_sat_vb: 2,
        maximum_fee_rate_sat_vb: 10,
      },
    };
    assert.deepEqual(publicConfig(base), {
      version: 1,
      space: "space",
      minimum_fee_rate_sat_vb: 2,
      maximum_fee_rate_sat_vb: 10,
    });
    const invalidChanges: Record<string, unknown>[] = [
      { store: { ...base.store, implementation: "python" } },
      { private_attended_test: {} },
      { network: "signet" },
      { public_pilot: { ...base.public_pilot, extra: 1 } },
      { public_pilot: { ...base.public_pilot, version: true } },
      { public_pilot: { ...base.public_pilot, space: "@space" } },
      { public_pilot: { ...base.public_pilot, minimum_fee_rate_sat_vb: 11 } },
    ];
    for (const change of invalidChanges) {
      let opened = false;
      assert.throws(
        () => buildRunnerFromHostConfig({ ...base, ...change }, {
          openStore: () => { opened = true; throw Error("should not open store"); },
        }),
        ConfigError,
      );
      assert.equal(opened, false);
    }
    assert.throws(
      () => new Runner(
        { boundEntries: true, status: () => ({}) },
        {
          operatorWallet: "w",
          capabilities: { attach_txid: false },
          btc: { call: () => ({}) },
          spaced: { call: () => ({}) },
          subs: { get: () => ({}), post: () => ({}) },
          subsRead: { get: () => ({}), post: () => ({}) },
          batch: () => ({}),
          issue: () => "b1",
        },
        { network: "mainnet" },
      ),
      NotConfirmedError,
    );
    assert.equal(publicConfig({ network: "regtest" }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("A59: public readiness requires index, wallet, installation limits and the same tip across all peers", async () => {
  assert.equal((await new PublicWorld().runner.networks()).ok, true);
  const mutations: ((w: PublicWorld) => void)[] = [
    w => { w.status.production_ready = false; },
    w => { (w.status.seller as Record<string, unknown>).explicit_limits = false; },
    w => { ((w.status.seller as { spaces: unknown[] }).spaces).push({ space: "other" }); },
    w => { (w.status.installation_identity as Record<string, unknown>).descriptorHash = "bad"; },
    w => { (w.status.installation_identity as Record<string, unknown>).network = "regtest"; },
    w => { w.genesis = GENESIS.regtest; },
    w => { w.version = 310100; },
    w => { w.loaded = false; },
    w => { (w.index.txindex as Record<string, unknown>).synced = false; },
    w => { (w.index.txindex as Record<string, unknown>).best_block_height = 199; },
    w => { w.wallet.tip = 199; },
    w => { w.wallet.scanning = true; },
    w => { (w.spaced.tip as Record<string, unknown>).height = 199; },
    w => { (w.subs[0].tip as Record<string, unknown>).hash = "e".repeat(64); },
    w => { (w.subs[1].tip as Record<string, unknown>).height = 199; },
    w => { (w.status.chain as Record<string, unknown>).best_block_hash = "e".repeat(64); },
  ];
  for (const mutate of mutations) {
    const w = new PublicWorld();
    mutate(w);
    assert.equal((await w.runner.networks()).ok, false);
    await assert.rejects(w.runner.issue("b1", 3, "b1"), NotConfirmedError);
    assert.equal(
      w.calls.some(([method]) => ["issue", "resume", "rebroadcast", "broadcast-refund"].includes(method)),
      false,
    );
  }
});

test("A60: public issue, resume, rebroadcast and refund preserve fee, space and exact confirmation guards", async () => {
  const w = new PublicWorld();
  for (const rate of [undefined, null, 0, 1, 11, true]) {
    await assert.rejects(w.runner.issue("b1", rate, "b1"), NotConfirmedError);
  }
  await assert.rejects(w.runner.issue("b1", 3, "other"), NotConfirmedError);
  w.batch.space = "@other";
  await assert.rejects(w.runner.issue("b1", 3, "b1"), NotConfirmedError);
  w.batch.space = "@space";
  await w.runner.issue("b1", 3, "b1");
  assert.deepEqual(w.calls.filter(([m]) => m === "issue"), [["issue", ["b1", 3]]]);

  w.batch.state = "issuing";
  w.batch.fee_rate = null;
  await assert.rejects(w.runner.resume("b1", "b1"), NotConfirmedError);
  w.batch.fee_rate = 3;
  await assert.rejects(w.runner.resume("b1", "other"), NotConfirmedError);
  await w.runner.resume("b1", "b1");
  assert.deepEqual(w.calls.filter(([m]) => m === "resume"), [["resume", ["b1"]]]);

  w.batch.state = "broadcast_uncertain";
  w.batch.fee_rate = 11;
  await assert.rejects(w.runner.rebroadcast("b1", "b1"), NotConfirmedError);
  w.batch.fee_rate = 3;
  await assert.rejects(w.runner.rebroadcast("b1", "other"), NotConfirmedError);
  await w.runner.rebroadcast("b1", "b1");
  assert.deepEqual(w.calls.filter(([m]) => m === "rebroadcast"), [["rebroadcast", ["b1"]]]);

  for (const [confirm, txid] of [["other", "c".repeat(64)], ["group", null]] as const) {
    await assert.rejects(w.runner.broadcastRefund("group", confirm, txid), NotConfirmedError);
  }
  await w.runner.broadcastRefund("group", "group", "c".repeat(64));
  assert.equal(w.calls.filter(([m]) => m === "broadcast-refund").length, 1);
});

test("A61: explicit parent network binds offline recovery and cannot grant normal send capabilities", async (t) => {
  const inventory = {
    version: 1 as const,
    store: "mock",
    sourceSequence: 1,
    sequence: 2,
    tipHeight: 200,
    tipHash: "b".repeat(64),
    orders: [{ id: "o1", handle: "n@space", recipient: "mock", status: "requested" as const }],
    entries: [],
    spaces: [],
  };
  const store = new RecoveryInventoryRegistry(inventory, "main");
  assert.equal(store.status().chain.network, "main");
  assert.equal(store.journalOkCheck("o1"), false);

  const dummyController: RunnerControllerPeer = {
    operatorWallet: "w",
    capabilities: { attach_txid: false },
    btc: { call: () => ({}) },
    spaced: { call: () => ({}) },
    subs: { get: () => ({}), post: () => ({}) },
    subsRead: { get: () => ({}), post: () => ({}) },
    batch: () => ({ bid: "b1", state: "checkpointed", space: "@space" }),
    issue: () => "b1",
  };
  const r = new Runner(store, dummyController, { network: "mainnet", recoveryOnly: true });
  for (const action of [
    () => r.issue("b1", 3, "b1"),
    () => r.resume("b1", "b1"),
    () => r.rebroadcast("b1", "b1"),
    () => r.broadcastRefund("g", "g", "c".repeat(64)),
    () => r.prepare("@space"),
    () => r.refund("o1", "cancellation", "merchant"),
    () => r.publish("b1"),
    () => r.cancel("o1"),
  ]) {
    await assert.rejects(action(), /offline recovery/);
  }
  assert.throws(
    () => new Runner({ boundEntries: true, offlineRecovery: true, status: () => ({}) }, dummyController, { network: "mainnet", recoveryOnly: true }),
    NotConfirmedError,
  );

  // Store-owned controllerRecovery rejects mismatched network/paths before any controller execution.
  const f = await runtimeFixture(t);
  const maintenanceLock = f.config.database + ".maintenance.lock";
  writeFileSync(maintenanceLock, "", { mode: 0o600 });
  const mainRuntime = {
    ...f.config,
    version: 2 as const,
    network: "main" as const,
    maintenanceLock,
    installation: {
      genesis: GENESIS.main,
      descriptorHash: descriptorFingerprint({ descriptors: [{ desc: "tr(mock-public-expression/*)#fixture", active: true, internal: false }] }),
    },
  };
  const runnerConfigPath = join(f.root, "runner-mismatch.json");
  writeFileSync(runnerConfigPath, JSON.stringify({
    network: "regtest",
    store: {
      implementation: "typescript",
      url: "http://127.0.0.1:18952",
      operator_token_file: f.config.credentials.operator,
      db: f.config.database,
      journal_dir: f.config.journalDirectory,
    },
    controller: {
      dir: join(f.root, "controller"),
      journal_dir: join(f.root, "controller-journal"),
      operator_wallet: "fixture-wallet",
    },
    bitcoind: { url: f.config.core.url, cookie_file: f.config.core.cookiePath },
    spaced: { url: "http://127.0.0.1:9", cookie_file: join(f.root, "spaced-cookie") },
    subs: {
      url: "http://127.0.0.1:9",
      data_dir: join(f.root, "subs"),
      stop_command: ["/bin/true"],
      start_command: ["/bin/true"],
      capabilities: { attach_txid: false },
    },
    relay: { url: "http://127.0.0.1:9" },
    verifier: join(f.root, "verifier"),
  }), { mode: 0o600 });
  const { runControllerRecovery } = await import("../../src/runtime/controller-recovery.ts");
  await assert.rejects(runControllerRecovery(runnerConfigPath, mainRuntime, inventory), /networks differ/);
  assert.throws(() => controllerRecovery(mainRuntime, runnerConfigPath), /unavailable|networks differ/);
  assert.equal(f.calls.length, 0);
});

test("O193: shipped continuation requires one confirmed in-scope preparation and never issues", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "runner-continue-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "runner.json");
  writeFileSync(config, "{}");
  const w = new PublicWorld();
  const cli = (...args: string[]) => runRunnerCli([config, "continue", ...args],
    { build: () => w.runner, writeStdout: () => {} });
  for (const phase of ["frozen", "staged", "committed_local", "proved", "checkpointed"]) {
    w.batch.state = phase;
    assert.deepEqual((await w.runner.status()).preparation, phase === "checkpointed" ? undefined : { phase });
  }
  w.batch.state = "committed_local";
  w.batch.txid = null;
  for (const args of [[], ["b1"], ["b1", "--confirm", "b2"], ["b1", "--confirm", "b1", "extra"]])
    assert.equal(await cli(...args), 3);
  const attempt = () => cli("b1", "--confirm", "b1");
  w.batch.space = "@other";
  assert.equal(await attempt(), 3);
  w.batch.space = "@space";
  w.batch.state = "issuing";
  assert.equal(await attempt(), 3);
  w.batch.state = "committed_local";
  assert.equal(await attempt(), 0);
  assert.deepEqual(w.calls.filter(([name]) => ["issue", "continue", "resume"].includes(name)), [["continue", ["b1", "@space"]]]);
});
