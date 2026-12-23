import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Effect } from "effect";
import { inventory, proofHash, type RecoveryInventory } from "../../src/application/reconciliation-records.ts";
import { restoreApplication } from "../../src/application/recovery.ts";
import { SalesStore } from "../../src/application/store.ts";
import { serveOperator } from "../../src/application/operator-http.ts";
import { BatchDatabase } from "../../src/controller/database.ts";
import { ControllerError } from "../../src/controller/errors.ts";
import { RecoveryInventoryRegistry } from "../../src/controller/host.ts";
import { BoundController } from "../../src/controller/issuance.ts";
import { FileControllerJournal, latest } from "../../src/controller/journal.ts";
import { HttpRpcPeer, mempoolEntry, mempoolSpender, type RpcClientPeer } from "../../src/controller/chain-rpc.ts";
import { buildHostControllerPorts } from "../../src/controller/host-adapters.ts";
import type { ControllerPorts } from "../../src/controller/ports.ts";
import { batch as validBatch, type Batch } from "../../src/controller/records.ts";
import {
  RecoveryHostController,
  RESTORE_REQUIRED_MESSAGE,
  type UnmanagedStoreRegistry,
} from "../../src/controller/recovery-host.ts";
import { validateSnapshot } from "../../src/runtime/controller-recovery.ts";
import { controllerRecovery } from "../../src/runtime/reconciliation.ts";
import { DurableStore } from "../../src/storage/store.ts";
import { use } from "./application-fixture.ts";
import { checkpoint, put } from "./controller-port-fixture.ts";
import { readNative } from "./controller-preparation-native.ts";
import { scripts } from "./controller-rebuild-fixture.ts";
import { credential } from "./entry-http-common.ts";
import { sale, sends } from "./pilot-sale-fixture.ts";
import { recovered } from "./recovery-fixture.ts";
import { tipHash } from "./refund-sending-fixture.ts";
import { NotConfirmedError, Runner, runRunnerCli, type RunnerControllerPeer } from "../../src/runner.ts";

const executeFile = promisify(execFile);
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const scoped = <A, E>(effect: Effect.Effect<A, E, import("effect").Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));

const absentMessage = "No such mempool or blockchain transaction";
const absentTransaction = () => Object.assign(Error("RPC getrawtransaction rejected"), { rpcCode: -5, rpcMessage: absentMessage });
const absentMempoolEntry = () => Object.assign(Error("RPC getmempoolentry rejected"), { rpcCode: -5, rpcMessage: "Transaction not in mempool" });

function recoveryPorts(root: string, peer: RpcClientPeer) {
  const url = "http://127.0.0.1:1";
  const node = { url, cookie_file: join(root, "cookie") };
  const subs = { get: () => { throw Error("unused"); }, post: () => { throw Error("unused"); } };
  return buildHostControllerPorts({
    store: { url, operator_token_file: join(root, "token"), db: join(root, "store"), journal_dir: root },
    controller: { dir: root, journal_dir: root, operator_wallet: "fixture", snapshot_dir: join(root, "snapshots") },
    bitcoind: node, spaced: node, relay: { url }, verifier: "/bin/false",
    subs: { url, data_dir: root, start_command: ["/bin/false"], stop_command: ["/bin/false"], capabilities: { attach_txid: true } },
  }, { btc: peer, spaced: peer, subs, subsRead: subs });
}

test("O98: host readback binds the candidate, delegate outpoint and encoded commitment root", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "controller-readback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = "a".repeat(64), input = "b".repeat(64), commitment = "c".repeat(64);
  let script = "6a5220" + commitment, txid = id;
  const readback = recoveryPorts(root, {
    call(method, ...params) {
      if (method === "gettxspendingprevout") {
        assert.deepEqual(params[1], { mempool_only: true });
        const outputs = params[0] as { txid: string; vout: number }[];
        return outputs.map(o => ({ txid: o.txid, vout: o.vout, ...(o.txid === input && o.vout === 2 ? { spendingtxid: id } : {}) }));
      }
      if (method === "walletlisttransactions") return [{ txid: id }];
      assert.equal(method, "getrawtransaction");
      return { txid, vin: [{ txid: input, vout: 2 }], vout: [{ scriptPubKey: { hex: script } }] };
    },
  }).readback!;
  const mempool = () => run(readback.mempoolSpendWithRoot(input + ":2", commitment));
  const wallet = () => run(readback.walletSpendWithRoot(input + ":2", commitment));
  assert.deepEqual(await mempool(), { txid: id, location: "mempool" });
  assert.equal((await wallet())[0]?.rootSeen, true);
  assert.equal(await run(readback.mempoolSpendWithRoot(input + ":1", commitment)), null);
  script = "6a20" + commitment;
  assert.equal((await mempool())?.location, "mempool_spend_without_root");
  assert.equal((await wallet())[0]?.rootSeen, false);
  txid = input;
  await assert.rejects(mempool(), /invalid broadcast readback evidence/);
  await assert.rejects(wallet(), /invalid broadcast readback evidence/);

  // Paginated wallet history past 100 rows finds late spends and skips explicit Core -5 absent entries.
  const padded = Array.from({ length: 150 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
  const absentId = padded[0]!, coinbaseId = padded[1]!, lateSpend = padded[149]!;
  const pages: [number, number][] = [];
  const paginated = recoveryPorts(root, {
    call(method, ...params) {
      if (method === "walletlisttransactions") {
        const count = Number(params[1]), skip = Number(params[2]);
        pages.push([count, skip]);
        return padded.slice(skip, skip + count).map(entry => ({ txid: entry }));
      }
      assert.equal(method, "getrawtransaction");
      const requested = String(params[0]);
      if (requested === absentId) throw absentTransaction();
      if (requested === coinbaseId) return { txid: coinbaseId, vin: [{ coinbase: "0100" }], vout: [{ scriptPubKey: { hex: "51" } }] };
      if (requested === lateSpend) {
        return { txid: lateSpend, vin: [{ txid: input, vout: 2 }], vout: [{ scriptPubKey: { hex: "6a5220" + commitment } }] };
      }
      return { txid: requested, vin: [{ txid: "9".repeat(64), vout: 0 }], vout: [{ scriptPubKey: { hex: "51" } }] };
    },
  }).readback!;
  const found = await run(paginated.walletSpendWithRoot(input + ":2", commitment));
  assert.deepEqual(pages, [[100, 0], [100, 100]]);
  assert.deepEqual(found, [{ txid: lateSpend, blockHeight: null, rootSeen: true, events: null }]);

  // Wallet history exceeding 100,000 rows refuses rather than silently truncating.
  const oversized = recoveryPorts(root, {
    call(method) {
      assert.equal(method, "walletlisttransactions");
      return Array.from({ length: 100 }, () => ({ txid: id }));
    },
  }).readback!;
  await assert.rejects(run(oversized.walletSpendWithRoot(input + ":2", commitment)), /exceeds recovery inspection limit/);

  // Targeted mempoolEntry and mempoolSpender fail closed on non-absence RPC errors or malformed responses.
  assert.equal(await mempoolEntry({ call: () => ({ time: 1 }) }, id), true);
  assert.equal(await mempoolEntry({ call: () => { throw absentMempoolEntry(); } }, id), false);
  await assert.rejects(mempoolEntry({ call: () => { throw Object.assign(Error("bad"), { rpcCode: -8, rpcMessage: "Invalid parameter" }); } }, id), /bad/);
  await assert.rejects(mempoolEntry({ call: () => { throw Object.assign(Error("bad"), { rpcCode: -5, rpcMessage: "Block not found" }); } }, id), /bad/);
  await assert.rejects(mempoolEntry({ call: () => ({}) }, "not-a-txid"), /invalid mempool transaction identity/);
  await assert.rejects(mempoolSpender({ call: () => [{ txid: input, vout: 2, blockhash: "f".repeat(64) }] }, input + ":2"), /invalid mempool prevout response/);
  await assert.rejects(mempoolSpender({ call: () => [] }, input + ":2"), /invalid mempool prevout response/);
});

test("A15: host readback distinguishes typed Core absence from index, transport and spaced errors", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "controller-rpc-"));
  const cookie = join(root, "cookie");
  writeFileSync(cookie, "fixture:local");
  let code = -5, message = absentMessage, wrongId = false, oversized = false, empty = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id } = JSON.parse(body);
    if (oversized) res.setHeader("content-length", 16 * 1024 * 1024 + 1);
    res.end(JSON.stringify({ id: wrongId ? id + 1 : id, ...(empty ? { result: null } : { error: { code, message } }) }));
  });
  t.after(() => { server.close(); server.closeAllConnections(); rmSync(root, { recursive: true, force: true }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const peer = new HttpRpcPeer("http://127.0.0.1:" + address.port, cookie);
  const ports = recoveryPorts(root, peer);
  const position = () => run(ports.rebroadcast!.transactionPosition("a".repeat(64)));
  const commitment = () => run(ports.readback!.onchainCommitment("@a", "e".repeat(64)));
  await assert.rejects(peer.call("getrawtransaction"), { rpcCode: -5, rpcMessage: absentMessage });
  assert.equal(await position(), null);
  await assert.rejects(commitment(), /RPC getcommitment rejected/);
  empty = true;
  assert.equal(await commitment(), null);
  await assert.rejects(position(), /invalid RPC response/);
  empty = false;
  for (message of ["Block not found", "No such mempool transaction. Use -txindex or provide a block hash",
    "No such mempool transaction. Blockchain transactions are still in the process of being indexed"]) {
    await assert.rejects(position(), /RPC getrawtransaction rejected/);
  }
  message = absentMessage + ". Use gettransaction for wallet transactions.";
  assert.equal(await position(), null);
  code = -1;
  await assert.rejects(position(), /RPC getrawtransaction rejected/);
  code = -5;
  wrongId = true;
  await assert.rejects(position(), /identity differs/);
  wrongId = false;
  oversized = true;
  await assert.rejects(position(), /byte bound/);
  const untyped = recoveryPorts(root, { call: () => { throw Error(absentMessage); } });
  await assert.rejects(run(untyped.rebroadcast!.transactionPosition("a".repeat(64))), /No such mempool/);
});

test("A15: unconfirmed commitment ancestors are journaled parents-first and rebroadcast before the commitment", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "controller-recovery-a15-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "controller.db");
  const journalDir = join(root, "journal");
  mkdirSync(journalDir, { recursive: true });
  new BatchDatabase(dbPath).close();

  const t0 = "0".repeat(64);
  const t2 = "2".repeat(64);
  const t3 = "3".repeat(64);
  const t4 = "4".repeat(64);
  const raw2 = "02" + t2;
  const raw3 = "02" + t3;
  const raw4 = "02" + t4;
  const memberScript = scripts(1)[0]!;
  const entryKey = "5".repeat(32);
  const delegate = "d".repeat(64) + ":0";

  const seeded = {
    ...checkpoint({ bid: "b4", space: "@a", members: ["o5"], root: "e".repeat(64) }),
    state: "broadcast" as const,
    txid: t4,
    raw: null,
    ancestors: null,
    intent: 1,
    attempted: 1,
    delegate_in: delegate,
    entry_key: entryKey,
  };
  put(dbPath, seeded);
  const journal = new FileControllerJournal(journalDir, "runner");
  journal.append(seeded);

  // t4 spends from unconfirmed t3 and confirmed t0; t3 spends from unconfirmed t2; t2 spends from confirmed t0.
  const txs: Record<string, number | null | undefined> = { [t0]: 400, [t2]: null, [t3]: null, [t4]: null };
  const vins: Record<string, string[]> = {
    [t4]: [t3, t0],
    [t3]: [t2],
    [t2]: [t0],
  };
  const raws: Record<string, string> = { [t0]: "02" + t0, [t2]: raw2, [t3]: raw3, [t4]: raw4 };
  const sentRaw: string[] = [];

  let fault = "";
  const host = recoveryPorts(root, {
    call(method, ...params) {
      const id = String(params[0]);
      if (method === "getmempoolentry") {
        if (txs[id] === null) return { time: 1, height: 400 };
        throw absentMempoolEntry();
      }
      if (method === "sendrawtransaction") {
        sentRaw.push(id);
        txs[id.slice(2)] = null;
        return id.slice(2);
      }
      if (method === "getblockheader") return { hash: id, height: 400, confirmations: 101 };
      assert.equal(method, "getrawtransaction");
      if (!(id in txs) || (id === t2 && fault === "absent")) throw absentTransaction();
      if (id === t2 && fault === "transport") throw Error("lost parent read");
      if (!params[1]) return raws[id];
      if (id === t0) return { txid: id, blockhash: "f".repeat(64), confirmations: fault === "missing" ? undefined : 101 };
      return {
        txid: id === t2 && fault === "wrong" ? t3 : id,
        hex: id === t2 && fault === "bytes" ? "a" : raws[id],
        vin: (vins[id] ?? []).map(txid => ({
          txid: fault === "cycle" && id === t2 ? t4 : txid,
          vout: fault === "outpoint" ? 2 ** 32 : 0,
        })),
      };
    },
  });

  const runController = <A>(work: (c: BoundController) => Effect.Effect<A, unknown>): Promise<A> => {
    const ports: ControllerPorts = {
      registry: {
        boundEntries: true,
        failing: () => Effect.succeed([]),
        lookup: () => Effect.succeed({
          found: true as const,
          entry: entryKey,
          root: "e".repeat(64),
          oids: ["o5"],
          phase: "armed" as const,
          delegate,
          acknowledged: true,
          batchable: false,
        }),
        enter: () => Effect.die("unused"),
        arm: () => Effect.die("unused"),
        close: () => Effect.die("unused"),
        order: () => Effect.succeed({ oid: "o5", name: "five@a", recipient_spk: memberScript, status: "issuing" as const }),
      },
      delegate: () => Effect.succeed(delegate),
      broadcast: () => Effect.die("unused"),
      capture: host.capture,
      height: () => Effect.succeed(500),
      rebroadcast: host.rebroadcast!,
    };
    return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const c = yield* BoundController.open(
        { database: dbPath, makeJournal: () => new FileControllerJournal(journalDir, "runner") },
        ports,
      );
      return yield* work(c);
    })));
  };

  for (fault of ["transport", "absent", "missing", "wrong", "bytes", "cycle", "outpoint"]) {
    await assert.rejects(runController(c => c.captureBytes("b4")), /commitment capture unavailable/);
    const db = new BatchDatabase(dbPath);
    const saved = db.get("b4");
    db.close();
    for (const row of [saved, latest(journal.entries()).get("b4")!]) {
      assert.equal(row.txid, t4);
      assert.equal(row.raw, null);
      assert.equal(row.ancestors, null);
    }
    assert.deepEqual(sentRaw, []);
  }
  fault = "";
  assert.equal(await runController(c => c.captureBytes("b4")), true);
  const journaled = latest(new FileControllerJournal(journalDir, "runner").entries()).get("b4")!;
  assert.deepEqual(JSON.parse(journaled.ancestors!), [[t2, raw2], [t3, raw3]]);
  assert.equal(journaled.raw, raw4);

  // Fresh node: nothing of t2, t3, t4 in its mempool -> parents sent first, then commitment.
  delete txs[t2]; delete txs[t3]; delete txs[t4];
  await runController(c => c.rebroadcastCommitment("b4"));
  assert.deepEqual(sentRaw, [raw2, raw3, raw4]);

  // Node that already has t2 in its mempool -> t2 is not sent again.
  sentRaw.length = 0;
  delete txs[t3]; delete txs[t4];
  await runController(c => c.rebroadcastCommitment("b4"));
  assert.deepEqual(sentRaw, [raw3, raw4]);

  // Ancestors that aren't the journaled ones -> refused, nothing sent.
  sentRaw.length = 0;
  delete txs[t3]; delete txs[t4];
  const sql = new DatabaseSync(dbPath);
  try {
    sql.prepare("update batches set ancestors=? where bid='b4'").run(JSON.stringify([[t3, "02" + "9".repeat(64)]]));
  } finally {
    sql.close();
  }
  await assert.rejects(runController(c => c.rebroadcastCommitment("b4")), /nothing sent/);
  assert.deepEqual(sentRaw, []);
});

