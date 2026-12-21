import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Effect } from "effect";
import { credential } from "./entry-http-common.ts";
import { runtimeFixture } from "./runtime-fixture.ts";
import { sale, sends } from "./pilot-sale-fixture.ts";

test("A1: issuing requires a checkpointed batch and an exact batch ID", async (t) => {
  await sale(t, async w => {
    await w.step("commit"); await w.step("prove");
    await assert.rejects(w.confirm("issue"), /not an available checkpoint/);
    assert.equal(w.batch().state, "proved"); assert.equal(sends(w), 0);
    await w.confirm("continue");
    for (const tail of [[], ["--confirm", "b2"], ["--confirm", ""], ["--confirm", " b1"]]) {
      await assert.rejects(w.cli(["issue", "b1", "--fee-rate", "1", ...tail]), /not confirmed/);
      assert.equal(w.batch().state, "checkpointed"); assert.equal(w.proxy.control.creates, 0);
      assert.equal(sends(w), 0);
    }
  });
});

async function reviewedRefund(t: TestContext, run: (world: {
  id: string; sent: readonly unknown[]; call: (args: string[]) => Promise<{txid: string}>; txid: string;
  paths: readonly string[];
}) => Promise<void>) {
  await sale(t, async w => {
    await Effect.runPromise(w.store.setRefundDestination(w.tokens[0]!, "buyer-refund"));
    await Effect.runPromise(w.store.cancel(w.tokens[0]!));
    const refund = await Effect.runPromise(w.store.prepareOperatorRefund("o1", "cancellation", "buyer"));
    assert(refund.txid);
    const { root, config } = await runtimeFixture(t), path = join(root, "test-runtime.json");
    writeFileSync(config.credentials.operator, credential, { mode: 0o600 });
    writeFileSync(path, JSON.stringify({ ...config, listen: { ...config.listen, operator: Number(new URL(w.proxy.url).port) } }));
    const seller = fileURLToPath(new URL("../../src/seller.ts", import.meta.url));
    const call = async (args: string[]) => {
      const {stdout} = await promisify(execFile)(process.execPath, [seller, path, "broadcast-refund", refund.id, "--txid", refund.txid!, ...args], {timeout: 15_000});
      return JSON.parse(stdout) as {txid: string};
    };
    await run({ id: refund.id, txid: refund.txid, sent: w.f.sent, call, paths: w.proxy.control.paths });
  });
}
test("A2: missing or inexact group confirmation refuses before contacting the refund store", async (t) => {
  await reviewedRefund(t, async w => {
    const initial = w.paths.length;
    for (const args of [[], ["--confirm", "g2"], ["--confirm", w.id.toUpperCase()]]) {
      await assert.rejects(w.call(args), /seller command failed/);
      assert.equal(w.paths.length, initial); assert.equal(w.sent.length, 0);
    }
  });
});
test("A5: the seller command sends exactly the reviewed refund after exact group confirmation", async (t) => {
  await reviewedRefund(t, async w => {
    assert.equal((await w.call(["--confirm", w.id])).txid, w.txid);
    assert.equal(w.sent.length, 1);
    assert.deepEqual(w.paths, [`GET /operator/refunds/${w.id}`, `POST /operator/refunds/${w.id}/broadcast`]);
  });
});

