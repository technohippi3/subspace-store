// Controller operations requiring recording release, readback, supersession or rebroadcast ports.
import { appendFileSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { BoundController } from "../../src/controller/issuance.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import { kernelHttpPorts } from "../../src/controller/kernel-adapters.ts";
import { httpPreparationNative, httpPreparationRegistry, httpChainRoot } from "../../src/controller/preparation-adapters.ts";
import { Runner } from "../../src/runner.ts";
import { readNative, saveNative } from "./controller-preparation-native.ts";

const [configFile, op, bid = "b1", extra] = process.argv.slice(2);
if (!configFile || !op) throw Error("fixture command missing");
const config = JSON.parse(readFileSync(configFile, "utf8")), root = dirname(configFile);
const registry = new HttpRegistry(config.store.url, Effect.succeed(readFileSync(config.store.operatorTokenPath, "utf8")));
const native = httpPreparationNative(config.subs.url), http = kernelHttpPorts(config.subs.url);

interface ChainControl {
  conflictTxid?: string;
  conflictBlock?: string;
  conflictHeight?: number;
  conflictConfirmations?: number;
  conflictActive?: boolean;
  conflictSpendsDelegate?: boolean;
  mempool?: string[];
  delegateTxid?: string;
  delegateVout?: number;
}
function readChainControl(): ChainControl {
  const file = join(root, "pilot-chain.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as ChainControl : {};
}

const journal = new FileControllerJournal(config.controller.journalDirectory, config.controller.journalName ?? "controller");
let downOnFirstIssuing = op === "recover-intent-same-process";
if (downOnFirstIssuing) {
  const origAppend = journal.append.bind(journal);
  journal.append = value => {
    if (downOnFirstIssuing && value.state === "issuing") {
      downOnFirstIssuing = false;
      const name = config.controller.journalName ?? "controller";
      writeFileSync(join(config.controller.journalDirectory, `${name}.down`), "");
    }
    return origAppend(value);
  };
}
const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const c = yield* BoundController.open({ database: config.controller.database, makeJournal: () => journal }, {
    ...http,
    registry,
    preparation: { registry: httpPreparationRegistry(config.store.url, config.store.operatorTokenPath), native, chainRoot: httpChainRoot(config.chain.url) },
    release: {
      handle: (space, label) => Effect.sync(() => readNative(root).spaces[space]!.handles.find(h => h.name === label)!),
      park: (space, labels) => native.park(space, labels, true).pipe(Effect.asVoid),
      rollback: space => Effect.sync(() => {
        const state = readNative(root), s = state.spaces[space]!;
        if (!s.root || s.txid) throw Error("no unsent recording root");
        for (const h of s.handles.filter(h => h.commitment_root === s.root)) {
          h.status = "staged"; h.commitment_root = null; h.commitment_idx = null;
        }
        s.root = null; s.idx = null; s.pending = false;
        saveNative(root, state); appendFileSync(join(root, "rollback.log"), space + "\n");
      }),
    },
    readback: {
      onchainCommitment: () => Effect.succeed(null),
      liveDelegate: () => Effect.succeed(null),
      mempoolSpendWithRoot: (delegate, rootHash) => Effect.sync(() => {
        const space = readNative(root).spaces["@space"]!;
        if (existsSync(join(root, "mempool-absent")) || space.root !== rootHash || delegate !== "d".repeat(64) + ":0" || !space.txid) return null;
        return { txid: space.txid, location: "mempool" as const };
      }),
      walletSpendWithRoot: () => Effect.succeed([]),
      commitStatus: () => Effect.succeed(null),
    },
    supersession: {
      coreTip: () => http.commitment!.coreTip(),
      spacedTip: () => http.commitment!.spacedTip(),
      decodeRawTransaction: rawHex => Effect.sync(() => {
        const ctl = readChainControl();
        const txid = rawHex.startsWith("aa") && rawHex.length === 66 ? rawHex.slice(2) : "0".repeat(64);
        const spaceRoot = readNative(root).spaces["@space"]?.root ?? "0".repeat(64);
        return {
          txid,
          vin: [{ txid: ctl.delegateTxid ?? "d".repeat(64), vout: ctl.delegateVout ?? 0 }],
          vout: [{ scriptPubKey: { hex: "6a20" + spaceRoot } }],
        };
      }),
      getRawTransaction: txid => Effect.sync(() => {
        const ctl = readChainControl();
        const blockhash = ctl.conflictActive === false ? null : (ctl.conflictBlock ?? "e".repeat(64));
        const spends = ctl.conflictSpendsDelegate !== false;
        return {
          txid,
          blockhash,
          vin: [{ txid: spends ? (ctl.delegateTxid ?? "d".repeat(64)) : "9".repeat(64), vout: ctl.delegateVout ?? 0 }],
        };
      }),
      getBlockHeader: () => Effect.gen(function* () {
        const ctl = readChainControl();
        const tip = yield* http.commitment!.coreTip();
        const height = ctl.conflictHeight ?? 200;
        const confirmations = ctl.conflictConfirmations ?? (tip.height - height + 1);
        return { height, confirmations };
      }),
      getBlockHash: () => Effect.sync(() => {
        const ctl = readChainControl();
        return ctl.conflictActive === false ? "9".repeat(64) : (ctl.conflictBlock ?? "e".repeat(64));
      }),
      onchainCommitment: (space, rootHash) => http.commitment!.commitmentRoot(space, rootHash).pipe(Effect.map(v => v ?? null)),
    },
    rebroadcast: {
      inMempool: txid => Effect.sync(() => (readChainControl().mempool ?? []).includes(txid)),
      transactionPosition: txid => http.commitment!.transactionPosition(txid),
      sendRawTransaction: rawHex => Effect.sync(() => {
        appendFileSync(join(root, "raw-sends.log"), rawHex + "\n");
        const txid = rawHex.startsWith("aa") && rawHex.length === 66 ? rawHex.slice(2) : "0".repeat(64);
        return txid;
      }),
    },
  });
  switch (op) {
    case "commit": { const b = yield* c.freeze("@space"); yield* c.stage(b.bid); return yield* c.commitLocal(b.bid); }
    case "prove": return yield* c.prove(bid);
    case "issue": return yield* c.issue(bid);
    case "watch": return { phase: yield* c.watch(bid), alerts: yield* c.alerts() };
    case "readback": return yield* c.readback(bid);
    case "status": return yield* c.batch(bid);
    case "alerts": return yield* c.alerts();
    case "resume": return yield* c.resume(bid);
    case "supersede": {
      const conflict = extra ?? readChainControl().conflictTxid ?? "f".repeat(64);
      const receipt = yield* c.recordSupersession(bid, conflict);
      if (process.env.PILOT_TEST_STOP === "stop-after-proof") process.exit(9);
      return { receipt, batch: yield* c.batch(bid), alerts: yield* c.alerts() };
    }
    case "rebroadcast": {
      const txid = yield* c.rebroadcastCommitment(bid);
      return { txid, batch: yield* c.batch(bid), alerts: yield* c.alerts() };
    }
    case "pause-missing-bytes": {
      const batch = yield* c.pauseMissingCommitmentBytes(bid);
      return { batch, alerts: yield* c.alerts() };
    }
    case "enroll": return yield* c.enrollPublication(bid);
    case "publish-only": {
      const enrollment = yield* c.enrollPublication(bid);
      const outstanding = enrollment.rows.filter(r => r.state === "outstanding").map(r => r.oid);
      return yield* c.publish(bid, outstanding);
    }
    case "confirm": return yield* c.confirmFulfillment(bid, extra ?? "o1");
    case "rollback": return yield* c.rollbackLocal(bid);
    case "recover-intent-same-process": {
      const journalName = config.controller.journalName ?? "controller";
      const downPath = join(config.controller.journalDirectory, `${journalName}.down`);
      const runner = new Runner(
        { boundEntries: true, status: () => ({ chain: { network: "regtest", best_block_hash: "b".repeat(64), blocks: 210 } }) },
        {
          operatorWallet: "w",
          capabilities: { attach_txid: true },
          btc: { call: () => ({}) },
          spaced: { call: () => ({}) },
          subs: { get: () => ({}), post: () => ({}) },
          subsRead: { get: () => ({}), post: () => ({}) },
          batch: id => Effect.runPromise(c.batch(id)) as unknown as Promise<Record<string, unknown>>,
          issue: (id, rate) => Effect.runPromise(c.issue(id, rate)).then(b => b.bid),
          resume: id => Effect.runPromise(c.resume(id)).then(b => b.bid),
        },
        { network: "regtest" },
      );
      return yield* Effect.promise(async () => {
        const errors: string[] = [];
        try { await runner.issue(bid, 1, bid); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
        rmSync(downPath, { force: true });
        const resumed = await runner.resume(bid, bid);
        try { await runner.resume(bid, bid); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
        return { resumed, errors, batch: await Effect.runPromise(c.batch(bid)) };
      });
    }
    default: throw Error("unsupported fixture operation");
  }
})));
console.log(JSON.stringify(result));