// ---------------------------------------------------------------------------
// Recording host world for runner/controller recovery cases A12, A13, A14, A16, A17, A18
// ---------------------------------------------------------------------------

const ROOT_B1 = "a".repeat(64);
const ROOT_B2 = "b".repeat(64);
const ROOT_C = "c".repeat(64);
const ROOT_D = "d".repeat(64);
const ROOT_E = "e".repeat(64);
const TXID_1 = "1".repeat(64);
const TXID_3 = "3".repeat(64);
const TXID_4 = "4".repeat(64);
const DELEGATE_0 = "9".repeat(64) + ":0";
const MEMBER_SPK = scripts(1)[0]!;

const SCHEMA_5226810 = `
create table if not exists batches (
  bid text primary key, space text not null, members text not null,
  digest text not null, state text not null, prior_root text, root text,
  delegate_in text, fee_rate integer, txid text, mined_height integer,
  intent integer not null default 0, attempted integer not null default 0,
  supersedes text, answer text, raw text, recovery_paused integer not null default 0
);
create table if not exists alerts (n integer primary key, kind text, bid text, detail text);
`;

function makeBatchRow(
  bid: string,
  space: string,
  members: string[],
  state: Batch["state"],
  opts: { root?: string | null; prior?: string | null; txid?: string | null; raw?: string | null; intent?: number } = {},
): Batch {
  return validBatch({
    bid,
    space,
    members,
    digest: "made-up-digest",
    state,
    prior_root: opts.prior ?? null,
    root: opts.root ?? null,
    delegate_in: DELEGATE_0,
    fee_rate: 1,
    txid: opts.txid ?? null,
    mined_height: null,
    intent: opts.intent ?? 0,
    attempted: 0,
    supersedes: null,
    answer: null,
    raw: opts.raw ?? null,
    recovery_paused: 0,
    ancestors: opts.raw ? "[]" : null,
    entry_key: null,
    release_failed: null,
  });
}

function listTreePaths(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(cur, entry.name);
      out.push(full);
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out.sort();
}