test("A4: shipped issue accepts only a bounded reviewed fee and forwards that rate once", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    const confirm = ["--confirm", "b1"];
    for (const flags of [confirm, ["--fee-rate"], ["--fee-rate", "3"], ["--fee-rate", "0", ...confirm],
      ["--fee-rate", "5", ...confirm], ["--fee-rate", "1.5", ...confirm], ["--fee-rate", "-1", ...confirm],
      ["--fee-rate", "3", "--fee-rate", "3", ...confirm], ["--fee-rate", "3", ...confirm, ...confirm],
      ["--fee-rate", "3", "--confirm", "b2"], ["--fee-rate", "3", ...confirm, "--unknown", "2"]]) {
      await assert.rejects(w.cli(["issue", "b1", ...flags]), /invalid:|not confirmed|explicit.*fee|duplicate attended|unknown attended/);
      assert.equal(w.batch().state, "checkpointed");
    }
    await assert.rejects(w.cli(["issue", "b0", ...confirm, "--fee-rate", "3"]), /unknown attended controller batch/);
    for (const [minimum, maximum] of [[0, 4], [4, 3], [1, 100001]] as const) {
      Object.assign(w.config, { minimumFeeRateSatVb: minimum, maximumFeeRateSatVb: maximum }); w.save();
      await assert.rejects(w.cli(["issue", "b1", ...confirm, "--fee-rate", "3"]), /bounded issuance fee range/);
    }
    Object.assign(w.config, { space: "other", minimumFeeRateSatVb: 1, maximumFeeRateSatVb: 4 }); w.save();
    await assert.rejects(w.cli(["issue", "b1", ...confirm, "--fee-rate", "3"]), /different configured space/);
    w.config.space = "space"; w.save();
    assert.equal(w.proxy.control.creates, 0); assert.equal(sends(w), 0);
    const result = await w.cli(["issue", "b1", ...confirm, "--fee-rate", "3"]);
    assert.equal(result.state, "broadcast"); assert.equal(result.bid, "b1");
    assert.equal(w.batch().fee_rate, 3); assert.deepEqual(w.native.control.broadcastRates, [3]);
  });
});

test("A6: the TypeScript runner builds from host configuration without importing regtest harness modules", async (t) => {
  const { root } = await runtimeFixture(t);
  const runnerEntry = fileURLToPath(new URL("../../src/runner.ts", import.meta.url));
  const validConfig = (dir: string): Record<string, unknown> => ({
    network: "regtest",
    store: {
      implementation: "typescript",
      url: "http://127.0.0.1:18952",
      operator_token_file: join(dir, "operator-token"),
      db: join(dir, "store.db"),
      journal_dir: join(dir, "store-journal"),
    },
    controller: {
      dir: join(dir, "controller"),
      journal_dir: join(dir, "controller-journal"),
      operator_wallet: "made-up-wallet",
    },
    bitcoind: { url: "http://127.0.0.1:18443", cookie_file: join(dir, "core.cookie") },
    spaced: { url: "http://127.0.0.1:7224", cookie_file: join(dir, "spaced.cookie") },
    subs: {
      url: "http://127.0.0.1:7777",
      data_dir: join(dir, "subs"),
      stop_command: ["/bin/true", "stop"],
      start_command: ["/bin/true", "start"],
      capabilities: { attach_txid: false },
    },
    relay: { url: "http://127.0.0.1:18112" },
    verifier: join(dir, "verifier"),
  });

  const cfgPath = join(root, "runner.json");
  writeFileSync(cfgPath, JSON.stringify(validConfig(root)), { mode: 0o600 });
  const probeScript = [
    'import { readFileSync } from "node:fs";',
    'import { pathToFileURL } from "node:url";',
    'const mod = await import(pathToFileURL(process.argv[1]).href);',
    'const r = mod.buildRunnerFromHostConfig(JSON.parse(readFileSync(process.argv[2], "utf8")));',
    'try {',
    '  const loaded = (process.moduleLoadList ?? []).filter(m => m.includes("regtest"));',
    '  process.stdout.write(JSON.stringify({ harness: loaded, wallet: r.controller.operatorWallet, caps: r.controller.capabilities }));',
    '} finally { r.close(); }',
  ].join("\n");
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", probeScript, runnerEntry, cfgPath], { timeout: 20_000 });
  assert.deepEqual(JSON.parse(stdout), {
    harness: [],
    wallet: "made-up-wallet",
    caps: { attach_txid: false },
  });

  const { buildRunnerFromHostConfig } = await import("../../src/runner.ts");
  const { readdirSync } = await import("node:fs");
  const DROP = Symbol("drop");
  const mutations: readonly [string, Record<string, unknown>][] = [
    ["another network", { network: "mainnet" }],
    ["no network", { network: DROP }],
    ["no subs stop command", { subs__stop_command: DROP }],
    ["a shell string as the stop command", { subs__stop_command: "systemctl stop subs" }],
    ["no stated capability", { subs__capabilities: DROP }],
    ["a capability that isn't true or false", { subs__capabilities: { attach_txid: "yes" } }],
    ["no operator wallet", { controller__operator_wallet: DROP }],
    ["no relay", { relay: DROP }],
    ["a null verifier", { verifier: null }],
    ["an empty verifier", { verifier: "" }],
    ["a numeric data directory", { subs__data_dir: 5 }],
    ["an empty operator wallet", { controller__operator_wallet: "" }],
    ["a URL without a scheme", { subs__url: "127.0.0.1:7777" }],
    ["a URL of another scheme", { bitcoind__url: "ftp://127.0.0.1" }],
    ["a URL with credentials", { spaced__url: "http://user:made-up@127.0.0.1:7224" }],
    ["a URL with a bad port", { relay__url: "http://127.0.0.1:99999" }],
    ["a negative timeout", { subs__command_timeout: -1 }],
    ["a timeout as text", { subs__ready_timeout: "120" }],
    ["a timeout as true", { subs__ready_timeout: true }],
    ["an empty argument", { subs__start_command: ["systemctl", ""] }],
    ["a store path as a number", { store__db: 3 }],
  ];
  for (const [label, over] of mutations) {
    const candidate = structuredClone(validConfig(root)) as Record<string, unknown>;
    for (const [key, val] of Object.entries(over)) {
      const parts = key.split("__");
      let cursor: Record<string, unknown> = candidate;
      for (let i = 0; i < parts.length - 1; i++) cursor = cursor[parts[i]!] as Record<string, unknown>;
      const leaf = parts.at(-1)!;
      if (val === DROP) delete cursor[leaf];
      else cursor[leaf] = val;
    }
    const before = readdirSync(root).sort();
    assert.throws(() => buildRunnerFromHostConfig(candidate), label);
    assert.deepEqual(readdirSync(root).sort(), before, label);
  }
});

