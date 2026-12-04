// Controller operations requiring recording release or readback ports, or a precise preparation boundary.
import { appendFileSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { BoundController } from "../../src/controller/issuance.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import { kernelHttpPorts } from "../../src/controller/kernel-adapters.ts";
import { httpPreparationNative, httpPreparationRegistry, httpChainRoot } from "../../src/controller/preparation-adapters.ts";
import { readNative, saveNative } from "./controller-preparation-native.ts";

const [configFile, op, bid] = process.argv.slice(2);
if (!configFile || !op || !bid) throw Error("fixture command missing");
const config = JSON.parse(readFileSync(configFile, "utf8")), root = dirname(configFile);
const registry = new HttpRegistry(config.store.url, Effect.succeed(readFileSync(config.store.operatorTokenPath, "utf8")));
const native = httpPreparationNative(config.subs.url), http = kernelHttpPorts(config.subs.url);
const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const c = yield* BoundController.open({ database: config.controller.database, makeJournal: () => new FileControllerJournal(config.controller.journalDirectory) }, {
    ...http, registry, preparation: { registry: httpPreparationRegistry(config.store.url, config.store.operatorTokenPath), native, chainRoot: httpChainRoot(config.chain.url) },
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
      onchainCommitment: () => Effect.succeed(null), liveDelegate: () => Effect.succeed(null),
      mempoolSpendWithRoot: (delegate, rootHash) => Effect.sync(() => {
        const space = readNative(root).spaces["@space"]!;
        if (existsSync(join(root, "mempool-absent")) || space.root !== rootHash || delegate !== "d".repeat(64)+":0" || !space.txid) return null;
        return { txid: space.txid, location: "mempool" as const };
      }), walletSpendWithRoot: () => Effect.succeed([]), commitStatus: () => Effect.succeed(null),
    },
  });
  switch (op) {
    case "commit": { const b = yield* c.freeze("@space"); yield* c.stage(b.bid); return yield* c.commitLocal(b.bid); }
    case "prove": return yield* c.prove(bid);
    case "issue": return yield* c.issue(bid);
    case "watch": return { phase: yield* c.watch(bid), alerts: yield* c.alerts() };
    case "readback": return yield* c.readback(bid);
    case "status": return yield* c.batch(bid);
    case "resume": return yield* c.resume(bid);
    default: throw Error("unsupported fixture operation");
  }
})));
console.log(JSON.stringify(result));