function makeRunnerWorld(t: TestContext) {
  const tmp = mkdtempSync(join(tmpdir(), "runner-recovery-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const offhost = join(tmp, "offhost");
  const snapshotsDir = join(offhost, "snapshots");
  mkdirSync(offhost, { recursive: true });

  const log: unknown[] = [];
  const posts: [string, unknown][] = [];
  let subsRunning = false;
  let handles: Record<string, Record<string, string | null>> = {};
  let pipelines: Record<string, { root: string | null; txid: string | null }> = {};
  let chain: Record<string, string> = {};
  let txs: Record<string, number | null> = {};
  let vins: Record<string, string[]> = {};
  let tip = 500;
  let stopFn = () => { log.push("stop"); subsRunning = false; };
  let startFn = () => { log.push("start"); subsRunning = true; };

  const orders = new Map<string, { name: string; status: string; recipient_spk: string }>();
  let startup: Record<string, unknown> = { rebroadcast: [], at: 1.0 };

  const store: UnmanagedStoreRegistry & {
    orderRows: Map<string, { name: string; status: string; recipient_spk: string }>;
    startup: () => Record<string, unknown>;
    setStartup: (v: Record<string, unknown>) => void;
    add: (oid: string, name: string, status: string) => void;
    status: () => Record<string, unknown>;
  } = {
    orderRows: orders,
    startup: () => startup,
    setStartup: v => { startup = v; },
    add: (oid, name, status) => { orders.set(oid, { name, status, recipient_spk: MEMBER_SPK }); },
    ordersMap: () => orders,
    order: oid => {
      const row = orders.get(oid);
      if (!row) throw Error(`missing order ${oid}`);
      return { ...row };
    },
    restoreIssuing: oid => {
      log.push(["restore_issuing", oid]);
      orders.get(oid)!.status = "issuing";
    },
    unissue: oid => {
      log.push(["unissue", oid]);
      orders.get(oid)!.status = "converted";
    },
    unready: oid => {
      orders.get(oid)!.status = "issuing";
    },
    journalOk: () => true,
    status: () => ({ startup, chain: {} }),
  };

  const btc = {
    call: (method: string, ...params: unknown[]): unknown => {
      if (method === "getmempoolentry") {
        const txid = String(params[0]);
        if (txs[txid] === null) return { time: 1, height: tip };
        throw absentMempoolEntry();
      }
      if (method === "gettxspendingprevout") {
        const outputs = Array.isArray(params[0]) ? params[0] as { txid?: unknown; vout?: unknown }[] : [];
        return outputs.map(o => ({ txid: o.txid, vout: o.vout }));
      }
      if (method === "getrawtransaction") {
        const txid = String(params[0]);
        const verbose = Boolean(params[1]);
        if (!(txid in txs)) throw absentTransaction();
        if (!verbose) return "02" + txid;
        const h = txs[txid]!;
        return {
          txid,
          hex: "02" + txid,
          vout: [],
          vin: (vins[txid] ?? []).map(p => ({ txid: p, vout: 0 })),
          ...(h !== null ? { blockhash: h.toString(16).padStart(64, "0"), confirmations: tip - h + 1 } : {}),
        };
      }
      if (method === "getblockheader") {
        const blockHash = String(params[0]);
        const h = parseInt(blockHash, 16);
        return { hash: blockHash, height: h, confirmations: tip - h + 1 };
      }
      if (method === "getblockcount") return tip;
      if (method === "sendrawtransaction") {
        const raw = String(params[0]);
        log.push(["sendrawtransaction", raw]);
        const id = raw.slice(2);
        txs[id] = null;
        return id;
      }
      throw Error(`unexpected btc RPC ${method}`);
    },
  };

  const spaced = {
    call: (method: string, ...params: unknown[]): unknown => {
      if (method === "getcommitment") {
        const space = String(params[0]);
        const wanted = params[1] === undefined || params[1] === null ? undefined : String(params[1]);
        const r = chain[space];
        if (!r || (wanted !== undefined && wanted !== r)) return null;
        return { state_root: r };
      }
      if (method === "getdelegation") return null;
      if (method === "walletlisttransactions") return [];
      throw Error(`unexpected spaced RPC ${method}`);
    },
  };

  const subsClient = {
    get: (path: string): unknown => {
      if (!subsRunning) throw Error("connection refused");
      if (path === "/status") return { spaces: [] };
      const parts = path.split("/");
      if (path.endsWith("/pipeline")) {
        return pipelines[parts[2]!] ?? { root: null, txid: null };
      }
      if (path.includes("/commit/status")) return { status: "none" };
      if (parts[3] === "handles" && parts.length === 5) {
        const spaceHandles = handles[parts[2]!] ?? {};
        if (!(parts[4]! in spaceHandles)) throw Error(`HTTP 404 not found: ${path}`);
        const root = spaceHandles[parts[4]!];
        return {
          name: parts[4],
          commitment_root: root,
          commitment_idx: root ? 0 : null,
          status: root ? "committed" : "staged",
          parked: false,
          publish_status: null,
          script_pubkey: MEMBER_SPK,
        };
      }
      throw Error(`unexpected subs GET ${path}`);
    },
    post: (path: string, body?: unknown): unknown => {
      posts.push([path, body]);
      log.push(["subs", path]);
      return { txid: (body as { txid?: unknown } | undefined)?.txid ?? null };
    },
  };

  const openJournal = () => new FileControllerJournal(offhost, "runner");

  const writeSnapshot = (name = "003-b3", files?: Record<string, Buffer>) => {
    const dir = join(snapshotsDir, name);
    mkdirSync(join(dir, "subs"), { recursive: true });
    const entries = files ?? {
      "subs.db": Buffer.from("made-up subs database"),
      "spaces/x.sdb": Buffer.from("made-up tree"),
    };
    const manifestFiles: Record<string, string> = {};
    for (const [rel, data] of Object.entries(entries)) {
      const full = join(dir, "subs", rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, data);
      manifestFiles["subs/" + rel] = createHash("sha256").update(data).digest("hex");
    }
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ label: name, files: manifestFiles }));
    return dir;
  };

  const journalBatches = (...rows: Batch[]) => {
    const j = openJournal();
    for (const r of rows) j.append(r);
  };

  const openController = (caps = { attach_txid: true }, dbName = "controller.db") => {
    const c = new RecoveryHostController({
      databasePath: join(tmp, dbName),
      journal: openJournal(),
      store,
      btc,
      spaced,
      subs: subsClient,
      subsRead: subsClient,
      subsProcess: {
        dataDir: join(tmp, "subs"),
        stop: () => stopFn(),
        start: () => startFn(),
      },
      operatorWallet: "made-up-wallet",
      capabilities: caps,
      snapshotDir: snapshotsDir,
      readyTimeoutSeconds: 1,
    });
    t.after(() => c.close());
    return c;
  };

  const openRunner = (c: RecoveryHostController, ask?: Runner["ask"]) => {
    const r = new Runner(store, c as unknown as RunnerControllerPeer, { ask: ask ?? null, network: "regtest" });
    r.requireNetworks = async (subs = true) => { log.push(["networks", subs]); };
    return r;
  };

  const seedLostHost = () => {
    for (const [oid, name, status] of [
      ["o1", "one@a", "fulfilled"],
      ["o3", "three@b", "converted"],
      ["o4", "four@c", "issuing"],
      ["o5", "five@a", "issuing"],
      ["o6", "six@d", "converted"],
    ] as const) {
      store.add(oid, name, status);
    }
    journalBatches(
      makeBatchRow("b1", "@a", ["o1"], "final", { root: ROOT_B1, txid: TXID_1, raw: "02" + TXID_1 }),
      makeBatchRow("b2", "@b", ["o3"], "checkpointed", { root: ROOT_B2 }),
      makeBatchRow("b3", "@c", ["o4"], "issuing", { root: ROOT_C, intent: 1 }),
      makeBatchRow("b4", "@a", ["o5"], "broadcast", { root: ROOT_E, prior: ROOT_B1, txid: TXID_4, raw: "02" + TXID_4, intent: 1 }),
      makeBatchRow("b5", "@d", ["o6"], "committed_local", { root: ROOT_D }),
    );
    handles = {
      "@a": { one: ROOT_B1, five: ROOT_E },
      "@b": { three: ROOT_B2 },
      "@c": { four: ROOT_C },
      "@d": {},
    };
    pipelines = {
      "@a": { root: ROOT_E, txid: null },
      "@b": { root: ROOT_B2, txid: null },
      "@c": { root: ROOT_C, txid: null },
      "@d": { root: null, txid: null },
    };
    chain = { "@a": ROOT_B1 };
    txs = { [TXID_1]: 100 };
    vins[TXID_3] = [TXID_1];
  };

  return {
    tmp,
    offhost,
    snapshotsDir,
    log,
    posts,
    store,
    get subsRunning() { return subsRunning; },
    set subsRunning(v: boolean) { subsRunning = v; },
    set stopFn(fn: () => void) { stopFn = fn; },
    get pipelines() { return pipelines; },
    get chain() { return chain; },
    get txs() { return txs; },
    get vins() { return vins; },
    set tip(v: number) { tip = v; },
    openJournal,
    writeSnapshot,
    journalBatches,
    openController,
    openRunner,
    seedLostHost,
  };
}