test("A10: nothing runs unless every independently configured component agrees on the network and chain", async (t) => {
  const { root } = await runtimeFixture(t);
  const { Runner, runRunnerCli } = await import("../../src/runner.ts");
  const cfgPath = join(root, "runner-a10.json");
  writeFileSync(cfgPath, JSON.stringify({ network: "regtest" }), { mode: 0o600 });

  interface StandState {
    btcInfo: { chain: string; blocks: number; bestblockhash: string };
    spacedInfo: (() => unknown) | { network: string; tip: { hash: string; height: number } };
    subs: Record<"write" | "read", { wallet: string; spaced: { network: string; tip: { hash: string; height: number } } }>;
    storeChain: Record<string, unknown>;
    calls: [string, string][];
  }
  const makeStand = (): StandState => ({
    btcInfo: { chain: "regtest", blocks: 200, bestblockhash: "made-up-best-block" },
    spacedInfo: { network: "regtest", tip: { hash: "made-up-spaced-tip", height: 199 } },
    subs: {
      write: { wallet: "made-up-wallet", spaced: { network: "regtest", tip: { hash: "made-up-spaced-tip", height: 199 } } },
      read: { wallet: "made-up-wallet", spaced: { network: "regtest", tip: { hash: "made-up-spaced-tip", height: 199 } } },
    },
    storeChain: { network: "regtest", best_block_hash: "made-up-best-block", blocks: 200 },
    calls: [],
  });
  const buildStandRunner = (stand: StandState) => {
    const subsClient = (which: "write" | "read") => ({
      get(path: string) {
        assert.equal(path, "/rpc/endpoints");
        return { wallet: stand.subs[which].wallet };
      },
      post(path: string, body?: unknown) {
        if (path === "/rpc/spaced" && JSON.stringify(body) === JSON.stringify({ method: "getserverinfo", params: [] })) {
          return { result: stand.subs[which].spaced };
        }
        stand.calls.push(["subs " + which, path]);
        return {};
      },
    });
    return new Runner(
      {
        boundEntries: true,
        status: () => ({ chain: stand.storeChain }),
        broadcast: gid => { stand.calls.push(["broadcast", gid]); return { gid, acknowledged: true }; },
      },
      {
        operatorWallet: "made-up-wallet",
        capabilities: { attach_txid: false },
        btc: {
          call(method: string, ...params: unknown[]) {
            if (method === "getblockchaininfo") return stand.btcInfo;
            if (method === "getblockheader") {
              const hash = params[0];
              if (hash !== "made-up-best-block" && hash !== "made-up-spaced-tip") throw Error("Block not found");
              return { confirmations: 1 };
            }
            throw Error(`unexpected btc method ${method}`);
          },
        },
        spaced: {
          call(method: string) {
            if (method === "getserverinfo") {
              return typeof stand.spacedInfo === "function" ? stand.spacedInfo() : stand.spacedInfo;
            }
            throw Error(`unexpected spaced method ${method}`);
          },
        },
        subs: subsClient("write"),
        subsRead: subsClient("read"),
        batch: bid => ({ bid, space: "@space", state: "checkpointed", txid: null }),
        issue: bid => { stand.calls.push(["issue", bid]); return bid; },
      },
      { network: "regtest" },
    );
  };
  const invoke = async (stand: StandState, argv: string[]) => {
    const lines: string[] = [];
    const code = await runRunnerCli([cfgPath, ...argv], {
      build: () => buildStandRunner(stand),
      writeStdout: line => lines.push(line),
    });
    return { code, out: JSON.parse(lines.join("\n")) as Record<string, unknown> };
  };

  const faults: readonly [string, (s: StandState) => void][] = [
    ["bitcoind on main", s => { s.btcInfo = { ...s.btcInfo, chain: "main" }; }],
    ["spaced on mainnet", s => { s.spacedInfo = { network: "mainnet", tip: { hash: "made-up-spaced-tip", height: 199 } }; }],
    ["spaced on another chain", s => { s.spacedInfo = { network: "regtest", tip: { hash: "made-up-other-tip", height: 10 } }; }],
    ["subs writes on mainnet", s => { s.subs.write.spaced.network = "mainnet"; }],
    ["subs reads on mainnet", s => { s.subs.read.spaced.network = "mainnet"; }],
    ["subs writes on another regtest chain", s => { s.subs.write.spaced.tip = { hash: "made-up-other-regtest-tip", height: 50 }; }],
    ["subs reads on another regtest chain", s => { s.subs.read.spaced.tip = { hash: "made-up-other-regtest-tip", height: 50 }; }],
    ["subs writing with another wallet", s => { s.subs.write.wallet = "made-up-other"; }],
    ["subs reading with another wallet", s => { s.subs.read.wallet = "made-up-other"; }],
    ["store on main", s => { s.storeChain.network = "main"; }],
    ["store on another chain", s => { s.storeChain = { ...s.storeChain, best_block_hash: "made-up-other-block" }; }],
    ["store with no chain", s => { s.storeChain = {}; }],
  ];
  for (const [label, mutate] of faults) {
    for (const argv of [
      ["issue", "b1", "--confirm", "b1"],
      ["broadcast-refund", "g1", "--txid", "a".repeat(64), "--confirm", "g1"],
    ]) {
      const stand = makeStand();
      mutate(stand);
      const { code, out } = await invoke(stand, argv);
      assert.equal(code, 3, label);
      assert.match(String(out.refused), /network check failed, nothing was done/, label);
      assert.deepEqual(stand.calls, [], label);
    }
  }

  const healthy = makeStand();
  const okRun = await invoke(healthy, ["issue", "b1", "--confirm", "b1"]);
  assert.equal(okRun.code, 0);
  assert.deepEqual(healthy.calls, [["issue", "b1"]]);

  const unreachable = makeStand();
  unreachable.spacedInfo = () => { throw new Error("ECONNREFUSED"); };
  const downRun = await invoke(unreachable, ["issue", "b1", "--confirm", "b1"]);
  assert.equal(downRun.code, 3);
  assert.deepEqual(unreachable.calls, []);
  assert.match(String(downRun.out.refused), /didn't answer/);
});

test("A11: resume and rebroadcast validate batch state before prompting and require exact batch confirmation", async () => {
  const { Runner, NotConfirmedError } = await import("../../src/runner.ts");
  const madeUpTxid = "c".repeat(64);
  const rows: Record<string, Record<string, unknown>> = {
    b1: { bid: "b1", space: "@a", members: ["o1"], state: "issuing", txid: null, attempted: 0, intent: 1, ancestors: "[]" },
    b2: { bid: "b2", space: "@a", members: ["o2"], state: "broadcast", txid: madeUpTxid, raw: "02" + madeUpTxid, attempted: 1, intent: 1, ancestors: "[]" },
  };
  const sent: [string, string][] = [];
  const makeRunner = (ask?: ((prompt: string) => string) | null) => new Runner(
    { boundEntries: true, status: () => ({ chain: { network: "regtest", best_block_hash: "b".repeat(64), blocks: 10 } }) },
    {
      operatorWallet: "made-up-wallet",
      capabilities: { attach_txid: false },
      btc: {
        call: (method, ...params) => {
          if (method === "getmempoolentry") {
            if (params[0] === madeUpTxid) return { time: 1, height: 10 };
            throw Object.assign(Error("RPC getmempoolentry rejected"), { rpcCode: -5, rpcMessage: "Transaction not in mempool" });
          }
          return {};
        },
      },
      spaced: { call: () => ({}) },
      subs: { get: () => ({}), post: () => ({}) },
      subsRead: { get: () => ({}), post: () => ({}) },
      batch: bid => structuredClone(rows[bid]!),
      issue: bid => bid,
      resume: bid => { sent.push(["resume", bid]); return bid; },
      rebroadcastCommitment: bid => { sent.push(["rebroadcast", bid]); return madeUpTxid; },
    },
    { network: "regtest", ask: ask ?? null },
  );

  for (const [command, bid] of [["resume", "b1"], ["rebroadcast", "b2"]] as const) {
    for (const [given, ask] of [
      [null, null],
      ["b9", null],
      [null, () => "b9"],
      ["", null],
      [bid.toUpperCase(), null],
    ] as const) {
      await assert.rejects(
        command === "resume" ? makeRunner(ask).resume(bid, given) : makeRunner(ask).rebroadcast(bid, given),
        (err: unknown) => err instanceof NotConfirmedError && /nothing was sent/.test(err.message),
      );
      assert.deepEqual(sent, []);
    }
  }

  // Only a batch issuing and never sent resumes, and only a batch with a known txid rebroadcasts; both refuse before asking.
  rows.b1!.attempted = 1;
  const asked: string[] = [];
  await assert.rejects(makeRunner(prompt => { asked.push(prompt); return "b1"; }).resume("b1", "b1"), NotConfirmedError);
  await assert.rejects(makeRunner(prompt => { asked.push(prompt); return "b1"; }).rebroadcast("b1", "b1"), NotConfirmedError);
  assert.deepEqual(sent, []);
  assert.deepEqual(asked, []);

  rows.b1!.attempted = 0;
  await makeRunner().resume("b1", "b1");
  await makeRunner(() => "b2\n").rebroadcast("b2");
  assert.deepEqual(sent, [["resume", "b1"], ["rebroadcast", "b2"]]);
});

test("shipped runner CLI executes status, prepare, issue, refund, broadcast-refund, and fresh-host restore through default host adapters", async t => {
  const { createServer } = await import("node:http");
  const { mkdirSync, rmSync } = await import("node:fs");
  const { readNative } = await import("./controller-preparation-native.ts");
  const { scripts } = await import("./controller-rebuild-fixture.ts");
  const { payment } = await import("./application-fixture.ts");
  const { tipHash } = await import("./refund-sending-fixture.ts");

  await sale(t, async w => {
    w.f.adapters.chainStatus = Effect.succeed({ network: "regtest" as const, blocks: w.f.node.tip, best_block_hash: tipHash });
    const rpcCookie = join(w.f.root, "rpc.cookie");
    writeFileSync(rpcCookie, "fixture:made-up-rpc-cookie\n", { mode: 0o600 });
    const delegateTxid = "d".repeat(64);
    const rpcServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: unknown; method: string; params?: unknown[] };
      const nativeState = readNative(w.f.root);
      const spState = nativeState.spaces["@space"]!;
      let result: unknown = null;
      let error: unknown = null;
      switch (body.method) {
        case "getblockchaininfo":
          result = { chain: "regtest", blocks: w.f.node.tip, headers: w.f.node.tip, bestblockhash: tipHash, initialblockdownload: false };
          break;
        case "getblockheader":
          result = { hash: body.params?.[0], height: w.f.node.tip, confirmations: 1 };
          break;
        case "getblockcount":
          result = w.f.node.tip;
          break;
        case "getserverinfo":
          result = { network: "regtest", tip: { hash: tipHash, height: w.f.node.tip } };
          break;
        case "getdelegation":
          result = "num-delegate-1";
          break;
        case "getnum":
          result = { txid: delegateTxid, n: 0, spent: false };
          break;
        case "getcommitment":
          result = null;
          break;
        case "gettxspendingprevout": {
          const outputs = Array.isArray(body.params?.[0]) ? body.params[0] as { txid?: unknown; vout?: unknown }[] : [];
          result = outputs.map(o => ({
            txid: o.txid,
            vout: o.vout,
            ...(spState.txid && o.txid === delegateTxid && o.vout === 0 ? { spendingtxid: spState.txid } : {}),
          }));
          break;
        }
        case "getmempoolentry":
          if (spState.txid && body.params?.[0] === spState.txid) result = { time: 1, height: w.f.node.tip };
          else error = { code: -5, message: "Transaction not in mempool" };
          break;
        case "getrawmempool":
          result = spState.txid ? [spState.txid] : [];
          break;
        case "getrawtransaction": {
          const txid = String(body.params?.[0] ?? "");
          const verbose = Boolean(body.params?.[1]);
          if (txid === spState.txid && spState.raw) {
            result = verbose
              ? {
                  txid,
                  hex: spState.raw,
                  vin: [{ txid: delegateTxid, vout: 0 }],
                  vout: spState.root ? [{ n: 0, value: 0, scriptPubKey: { hex: "6a5220" + spState.root } }] : [],
                }
              : spState.raw;
          } else if (txid === delegateTxid && verbose) {
            result = { txid: delegateTxid, hex: "02" + delegateTxid, blockhash: tipHash, confirmations: 6, vin: [], vout: [] };
          } else {
            error = { code: -5, message: "No such mempool or blockchain transaction" };
          }
          break;
        }
        default:
          error = { code: -32601, message: `unsupported method ${body.method}` };
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result, error }));
    });
    await new Promise<void>(r => rpcServer.listen(0, "127.0.0.1", () => r()));
    t.after(() => new Promise<void>(r => { rpcServer.closeAllConnections(); rpcServer.close(() => r()); }));
    const addr = rpcServer.address();
    assert(addr && typeof addr === "object");
    const rpcUrl = `http://127.0.0.1:${addr.port}`;

    const ctrlDir = join(w.f.root, "real-runner-controller");
    const ctrlJournalDir = join(w.f.root, "real-runner-journal");
    const snapDir = join(w.f.root, "real-runner-snapshots");
    const tokenFile = join(w.f.root, "real-runner-operator-token");
    writeFileSync(tokenFile, credential, { mode: 0o600 });
    const subsControl = fileURLToPath(new URL("./subs-control.mjs", import.meta.url));
    const runnerEntry = fileURLToPath(new URL("../../src/runner.ts", import.meta.url));
    mkdirSync(join(w.f.root, "lifecycle"), { recursive: true, mode: 0o755 });
    const maintLock = join(w.f.root, "lifecycle/maintenance.lock");
    writeFileSync(maintLock, "", { mode: 0o644 });
    const runnerCfgPath = join(w.f.root, "real-runner.json");
    writeFileSync(
      runnerCfgPath,
      JSON.stringify({
        version: 2,
        network: "regtest",
        maintenance_lock: maintLock,
        store: {
          implementation: "typescript",
          url: w.proxy.url,
          operator_token_file: tokenFile,
          db: w.f.config.database,
          journal_dir: w.f.config.journalDirectory,
        },
        controller: {
          dir: ctrlDir,
          journal_dir: ctrlJournalDir,
          journal_name: "runner",
          operator_wallet: "made-up-wallet",
          snapshot_dir: snapDir,
        },
        bitcoind: { url: rpcUrl, cookie_file: rpcCookie },
        spaced: { url: rpcUrl, cookie_file: rpcCookie },
        subs: {
          url: w.native.url,
          write_url: w.native.url,
          data_dir: join(w.f.root, "subs-data"),
          stop_command: [process.execPath, subsControl, w.f.root, w.native.url, "stop"],
          start_command: [process.execPath, subsControl, w.f.root, w.native.url, "start"],
          command_timeout: 10,
          ready_timeout: 10,
          capabilities: { attach_txid: true },
        },
        relay: { url: w.native.url },
        verifier: "/bin/false",
      }),
      { mode: 0o600 },
    );

    const runCli = async (args: string[], expectCode = 0) => {
      try {
        const { stdout } = await promisify(execFile)(process.execPath, [runnerEntry, runnerCfgPath, ...args], { timeout: 30_000 });
        assert.equal(expectCode, 0, stdout);
        return JSON.parse(stdout) as Record<string, any>;
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        assert.equal(e.code, expectCode, `unexpected exit ${e.code}: ${e.stdout ?? ""} ${e.stderr ?? ""}`);
        return JSON.parse(e.stdout ?? "{}") as Record<string, any>;
      }
    };

    // 1. Normal CLI status
    const initialStatus = await runCli(["status"]);
    assert.equal(initialStatus.networks.ok, true);
    assert.deepEqual(initialStatus.orders.converted, ["o1", "o2"]);

    // 2. Normal CLI prepare @space -> checkpointed
    const prepared = await runCli(["prepare", "@space"]);
    assert.equal(prepared.bid, "b1");
    assert.equal(prepared.state, "checkpointed");
    assert.deepEqual(prepared.members, ["o1", "o2"]);

    // 3. Normal CLI issue b1 --fee-rate 2 --confirm b1 -> broadcast
    const issued = await runCli(["issue", "b1", "--fee-rate", "2", "--confirm", "b1"]);
    assert.equal(issued.bid, "b1");
    assert.equal(issued.state, "broadcast");
    assert.ok(typeof issued.txid === "string" && issued.txid.length === 64);
    assert.deepEqual(w.native.control.broadcastRates, [2]);

    // 4. Normal CLI refund + broadcast-refund on a cancelled paid order o3
    const [, , thirdKey] = scripts(3);
    const o3 = await Effect.runPromise(
      Effect.gen(function* () {
        yield* w.store.listName("n2@space", 10_000);
        const req = yield* w.store.request({ handle: "n2@space", script_pubkey: thirdKey! });
        yield* w.store.quote(req.token);
        w.f.node.outputs = [...w.f.node.outputs, { ...payment(3, 10_000, 6), outpoint: "3".padStart(64, "0") + ":0" }];
        yield* w.store.observe();
        yield* w.store.setRefundDestination(req.token, "buyer-refund-dest");
        yield* w.store.cancel(req.token);
        return req;
      }),
    );
    assert.ok(o3.token);
    const refundPrepared = await runCli(["refund", "o3", "--kind", "cancellation", "--cause", "buyer"]);
    assert.equal(refundPrepared.oid, "o3");
    assert.ok(typeof refundPrepared.gid === "string" && typeof refundPrepared.txid === "string");
    const refundBroadcast = await runCli([
      "broadcast-refund",
      String(refundPrepared.gid),
      "--txid",
      String(refundPrepared.txid),
      "--confirm",
      String(refundPrepared.gid),
    ]);
    assert.equal(refundBroadcast.txid, refundPrepared.txid);
    assert.equal(w.f.sent.length, 1);

    // 5. Simulate replacement-host loss of controller.db + subs-data, verify guard, then run normal CLI restore
    rmSync(ctrlDir, { recursive: true, force: true });
    rmSync(join(w.f.root, "subs-data"), { recursive: true, force: true });

    const refusedBeforeRestore = await runCli(["issue", "b1", "--fee-rate", "2", "--confirm", "b1"], 3);
    assert.match(String(refusedBeforeRestore.refused), /run restore first/);

    const restored = await runCli(["restore"]);
    assert.equal(restored.subs_copied, true);
    assert.equal(restored.batches, 1);
    assert.equal(restored.recovery.state, "reconciling");

    const postRestoreStatus = await runCli(["status"]);
    assert.equal(postRestoreStatus.batches.length, 1);
    assert.equal(postRestoreStatus.batches[0].bid, "b1");
    assert.equal(postRestoreStatus.batches[0].state, "broadcast");
    assert.equal(postRestoreStatus.batches[0].txid, issued.txid);
  });
});