test("A12: restore never overwrites non-empty databases or subs state and checks the snapshot and stopped subs first", async (t) => {
  const w = makeRunnerWorld(t);
  w.journalBatches(makeBatchRow("b1", "@a", ["o1"], "final", { root: ROOT_B1 }));

  const attempt = async (seedBeforeOpen: () => void): Promise<string> => {
    for (const p of [join(w.tmp, "controller.db"), join(w.tmp, "subs"), w.snapshotsDir]) {
      rmSync(p, { recursive: true, force: true });
    }
    w.log.length = 0;
    seedBeforeOpen();
    const c = w.openController();
    const state = c.recoveryState();
    const beforePaths = listTreePaths(w.tmp);
    const beforeBatches = c.batches();
    let message = "";
    await assert.rejects(
      w.openRunner(c).restore(),
      (err: unknown) => {
        assert(err instanceof NotConfirmedError);
        message = err.message;
        return true;
      },
    );
    assert.deepEqual(listTreePaths(w.tmp), beforePaths);
    assert.deepEqual(c.batches(), beforeBatches);
    assert.equal(w.log.includes("stop"), false);
    assert.equal(w.log.includes("start"), false);
    assert.equal(c.recoveryState(), state);
    c.close();
    return message;
  };

  // 1. Database already holds every journaled batch.
  assert.match(await attempt(() => {
    w.writeSnapshot();
    new BatchDatabase(join(w.tmp, "controller.db")).close();
    put(join(w.tmp, "controller.db"), makeBatchRow("b1", "@a", ["o1"], "final", { root: ROOT_B1 }));
    const sql = new DatabaseSync(join(w.tmp, "controller.db"));
    sql.exec("delete from recoveries");
    sql.close();
  }), /already holds every journaled batch/);

  // 2. subs data directory is not empty.
  assert.match(await attempt(() => {
    w.writeSnapshot();
    mkdirSync(join(w.tmp, "subs"), { recursive: true });
    writeFileSync(join(w.tmp, "subs", "subs.db"), Buffer.from("made-up newer state"));
  }), /isn't empty/);

  // 3. No coordinated snapshot directory.
  assert.match(await attempt(() => {}), /no coordinated snapshot/);

  // 4. Changed, missing, or extra file in snapshot.
  assert.match(await attempt(() => {
    const d = w.writeSnapshot();
    writeFileSync(join(d, "subs", "subs.db"), Buffer.from("made-up altered"));
  }), /doesn't match its manifest/);

  assert.match(await attempt(() => {
    const d = w.writeSnapshot();
    rmSync(join(d, "subs", "spaces", "x.sdb"));
  }), /doesn't match its manifest/);

  assert.match(await attempt(() => {
    const d = w.writeSnapshot();
    writeFileSync(join(d, "subs", "stray.db"), Buffer.from("made-up stray"));
  }), /doesn't match its manifest/);

  // 5. Empty journal: nothing to restore.
  rmSync(w.offhost, { recursive: true, force: true });
  mkdirSync(w.offhost, { recursive: true });
  assert.match(await attempt(() => { w.writeSnapshot(); }), /nothing to restore/);

  // 6. subs still answering after stop: nothing copied.
  w.journalBatches(makeBatchRow("b1", "@a", ["o1"], "final", { root: ROOT_B1 }));
  rmSync(w.snapshotsDir, { recursive: true, force: true });
  w.writeSnapshot();
  rmSync(join(w.tmp, "controller.db"), { force: true });
  const c = w.openController();
  w.subsRunning = true;
  w.stopFn = () => { w.log.push("stop"); }; // leaves subsRunning = true
  await assert.rejects(w.openRunner(c).restore(), /nothing was copied/);
  assert.equal(existsSync(join(w.tmp, "subs")) && readdirSync(join(w.tmp, "subs")).length > 0, false);
});

test("A13: restore selects the latest snapshot numerically, checks networks before and after subs start, and reconciles without sending", async (t) => {
  const w = makeRunnerWorld(t);
  w.seedLostHost();
  w.writeSnapshot("009-b9", { "subs.db": Buffer.from("made-up older") });
  w.writeSnapshot("010-b10");

  const c = w.openController();
  const out = await w.openRunner(c).restore();

  const lifecycle = w.log.filter(x => x === "stop" || x === "start" || (Array.isArray(x) && x[0] === "networks")).slice(0, 4);
  assert.deepEqual(lifecycle, [["networks", false], "stop", "start", ["networks", true]]);
  assert.equal(readFileSync(join(w.tmp, "subs", "subs.db"), "utf8"), "made-up subs database");
  assert.equal(out.snapshot, "010-b10");

  const states = Object.fromEntries(c.batches().map(b => [b.bid, b.state]));
  assert.deepEqual(states, {
    b1: "final",
    b2: "checkpointed",
    b3: "broadcast_uncertain",
    b4: "broadcast",
    b5: "rebuilt",
  });
  assert.equal(c.acknowledged("b5")?.state, "rebuilt");
  assert.equal(w.store.orderRows.get("o6")?.status, "converted");
  assert.equal(c.batch("b3").txid, null);
  assert.equal(w.log.some(x => Array.isArray(x) && x[0] === "subs" && (x[1] === "/spaces/@c/broadcast" || x[1] === "/spaces/@c/rollback-local")), false);
  assert.equal(w.log.some(x => Array.isArray(x) && x[0] === "sendrawtransaction"), false);

  const recovery = out.recovery as { batches: Record<string, { verdict: string }> };
  const waitingBatches = Object.entries(recovery.batches).filter(([, v]) => v.verdict === "waiting").map(([k]) => k);
  assert.deepEqual(waitingBatches, ["b3", "b4"]);
  assert.equal(c.snapshot("b6").dir.endsWith("011-b6"), true);
});

test("A14: issuance waits until restore reconciliation completes, while rebroadcast, readback, attach_txid and U1(b) pause rules apply", async (t) => {
  // Part 1: Full reconciliation lifecycle with attach_txid = true
  {
    const w = makeRunnerWorld(t);
    w.seedLostHost();
    w.writeSnapshot();
    const c = w.openController();
    const r = w.openRunner(c);
    const out = await r.restore();
    const sent: [string, string][] = [];
    (c as unknown as { issue: (bid: string) => string }).issue = bid => { sent.push(["issue", bid]); return bid; };

    const report = out.recovery as {
      ready: boolean;
      waiting: string[];
      spaces: Record<string, { root: string }>;
    };
    assert.equal(report.ready, false);
    assert(report.waiting.some(msg => msg.includes("rebroadcast the journaled bytes")));
    assert(report.waiting.some(msg => msg.includes("b3") && msg.includes("uncertain")));
    assert(report.waiting.some(msg => msg.includes("@a") && msg.includes("once it is mined")));
    assert.equal(report.spaces["@b"]?.root, "one local commitment ahead of the chain (b2, checkpointed)");
    assert.equal(report.spaces["@d"]?.root, "matches the chain");

    await assert.rejects(r.issue("b2", 1, "b2"), /isn't reconciled yet, nothing was sent/);
    assert.deepEqual(sent, []);

    await r.rebroadcast("b4", "b4");
    assert(w.log.some(x => Array.isArray(x) && x[0] === "sendrawtransaction" && x[1] === "02" + TXID_4));
    assert.equal((await r.recovery()).ready, false);

    w.txs[TXID_4] = 501;
    w.txs[TXID_3] = 501;
    w.tip = 501;
    w.chain["@a"] = ROOT_E;
    w.chain["@c"] = ROOT_C;
    c.walletSpendWithRootOverride = (_outpoint, root) =>
      root === ROOT_C ? [{ txid: TXID_3, rootSeen: true }] : [];
    assert.equal((await c.readback("b3")).adopted, true);

    const waitingAfterMine = ((await r.recovery()).waiting as string[]).slice().sort();
    assert.deepEqual(waitingAfterMine, [
      "@a: attach b4's adopted txid to subs",
      "@c: attach b3's adopted txid to subs",
    ]);
    await assert.rejects(r.issue("b2", 1, "b2"), NotConfirmedError);

    for (const [bid, space] of [["b4", "@a"], ["b3", "@c"]] as const) {
      await r.attachTxid(bid);
      w.pipelines[space]!.txid = c.batch(bid).txid;
    }
    assert.equal((await r.recovery()).ready, true);
    assert.equal(c.restorePending(), null);
    await r.issue("b2", 1, "b2");
    assert.deepEqual(sent, [["issue", "b2"]]);
  }

  // Part 2: Store not yet reconciled at startup and missing attach_txid capability pauses space without holding up waiting
  {
    const w = makeRunnerWorld(t);
    w.seedLostHost();
    w.writeSnapshot();
    w.txs[TXID_4] = 490;
    w.chain["@a"] = ROOT_E;
    const c = w.openController({ attach_txid: false });
    const r = w.openRunner(c);
    await r.restore();
    w.store.setStartup({});
    const report = await r.recovery() as {
      waiting: string[];
      paused: string[];
      spaces: Record<string, { attach?: string }>;
    };
    assert(report.waiting.includes("the store hasn't reconciled its refund attempts"));
    assert(report.spaces["@a"]?.attach?.startsWith("paused: "));
    assert(report.paused.some(p => p.startsWith("@a:")));
    assert.equal(report.waiting.some(m => m.startsWith("@a:")), false);
  }
});

test("A16: a database missing journaled batches persists recovery required across restarts and refuses every non-status/restore command", async (t) => {
  const w = makeRunnerWorld(t);
  w.seedLostHost();
  let c = w.openController();
  assert.equal(c.recoveryState(), "required");
  assert.deepEqual(c.missingBatches(), ["b1", "b2", "b3", "b4", "b5"]);

  c.close();
  c = w.openController();
  assert.equal(c.recoveryState(), "required");
  {
    const sql = new DatabaseSync(join(w.tmp, "controller.db"), { readOnly: true });
    try {
      assert.equal((sql.prepare("select count(*) as n from recoveries").get() as { n: number }).n, 1);
    } finally {
      sql.close();
    }
  }

  for (const call of [
    () => c.freeze("@a"),
    () => c.issue("b3"),
    () => c.resume("b3"),
    () => c.watch("b4"),
    () => c.rebroadcastCommitment("b4"),
    () => c.attachTxid("b4"),
    () => c.verifyCertificates("b1"),
    () => c.checkpoint("b2"),
    () => c.rollbackLocal("b2"),
  ]) {
    await assert.rejects(async () => await call(), (err: unknown) =>
      err instanceof ControllerError && err.message === RESTORE_REQUIRED_MESSAGE);
  }
  assert.deepEqual(c.batches(), []);

  const checkCliRefused = async (ctrl: RecoveryHostController) => {
    const beforeBatches = ctrl.batches();
    const beforeLog = [...w.log];
    const beforePosts = [...w.posts];
    const cfgPath = join(w.tmp, "runner-cli.json");
    writeFileSync(cfgPath, JSON.stringify({ network: "regtest" }));
    for (const argv of [
      ["prepare", "@a"],
      ["issue", "b1", "--confirm", "b1"],
      ["resume", "b1", "--confirm", "b1"],
      ["rebroadcast", "b1", "--confirm", "b1"],
      ["readback", "b1"],
      ["attach-txid", "b1"],
      ["watch", "b1"],
      ["certify", "b1"],
      ["publish", "b1"],
      ["cancel", "o1"],
      ["refund", "o1"],
      ["broadcast-refund", "g1", "--confirm", "g1"],
    ]) {
      const lines: string[] = [];
      const r = w.openRunner(ctrl);
      r.close = () => {};
      const code = await runRunnerCli([cfgPath, ...argv], {
        build: () => r,
        writeStdout: line => lines.push(line),
      });
      assert.equal(code, 3, `expected exit 3 for ${argv[0]}`);
      const parsed = JSON.parse(lines.join("\n")) as { refused?: string };
      assert.match(parsed.refused ?? "", /lacks journaled batches; run restore first/);
    }
    assert.deepEqual(ctrl.batches(), beforeBatches);
    assert.deepEqual(w.log, beforeLog);
    assert.deepEqual(w.posts, beforePosts);
  };

  await checkCliRefused(c);
  const report = await w.openRunner(c).recovery() as { ready: boolean; state: string; waiting: string[] };
  assert.equal(report.ready, false);
  assert.equal(report.state, "required");
  assert.match(report.waiting[0] ?? "", /missing: b1, b2, b3, b4, b5/);
  assert.notEqual(c.restorePending(), null);

  // Database holding only b1 still requires restore for b2..b5.
  c.close();
  rmSync(join(w.tmp, "controller.db"));
  new BatchDatabase(join(w.tmp, "controller.db")).close();
  put(join(w.tmp, "controller.db"), makeBatchRow("b1", "@a", ["o1"], "final", { root: ROOT_B1 }));
  {
    const sql = new DatabaseSync(join(w.tmp, "controller.db"));
    sql.exec("delete from recoveries");
    sql.close();
  }
  c = w.openController();
  assert.equal(c.recoveryState(), "required");
  assert.deepEqual(c.missingBatches(), ["b2", "b3", "b4", "b5"]);

  w.writeSnapshot();
  await w.openRunner(c).restore();
  assert.deepEqual(c.missingBatches(), []);
  assert.equal(c.recoveryState(), "reconciling");
});

test("A17: an interrupted restore rolls back uncommitted replay across process death and resumes without repeating completed steps", async (t) => {
  const w = makeRunnerWorld(t);
  w.seedLostHost();
  w.writeSnapshot();

  // 1. Killed mid-replay in a real child process (process.exit(9) after 2 inserts inside BEGIN IMMEDIATE).
  const helperPath = fileURLToPath(new URL("./killed-replay-helper.ts", import.meta.url));
  let exitCode: number | undefined;
  try {
    await executeFile(process.execPath, [helperPath, w.tmp], { timeout: 15_000 });
  } catch (err) {
    exitCode = (err as { code?: number }).code;
  }
  assert.equal(exitCode, 9);

  let c = w.openController();
  assert.deepEqual(c.batches(), []);
  assert.equal(c.recoveryState(), "required");

  // 2. Interrupted inside runner.restore() after subs files were copied and recorded, after 1st insert.
  class Crash extends Error {}
  const inserted: string[] = [];
  c.onInsertReplayRow = row => {
    inserted.push(row.bid);
    throw new Crash("stopped after first insert");
  };
  await assert.rejects(w.openRunner(c).restore(), Crash);
  c.onInsertReplayRow = undefined;
  assert.deepEqual(inserted, ["b1"]);
  c.close();

  c = w.openController();
  assert.deepEqual(c.batches(), []);
  assert.equal(c.recoveryState(), "required");
  assert.notEqual(c.restorePending()?.subs_at, null);
  assert.equal((await w.openRunner(c).recovery()).ready, false);
  await assert.rejects(w.openRunner(c).issue("b2", 1, "b2"), NotConfirmedError);

  // 3. Interrupted during reconciliation (inside readback), after replay transaction committed.
  w.log.length = 0;
  const origReadback = c.readback.bind(c);
  c.readback = async () => { throw new Crash("stopped in readback"); };
  await assert.rejects(w.openRunner(c).restore(), Crash);
  c.readback = origReadback;
  assert.equal(w.log.includes("stop"), false); // subs was not copied again
  c.close();

  c = w.openController();
  assert.equal(c.batches().length, 5);
  assert.equal(c.recoveryState(), "incomplete");
  const incReport = await w.openRunner(c).recovery() as { ready: boolean; waiting: string[] };
  assert.equal(incReport.ready, false);
  assert.match(incReport.waiting[0] ?? "", /the restore is incomplete/);
  assert.notEqual(c.restorePending(), null);

  // 4. Run again: neither copies subs nor replays, only reconciles.
  c.onBeforeReplay = () => { throw Error("replayed twice"); };
  const out = await w.openRunner(c).restore();
  c.onBeforeReplay = undefined;
  assert.equal(out.resumed_from, "incomplete");
  assert.equal(out.subs_copied, false);
  assert.equal(out.replayed, false);
  assert.equal(w.log.includes("stop"), false);
  assert.equal(c.recoveryState(), "reconciling");
  assert.deepEqual(Object.fromEntries(c.batches().map(b => [b.bid, b.state])), {
    b1: "final",
    b2: "checkpointed",
    b3: "broadcast_uncertain",
    b4: "broadcast",
    b5: "rebuilt",
  });

  // 5. Fresh controller.db when subs directory already holds exact snapshot files -> subs_copied === false.
  c.close();
  rmSync(join(w.tmp, "controller.db"));
  c = w.openController();
  w.subsRunning = false;
  w.log.length = 0;
  const exactOut = await w.openRunner(c).restore();
  assert.equal(exactOut.subs_copied, false);
  assert.equal(c.recoveryState(), "reconciling");
});

test("A18: a controller database from the earlier schema without ancestors or recoveries is migrated without losing rows", async (t) => {
  const w = makeRunnerWorld(t);
  const dbFile = join(w.tmp, "controller.db");
  {
    const rawDb = new DatabaseSync(dbFile);
    rawDb.exec(SCHEMA_5226810);
    rawDb.prepare(
      "insert into batches(bid, space, members, digest, state, root, txid, intent) values ('b1', '@a', '[\"o5\"]', 'made-up-digest', 'broadcast', ?, ?, 1)",
    ).run(ROOT_E, TXID_4);
    rawDb.exec("insert into alerts(kind, bid, detail) values ('made-up', 'b1', '')");
    rawDb.close();
  }

  // Append pre-migration journal entry lacking ancestors, entry_key, release_failed.
  writeFileSync(
    join(w.offhost, "runner.jsonl"),
    JSON.stringify({
      seq: 1,
      kind: "batch",
      batch: {
        bid: "b1",
        space: "@a",
        members: ["o5"],
        digest: "made-up-digest",
        state: "broadcast",
        prior_root: null,
        root: ROOT_E,
        delegate_in: DELEGATE_0,
        fee_rate: 1,
        txid: TXID_4,
        mined_height: null,
        intent: 1,
        attempted: 0,
        supersedes: null,
        answer: null,
        raw: null,
        recovery_paused: 0,
      },
    }) + "\n",
  );

  let c = w.openController();
  {
    const inspect = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const batchCols = new Set(inspect.prepare("pragma table_info(batches)").all().map(r => String(r.name)));
      assert(batchCols.has("ancestors"));
      const recCols = new Set(inspect.prepare("pragma table_info(recoveries)").all().map(r => String(r.name)));
      for (const col of ["n", "snapshot", "restored_at", "subs_at", "replayed_at", "reconciled_at", "ready_at"]) {
        assert(recCols.has(col));
      }
    } finally {
      inspect.close();
    }
  }
  const b = c.batch("b1");
  assert.equal(b.state, "broadcast");
  assert.equal(b.txid, TXID_4);
  assert.deepEqual(b.members, ["o5"]);
  assert.equal(b.ancestors, null);
  assert.equal(c.alerts().length, 1);
  assert.equal(c.recoveryState(), null);

  const t0 = "0".repeat(64);
  w.txs[t0] = 400;
  w.txs[TXID_3] = null;
  w.txs[TXID_4] = null;
  w.vins[TXID_4] = [TXID_3, t0];
  w.vins[TXID_3] = [t0];
  assert.equal(await c.captureBytes("b1"), true);
  assert.deepEqual(JSON.parse(c.acknowledged("b1")!.ancestors!), [[TXID_3, "02" + TXID_3]]);

  c.close();
  c = w.openController();
  assert.equal(c.batch("b1").raw, "02" + TXID_4);
  c.replay(null);
  assert.equal(c.batch("b1").raw, "02" + TXID_4);
});

// ---------------------------------------------------------------------------
// Bound offline recovery protocol cases A51..A57
// ---------------------------------------------------------------------------

function makeBoundRecoveryWorld(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "bound-recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journalDir = join(root, "journal");
  const snapshotDir = join(root, "snapshots");
  mkdirSync(journalDir, { recursive: true });
  mkdirSync(snapshotDir, { recursive: true });

  const keys = scripts(2);
  const txid = "c".repeat(64);
  const rootHash = "a".repeat(64);
  const tip = "b".repeat(64);
  const delegate = "d".repeat(64) + ":0";
  const entryKey = "1".repeat(32);

  const inv: RecoveryInventory = {
    version: 1,
    store: "mock-store",
    sourceSequence: 1,
    sequence: 5,
    tipHeight: 200,
    tipHash: tip,
    spaces: ["@space"],
    orders: [
      { id: "o1", handle: "n1@space", recipient: keys[0]!, status: "issuing" },
      { id: "o2", handle: "n2@space", recipient: keys[1]!, status: "issuing" },
    ],
    entries: [{
      entry: entryKey,
      root: rootHash,
      space: "@space",
      oids: ["o1", "o2"],
      delegate,
      closed: false,
      superseded: false,
      txid,
      conflictTxid: null,
      revision: 1,
    }],
  };

  const dbPath = join(root, "controller.db");
  new BatchDatabase(dbPath).close();
  const seeded = validBatch({
    ...checkpoint({ bid: "b1", space: "@space", members: ["o1", "o2"], root: rootHash }),
    state: "checkpointed",
    entry_key: entryKey,
    delegate_in: delegate,
    raw: "02" + txid,
    ancestors: "[]",
  });
  put(dbPath, seeded);
  const journal = new FileControllerJournal(journalDir, "runner");
  journal.append(seeded);

  const calls: string[] = [];
  let walletIds = [txid];
  let walletTip = 200;
  let chainRoot = rootHash;
  let subsTxid: string | null = txid;
  let rpcFailure = false;
  const handleScripts: Record<string, string> = { n1: keys[0]!, n2: keys[1]! };
  let closed = 0;
  let rollbacks = 0;

  const peer = {
    call: (method: string, ...args: unknown[]): unknown => {
      calls.push(method);
      if (rpcFailure) throw Error("simulated unknown RPC");
      if (method === "getblockchaininfo") return { blocks: 200, bestblockhash: tip };
      if (method === "walletgetinfo") return { tip: walletTip };
      if (method === "walletlisttransactions") return walletIds.map(id => ({ txid: id }));
      if (method === "getserverinfo") return { tip: { hash: tip } };
      if (method === "gettxspendingprevout") {
        const outputs = Array.isArray(args[0]) ? args[0] as { txid?: unknown; vout?: unknown }[] : [];
        return outputs.map(o => ({ txid: o.txid, vout: o.vout }));
      }
      if (method === "getmempoolentry") throw absentMempoolEntry();
      if (method === "getrawtransaction") {
        const verbose = Boolean(args[1]);
        if (!verbose) return "02" + txid;
        if (args[0] === "d".repeat(64)) return { txid: args[0], blockhash: "e".repeat(64), confirmations: 151 };
        return {
          txid,
          hex: "02" + txid,
          blockhash: "e".repeat(64), confirmations: 151,
          vin: [{ txid: "d".repeat(64), vout: 0 }],
          vout: [{ scriptPubKey: { hex: "6a5220" + rootHash } }],
        };
      }
      if (method === "getblockheader") return { hash: "e".repeat(64), height: 50, confirmations: 151 };
      if (method === "getcommitment") return { state_root: chainRoot };
      throw Error(`unexpected peer RPC ${method}`);
    },
  };

  const subsRead = {
    get: (path: string): unknown => {
      if (path.endsWith("/pipeline")) return { root: rootHash, txid: subsTxid };
      if (path.endsWith("/commit/status")) return { status: "none" };
      if (path.includes("/handles/")) {
        const label = path.split("/").at(-1)!;
        return { name: label, commitment_root: rootHash, script_pubkey: handleScripts[label] };
      }
      throw Error(`unexpected subs GET ${path}`);
    },
    post: (path: string): unknown => {
      if (path.endsWith("/rollback-local")) rollbacks++;
      throw Error(`unexpected subs POST ${path}`);
    },
  };

  const open = () => {
    const registry = new RecoveryInventoryRegistry(inv);
    const c = new RecoveryHostController({
      databasePath: dbPath,
      journal: new FileControllerJournal(journalDir, "runner"),
      store: registry,
      btc: peer,
      spaced: peer,
      subs: subsRead,
      subsRead,
      operatorWallet: "mock-wallet",
      capabilities: { attach_txid: false },
      snapshotDir,
      commitmentObservationOverride: b => ({
        txid: b.txid!,
        tipHeight: 200,
        tipHash: tip,
        minedHeight: 50,
        rootHeight: 50,
        anchorHeight: 200,
      }),
    });
    t.after(() => c.close());
    return { c, registry };
  };

  return {
    root,
    journalDir,
    inv,
    calls,
    handleScripts,
    get closed() { return closed; },
    get rollbacks() { return rollbacks; },
    set walletIds(v: string[]) { walletIds = v; },
    set walletTip(v: number) { walletTip = v; },
    set chainRoot(v: string) { chainRoot = v; },
    set subsTxid(v: string | null) { subsTxid = v; },
    set rpcFailure(v: boolean) { rpcFailure = v; },
    open,
  };
}

test("A51: known armed transaction is adopted without a send or new permission", async (t) => {
  const w = makeBoundRecoveryWorld(t);
  const { c, registry } = w.open();
  await c.reconcileBound();
  const b = c.batch("b1");
  assert.deepEqual([b.txid, b.intent, b.attempted], ["c".repeat(64), 1, 1]);
  const stmt = await c.boundStatement();
  assert.equal(stmt.entries[0]?.walletTxid, "c".repeat(64));
  assert.equal(c.batch("b1").state, "final");
  assert.deepEqual([w.closed, w.rollbacks], [0, 0]);
  assert.equal(w.calls.some(m => m.includes("send") || m.includes("sign")), false);
  assert.equal(registry.journalOkCheck("o1"), false);
});

test("A52: unknown or conflicting armed identity and journal outage retain ownership", async (t) => {
  for (const fault of ["unknown", "conflict", "journal"] as const) {
    const w = makeBoundRecoveryWorld(t);
    const { c } = w.open();
    if (fault === "unknown") {
      w.inv.entries[0]!.txid = null;
      w.walletIds = [];
    } else if (fault === "conflict") {
      c.saveBatch("b1", { txid: "9".repeat(64) });
    } else {
      writeFileSync(join(w.journalDir, "runner.down"), "");
    }
    await assert.rejects(c.reconcileBound(), ControllerError);
    assert.equal(c.batch("b1").entry_key, "1".repeat(32));
    assert.deepEqual([w.closed, w.rollbacks], [0, 0]);
  }
});

test("A53: missing bindings and attempted open entries cannot be declared unsent", async (t) => {
  for (const fault of ["binding", "orphan", "unbound", "open-attempt"] as const) {
    const w = makeBoundRecoveryWorld(t);
    const { c } = w.open();
    if (fault === "binding") {
      w.inv.entries[0]!.root = "9".repeat(64);
    } else if (fault === "orphan") {
      c.close();
      const sql = new DatabaseSync(join(w.root, "controller.db"));
      sql.exec("delete from batches");
      sql.close();
      const reopened = w.open().c;
      await assert.rejects(reopened.reconcileBound(), ControllerError);
      assert.deepEqual([w.closed, w.rollbacks], [0, 0]);
      continue;
    } else if (fault === "unbound") {
      w.inv.entries.length = 0;
      c.saveBatch("b1", { state: "broadcast" });
    } else {
      w.inv.entries[0]!.delegate = null;
      c.saveBatch("b1", { attempted: 1 });
    }
    await assert.rejects(c.reconcileBound(), ControllerError);
    assert.deepEqual([w.closed, w.rollbacks], [0, 0]);
  }
});

test("A54: unknown wallet, chain or recipient facts refuse completion", async (t) => {
  for (const fault of ["wallet-history", "wallet-tip", "chain-root", "recipient", "missing-attachment-route", "rpc"] as const) {
    const w = makeBoundRecoveryWorld(t);
    const { c } = w.open();
    await c.reconcileBound();
    if (fault === "wallet-history") w.walletIds = [];
    else if (fault === "wallet-tip") w.walletTip = 199;
    else if (fault === "chain-root") w.chainRoot = "9".repeat(64);
    else if (fault === "recipient") w.handleScripts.n1 = "foreign-script";
    else if (fault === "missing-attachment-route") w.subsTxid = null;
    else w.rpcFailure = true;

    await assert.rejects(c.boundStatement());
    assert.deepEqual([w.closed, w.rollbacks], [0, 0]);
  }
});

test("A55: normal runner requires its own acknowledged completion and store identity", async (t) => {
  const w = makeBoundRecoveryWorld(t);
  const { c } = w.open();
  c.recoveryReport = async () => ({ ready: true, waiting: [], paused: [] });

  const memDb = new DatabaseSync(":memory:");
  t.after(() => memDb.close());
  memDb.exec("create table store_meta(id integer, store text); insert into store_meta values(1, 'mock-store');");

  const stmt = { store: w.inv.store, sourceSequence: w.inv.sourceSequence };
  const digest = proofHash(stmt);
  c.journal.appendEvent("store_reconciliation", { statement: stmt, proofHash: digest });
  const position = c.journalPosition();
  const marker: Record<string, unknown> = {
    version: 2,
    required: false,
    controllerSequence: position,
    proofHash: digest,
    sourceSequence: 1,
  };
  const runner = new Runner(
    {
      boundEntries: true,
      db: memDb,
      status: () => ({ chain: { blocks: 200 }, application_recovery: marker }),
    },
    c as unknown as RunnerControllerPeer,
    { network: "regtest" },
  );

  assert.equal((await runner.recovery()).ready, true);

  for (const fault of ["proof", "store", "source", "outage"] as const) {
    const original = { ...marker };
    if (fault === "proof") marker.proofHash = "9".repeat(64);
    else if (fault === "store") memDb.exec("update store_meta set store='another-store'");
    else if (fault === "source") marker.sourceSequence = 2;
    else writeFileSync(join(w.journalDir, "runner.down"), "");

    assert.equal((await runner.recovery()).ready, false);

    Object.assign(marker, original);
    memDb.exec("update store_meta set store='mock-store'");
    rmSync(join(w.journalDir, "runner.down"), { force: true });
  }
});

test("A56: coordinated snapshot checks all bytes, store identity and journal bounds", async (t) => {
  const snapRoot = mkdtempSync(join(tmpdir(), "snapshot-validate-"));
  t.after(() => rmSync(snapRoot, { recursive: true, force: true }));
  {
    const sql = new DatabaseSync(join(snapRoot, "registry.db"));
    sql.exec("create table store_meta(id integer, store text); insert into store_meta values(1, 'mock-store');");
    sql.close();
  }
  writeFileSync(join(snapRoot, "controller.db"), Buffer.from("mock-controller-snapshot"));
  const files: Record<string, string> = {};
  for (const name of readdirSync(snapRoot)) {
    files[name] = createHash("sha256").update(readFileSync(join(snapRoot, name))).digest("hex");
  }
  const manifest = { files, store_journal: 2, controller_journal: 3 };
  const inv = { store: "mock-store", sequence: 5 };

  validateSnapshot(snapRoot, inv, 4, manifest);

  for (const fault of ["hash", "extra", "identity", "store-bound", "controller-bound", "traversal"] as const) {
    const m = structuredClone(manifest);
    const i = { ...inv };
    if (fault === "hash") m.files["controller.db"] = "0".repeat(64);
    else if (fault === "extra") writeFileSync(join(snapRoot, "extra"), "");
    else if (fault === "identity") i.store = "another-store";
    else if (fault === "store-bound") m.store_journal = 6;
    else if (fault === "controller-bound") m.controller_journal = 5;
    else m.files["../escape"] = "0".repeat(64);

    assert.throws(() => validateSnapshot(snapRoot, i, 4, m));
    rmSync(join(snapRoot, "extra"), { force: true });
  }
});

test("A57: anchor file startup and rewrite errors retry with a bound while other errors refuse immediately", async (t) => {
  const w = makeBoundRecoveryWorld(t);
  const { c } = w.open();

  for (const message of ["Could not open anchors file: unavailable", "Could not read anchors file: partial"]) {
    const sleeps: number[] = [];
    const results: unknown[] = [
      Object.assign(new Error(message), { rpcCode: -1, rpcMessage: message }),
      [{ mock: "anchor" }],
    ];
    c.spaced = {
      call: () => {
        const next = results.shift();
        if (next instanceof Error) throw next;
        return next;
      },
    };
    const anchors = await c.rootAnchors({ attempts: 2, onSleep: ms => { sleeps.push(ms); } });
    assert.deepEqual(anchors, [{ mock: "anchor" }]);
    assert.deepEqual(sleeps, [250]);
  }

  for (const [message, expectedCalls] of [
    ["Could not open anchors file: unavailable", 2],
    ["unrelated RPC failure", 1],
  ] as const) {
    const rpcCalls: unknown[][] = [];
    c.spaced = {
      call: (...args) => {
        rpcCalls.push(args);
        throw Object.assign(new Error(message), { rpcCode: -1, rpcMessage: message });
      },
    };
    await assert.rejects(c.rootAnchors({ attempts: 2, onSleep: () => {} }), new RegExp(message));
    assert.equal(rpcCalls.length, expectedCalls);
    assert.deepEqual([w.closed, w.rollbacks], [0, 0]);
  }
});

// ---------------------------------------------------------------------------
// Two-journal store + controller failure and restore boundary cases J3, J4, J6..J10
// ---------------------------------------------------------------------------

async function restoreBoundaryTs(
  t: TestContext,
  w: Parameters<Parameters<typeof sale>[1]>[0],
  options: {
    readonly knownInWallet?: boolean;
    readonly minedHeight?: number | null;
    readonly rootHeight?: number | null;
  },
  callback: (ctx: { store: SalesStore; rpcCalls: string[] }) => Promise<void>,
) {
  const rpcCalls: string[] = [];
  const spaceState = readNative(w.f.root).spaces["@space"]!;
  const spaceRoot = spaceState.root!;
  const spaceTxid = spaceState.txid;
  let subsTxid: string | null = options.knownInWallet && spaceTxid ? spaceTxid : null;
  const delegate = "d".repeat(64) + ":0";
  const controlFile = join(w.f.root, "recovery-subs-toggle");
  writeFileSync(controlFile, "start");

  let listening = true;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(Buffer.from(part));
    const urlPath = req.url ?? "/";
    if (req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      if (urlPath === "/status") { res.end(JSON.stringify({ spaces: [] })); return; }
      if (urlPath === "/rpc/endpoints") { res.end(JSON.stringify({ wallet: "mock-wallet" })); return; }
      if (urlPath.endsWith("/pipeline")) { res.end(JSON.stringify({ root: spaceRoot, txid: subsTxid })); return; }
      if (urlPath.endsWith("/commit/status")) { res.end(JSON.stringify({ status: "none" })); return; }
      if (urlPath.includes("/handles/")) {
        const label = decodeURIComponent(urlPath.split("/").at(-1)!);
        const h = spaceState.handles.find(item => item.name === label);
        if (!h) { res.writeHead(404); res.end("{}"); return; }
        res.end(JSON.stringify({ name: label, commitment_root: spaceRoot, script_pubkey: h.script_pubkey }));
        return;
      }
    }
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const parsed = bodyText ? JSON.parse(bodyText) as Record<string, unknown> : {};
    if (urlPath === "/rpc/spaced") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ result: { network: "regtest", tip: { hash: tipHash } } }));
      return;
    }
    if (urlPath.endsWith("/commit/txid")) {
      subsTxid = String(parsed.txid);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ txid: subsTxid }));
      return;
    }

    const method = String(parsed.method);
    rpcCalls.push(method);
    const txHex = spaceTxid ? "aa" + spaceTxid : "00";
    const txObj = {
      txid: spaceTxid,
      hex: txHex,
      vin: [{ txid: delegate.split(":")[0], vout: 0 }],
      vout: [{ scriptPubKey: { hex: "6a5220" + spaceRoot } }],
      ...(options.minedHeight !== null && options.minedHeight !== undefined ? { blockhash: "b".repeat(64) } : {}),
    };
    let result: unknown = null;
    switch (method) {
      case "getblockchaininfo":
        result = { blocks: w.f.node.tip, bestblockhash: tipHash, chain: "regtest" };
        break;
      case "getserverinfo":
        result = { network: "regtest", tip: { hash: tipHash }, ready: true };
        break;
      case "walletgetinfo":
        result = { tip: w.f.node.tip };
        break;
      case "walletlisttransactions":
        result = options.knownInWallet && spaceTxid ? [{ txid: spaceTxid }] : [];
        break;
      case "gettxspendingprevout": {
        const params = Array.isArray(parsed.params) ? parsed.params : [];
        const outputs = Array.isArray(params[0]) ? params[0] as { txid?: unknown; vout?: unknown }[] : [];
        result = outputs.map(o => ({ txid: o.txid, vout: o.vout }));
        break;
      }
      case "getrawmempool":
        result = [];
        break;
      case "getrawtransaction": {
        const verbose = Boolean((parsed.params as unknown[] | undefined)?.[1]);
        const requested = (parsed.params as unknown[])[0];
        result = requested === delegate.split(":")[0]
          ? { txid: requested, blockhash: "b".repeat(64), confirmations: 1 }
          : verbose ? txObj : txHex;
        break;
      }
      case "decoderawtransaction":
        result = { txid: spaceTxid };
        break;
      case "getblockhash":
        result = "b".repeat(64);
        break;
      case "getblockheader": {
        const h = options.minedHeight ?? 50;
        result = { hash: "b".repeat(64), height: h, confirmations: w.f.node.tip - h + 1 };
        break;
      }
      case "getmempoolentry":
        result = {};
        break;
      case "getrootanchors":
        result = [{ block: { height: w.f.node.tip } }];
        break;
      case "getcommitment": {
        const h = options.rootHeight ?? null;
        result = h === null ? null : { state_root: spaceRoot, block_height: h };
        break;
      }
      default:
        res.end(JSON.stringify({ id: parsed.id, result: null, error: { code: -1, message: `unrecorded ${method}` } }));
        return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result, error: null }));
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const port = addr.port;
  const rpcUrl = `http://127.0.0.1:${port}`;

  const watcher = setInterval(() => {
    const mode = readFileSync(controlFile, "utf8").trim();
    if (mode === "stop" && listening) {
      listening = false;
      server.close();
      server.closeAllConnections();
    } else if (mode === "start" && !listening) {
      listening = true;
      server.listen(port, "127.0.0.1");
    }
  }, 15);
  t.after(() => {
    clearInterval(watcher);
    return new Promise<void>(resolve => {
      if (!listening) { resolve(); return; }
      server.close(() => resolve());
      server.closeAllConnections();
    });
  });

  const cookiePath = join(w.f.root, "recovery-rpc-cookie");
  writeFileSync(cookiePath, "recording:recording", { mode: 0o600 });
  const restoredDb = join(w.f.root, `restored-store-${Date.now()}.db`);
  const restoredControllerDir = join(w.f.root, `restored-controller-${Date.now()}`);
  const restoredSubsDir = join(w.f.root, `restored-subs-${Date.now()}`);
  const toggleScript = fileURLToPath(new URL("./recovery-subs-toggle.ts", import.meta.url));

  const restoredConfig = {
    ...w.f.config,
    network: "regtest" as const,
    database: restoredDb,
    core: { url: rpcUrl, cookiePath, wallet: "mock-wallet" },
  };
  const hostPayload = {
    network: "regtest",
    store: {
      implementation: "typescript",
      url: w.config.store.url,
      operator_token_file: w.config.store.operatorTokenPath,
      db: restoredDb,
      journal_dir: w.f.config.journalDirectory,
    },
    controller: {
      dir: restoredControllerDir,
      journal_dir: w.config.controller.journalDirectory,
      journal_name: w.config.controller.journalName,
      operator_wallet: "mock-wallet",
      snapshot_dir: w.config.checkpoint.snapshotDirectory,
    },
    bitcoind: { url: rpcUrl, cookie_file: cookiePath },
    spaced: { url: rpcUrl, cookie_file: cookiePath },
    subs: {
      url: rpcUrl,
      data_dir: restoredSubsDir,
      stop_command: [process.execPath, toggleScript, controlFile, rpcUrl, "stop"],
      start_command: [process.execPath, toggleScript, controlFile, rpcUrl, "start"],
      capabilities: { attach_txid: true },
    },
    relay: { url: "http://127.0.0.1:9" },
    verifier: "/bin/true",
  };
  const hostFile = join(w.f.root, "recovery-host.json");
  writeFileSync(hostFile, JSON.stringify(hostPayload));

  const runtimeConfig = {
    version: 1 as const,
    ...w.f.config,
    network: "regtest" as const,
    database: restoredDb,
    listen: { buyer: 10001, operator: 10002, subs: 10003 },
    core: { url: rpcUrl, cookiePath, wallet: "mock-wallet" },
    credentials: { operator: w.config.store.operatorTokenPath, subs: w.config.store.operatorTokenPath },
    merchantDestinations: [],
    pollMilliseconds: 1000,
  };
  await scoped(restoreApplication(restoredConfig));
  const reconciled = await scoped(SalesStore.reconcileRecovery(
    restoredConfig,
    w.f.adapters,
    controllerRecovery(runtimeConfig, hostFile),
  ));
  assert.equal(reconciled.ready, true);
  assert.equal(reconciled.sales_paused, true);

  await use({ ...w.f, config: restoredConfig }, store => Effect.gen(function* () {
    const listener = yield* serveOperator(store, Effect.succeed(credential));
    w.config.store.url = listener.url;
    w.config.store.database = restoredDb;
    w.config.controller.database = join(restoredControllerDir, "controller.db");
    w.save();
    yield* Effect.promise(() => callback({ store, rpcCalls }));
  }));
}

test("J3: store acknowledgment failure withholds controller intent and send, then retries one bound entry", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    w.f.journal.down = true;
    await assert.rejects(w.confirm("issue"), /unavailable|acknowledged|503/);
    assert.equal(sends(w), 0);
    assert.equal(w.batch("b1").state, "checkpointed");
    assert.equal(w.batch("b1").intent, 0);
    assert.equal((await run(w.store.inspectionOrder("o1"))).status, "issuing");
    assert.equal(w.journal.entries().some(e => e.kind === "batch" && (e.batch as { intent?: number }).intent), false);

    w.f.journal.down = false;
    await w.confirm("issue");
    assert.equal(sends(w), 1);
    assert.equal(w.batch("b1").state, "broadcast");
  });
});

test("J4: bound ordering prevents premature durable intent and restored armed uncertainty retains issuance locks", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    w.f.journal.down = true;
    await assert.rejects(w.confirm("issue"), /unavailable|acknowledged|503/);
    assert.equal(w.batch("b1").intent, 0);
    assert.equal(w.journal.entries().some(e => e.kind === "batch" && (e.batch as { intent?: number }).intent), false);
    w.f.journal.down = false;
  });

  await sale(t, async w => {
    await w.prepare();
    const stopped = await w.confirm("issue", "b1", "after-arm");
    assert.equal(stopped.stopped, true);
    const restoredConfig = { ...w.f.config, database: join(w.f.root, "restored-j4.db") };
    await scoped(restoreApplication(restoredConfig));
    const snapshot = await recovered(restoredConfig);
    assert.equal(snapshot.state.orders[0]?.status, "issuing");
    assert.equal(snapshot.state.arms.length, 1);

    let cancelled = false;
    await assert.rejects(
      scoped(Effect.gen(function* () {
        const store = yield* SalesStore.open(restoredConfig, w.f.adapters);
        yield* store.cancel(w.tokens[0]!);
        cancelled = true;
      })),
      /controller and chain reconciliation/,
    );
    assert.equal(cancelled, false);
  });
});

test("J6: journal-only store/controller restore acknowledges a lost intent before one send, then rollback refuses", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    const downFile = join(w.config.controller.journalDirectory, "controller.down");
    await assert.rejects(w.confirm("issue", "b1", "controller-down-after-enter"), /journal unavailable|acknowledged/);
    assert.equal(w.batch("b1").state, "issuing");
    assert.equal(w.batch("b1").attempted, 0);
    assert.equal(sends(w), 0);
    rmSync(downFile, { force: true });

    await restoreBoundaryTs(t, w, { knownInWallet: false, minedHeight: null, rootHeight: null }, async ({ store }) => {
      assert.equal((await run(store.order(w.tokens[0]!))).status, "issuing");
      await w.confirm("issue");
      assert.equal(sends(w), 1);
      assert(w.journal.entries().some(e => e.kind === "batch" && (e.batch as { intent?: number }).intent === 1));
      await assert.rejects(w.step("rollback"), /possible send|may have escaped/);
    });
  });
});

test("J7: late controller journal acknowledgment in the same process resumes once and never sends twice", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    const out = await w.step("recover-intent-same-process") as {
      errors: string[];
      batch: Batch;
    };
    assert.equal(sends(w), 1);
    assert.equal(out.batch.state, "broadcast");
    assert.equal(out.errors.length, 2);
    assert.match(out.errors[0]!, /journal unavailable|acknowledged/);
    assert.match(out.errors[1]!, /only a batch issuing and never sent resumes/);
  });
});

test("J8: readiness cannot outrun a durable known transaction and restore withdraws verification pending fresh chain checks", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    w.native.control.loseAfter = "/spaces/%40space/broadcast";
    await w.confirm("issue");
    w.native.control.loseAfter = "";
    assert.equal(w.batch("b1").state, "broadcast_uncertain");

    const journalFile = join(w.config.controller.journalDirectory, "controller.jsonl");
    const staleJournal = readFileSync(journalFile, "utf8");

    const adopted = await w.step("readback") as { adopted: boolean; txid: string };
    assert.equal(adopted.adopted, true);

    await w.confirm("certify");
    const entries = w.journal.entries();
    const certIndex = entries.findIndex(e => e.kind === "certificate_verification");
    const knownIndex = entries.findIndex(e => e.kind === "batch" && (e.batch as { txid?: string }).txid === adopted.txid);
    assert(knownIndex >= 0 && knownIndex < certIndex);
    assert.equal((await run(w.store.order(w.tokens[0]!))).status, "ready");

    copyFileSync(journalFile, join(w.f.root, "newer-controller-journal-kept.jsonl"));
    writeFileSync(journalFile, staleJournal);

    await restoreBoundaryTs(t, w, { knownInWallet: true, minedHeight: 50, rootHeight: 50 }, async ({ store, rpcCalls }) => {
      const before = await run(store.order(w.tokens[0]!));
      assert.equal(before.status, "issuing");
      assert.equal(before.certificate_available, false);
      assert(rpcCalls.includes("getrawtransaction"));

      await w.confirm("certify");
      assert.equal(w.batch("b1").state, "final");
      assert.equal((await run(store.order(w.tokens[0]!))).status, "ready");
      assert.equal(sends(w), 1);
    });
  });
});

test("J9: an unsent issuing batch repeats fresh payment checks before rebuilding, retaining paid reservation", async (t) => {
  // Part 1: Resume on existing controller after journal recovers and payment confirmation drops below threshold
  await sale(t, async w => {
    await w.prepare();
    const downFile = join(w.config.controller.journalDirectory, "controller.down");
    await assert.rejects(w.confirm("issue", "b1", "controller-down-after-enter"), /journal unavailable|acknowledged/);
    assert.equal(w.batch("b1").state, "issuing");
    rmSync(downFile, { force: true });
    w.f.node.outputs[0]!.confirmations = 2;

    await w.step("resume");
    assert.equal(sends(w), 0);
    assert.equal(w.batch("b1").state, "rebuilt");
    assert.deepEqual(w.batch("b2").members, ["o2"]);
    const o1 = await run(w.store.inspectionOrder("o1"));
    assert.equal(o1.status, "converted");
    assert.equal(o1.price_reserve, 10_000);
    assert(o1.reasons.includes("issuance"));
  });

  // Part 2: Journal-only store/controller restore boundary before rebuilding
  await sale(t, async w => {
    await w.prepare();
    const downFile = join(w.config.controller.journalDirectory, "controller.down");
    await assert.rejects(w.confirm("issue", "b1", "controller-down-after-enter"), /journal unavailable|acknowledged/);
    rmSync(downFile, { force: true });
    w.f.node.outputs[0]!.confirmations = 2;

    await restoreBoundaryTs(t, w, { knownInWallet: false, minedHeight: null, rootHeight: null }, async ({ store }) => {
      await w.step("issue");
      assert.equal(sends(w), 0);
      assert.equal(w.batch("b1").state, "rebuilt");
      assert.deepEqual(w.batch("b2").members, ["o2"]);
      const o1 = await run(store.inspectionOrder("o1"));
      assert.equal(o1.status, "converted");
      assert.equal(o1.price_reserve, 10_000);
      assert(o1.reasons.includes("issuance"));
    });
  });
});

test("J10: restored superseded history never leaves an undelivered member ready", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    await w.confirm("issue");
    const journalFile = join(w.config.controller.journalDirectory, "controller.jsonl");
    const staleJournal = readFileSync(journalFile, "utf8");

    await w.confirm("certify");
    w.facts.height = w.facts.rootHeight = null;
    const superseded = await w.step("supersede") as { batch: Batch };
    assert.equal(superseded.batch.state, "superseded");

    const restoredConfig = { ...w.f.config, database: join(w.f.root, "restored-j10.db") };
    await scoped(restoreApplication(restoredConfig));
    await scoped(SalesStore.inspectRecovery(restoredConfig, w.f.adapters));
    const restored = await recovered(restoredConfig);
    assert.equal(restored.state.orders[0]?.status, "converted");
    assert.equal(restored.state.supersessions[0]?.active, true);
    assert(restored.state.certificates.every(c => !c.valid));

    const storeCheckpoint = await scoped(Effect.gen(function* () {
      const storage = yield* DurableStore.open({ ...restoredConfig, requireRestore: true });
      return yield* storage.checkpoint();
    }));
    const inv = inventory(restored.state, storeCheckpoint.store, storeCheckpoint.sequence, tipHash);

    copyFileSync(journalFile, join(w.f.root, "newer-controller-journal-kept.jsonl"));
    writeFileSync(journalFile, staleJournal);
    renameSync(w.config.controller.database, join(w.f.root, "controller-before-loss.db"));

    const registry = new RecoveryInventoryRegistry(inv);
    const offlineController = new RecoveryHostController({
      databasePath: w.config.controller.database,
      journal: new FileControllerJournal(w.config.controller.journalDirectory, w.config.controller.journalName),
      store: registry,
      btc: { call: () => ({}) },
      spaced: { call: () => ({}) },
      subs: { get: () => ({}), post: () => ({}) },
      subsRead: { get: () => ({}), post: () => ({}) },
      operatorWallet: "mock-wallet",
      snapshotDir: w.config.checkpoint.snapshotDirectory,
    });
    t.after(() => offlineController.close());

    await offlineController.restoreFromJournal();
    assert.equal(offlineController.batch("b1").state, "superseded");
    assert.equal(sends(w), 1);
    assert.equal((await recovered(restoredConfig)).state.orders[0]?.status, "converted");
  });
});
