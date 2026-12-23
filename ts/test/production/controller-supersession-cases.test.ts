import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Effect } from "effect";
import { BoundController } from "../../src/controller/issuance.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { BatchDatabase } from "../../src/controller/database.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import type {
  CommitmentObservationFacts,
  CommitmentReceipt,
  ControllerPorts,
  SupersessionProofInput,
  SupersessionReceipt,
} from "../../src/controller/ports.ts";
import { NotConfirmedError, Runner } from "../../src/runner.ts";
import { credential } from "./entry-http-common.ts";
import { checkpoint, put } from "./controller-port-fixture.ts";
import { scripts } from "./controller-rebuild-fixture.ts";
import { sale, sends } from "./pilot-sale-fixture.ts";

interface SupersessionWorld {
  readonly root: string;
  readonly dbPath: string;
  readonly journalDir: string;
  readonly rpcCalls: string[];
  readonly acceptedProofs: SupersessionProofInput[];
  conf: number;
  rootOnChain: Record<string, unknown> | null;
  validInput: boolean;
  activeBlock: boolean;
  loseAcceptReply: boolean;
  status: SupersessionReceipt;
  revision: number;
  journalDown: boolean;
  open: <A>(work: (controller: BoundController) => Effect.Effect<A, unknown>) => Promise<A>;
  runner: () => Runner;
  batch: () => ReturnType<BatchDatabase["get"]>;
  journalEntries: () => ReturnType<FileControllerJournal["entries"]>;
}

function makeSupersessionWorld(t: TestContext): SupersessionWorld {
  const root = mkdtempSync(join(tmpdir(), "controller-supersession-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "controller.db");
  const journalDir = join(root, "journal");
  new BatchDatabase(dbPath).close();
  mkdirSync(journalDir, { recursive: true });

  const memberScript = scripts(1)[0]!;
  const txid = "c".repeat(64);
  const rootHash = "a".repeat(64);
  const delegate = "d".repeat(64) + ":0";
  const entryKey = "1".repeat(32);
  const seeded = {
    ...checkpoint({ bid: "b1", space: "@space", members: ["o1"], root: rootHash }),
    state: "broadcast" as const,
    txid,
    raw: "00",
    attempted: 1,
    intent: 1,
    delegate_in: delegate,
    entry_key: entryKey,
    ancestors: "[]",
  };
  put(dbPath, seeded);
  new FileControllerJournal(journalDir, "runner").append(seeded);

  const world: SupersessionWorld = {
    root,
    dbPath,
    journalDir,
    rpcCalls: [],
    acceptedProofs: [],
    conf: 6,
    rootOnChain: null,
    validInput: true,
    activeBlock: true,
    loseAcceptReply: false,
    status: { entry: entryKey, proof: null, conflicted: false, acknowledged: true },
    revision: 0,
    journalDown: false,
    batch: () => {
      const db = new BatchDatabase(dbPath);
      try { return db.get("b1"); } finally { db.close(); }
    },
    journalEntries: () => new FileControllerJournal(journalDir, "runner").entries(),
    open: async <A>(work: (controller: BoundController) => Effect.Effect<A, unknown>): Promise<A> => {
      const downFile = join(journalDir, "runner.down");
      if (world.journalDown) writeFileSync(downFile, "");
      else rmSync(downFile, { force: true });

      const baseObs: CommitmentObservationFacts = {
        txid,
        tipHeight: 200,
        tipHash: "e".repeat(64),
        minedHeight: null,
        rootHeight: null,
        anchorHeight: 200,
      };
      const ports: ControllerPorts = {
        registry: {
          boundEntries: true,
          failing: () => Effect.succeed([]),
          lookup: () => Effect.succeed({
            found: true as const,
            entry: entryKey,
            root: rootHash,
            oids: ["o1"],
            phase: "armed" as const,
            delegate,
            acknowledged: true,
            batchable: false,
          }),
          enter: () => Effect.die("unused"),
          arm: () => Effect.die("unused"),
          close: () => Effect.die("unused"),
          order: () => Effect.succeed({ oid: "o1", name: "n0@space", recipient_spk: memberScript, status: "issuing" as const }),
          commitmentStatus: (): Effect.Effect<CommitmentReceipt, never> => Effect.sync(() => ({
            entry: entryKey,
            root: rootHash,
            oids: ["o1"],
            delegate,
            revision: world.revision,
            observation: { ...baseObs, phase: "broadcast" as const, depth: null, covered: false },
            acknowledged: true,
          })),
          reportCommitment: (_b, expectedRev, facts): Effect.Effect<CommitmentReceipt, never> => Effect.sync(() => {
            world.revision = expectedRev + 1;
            return {
              entry: entryKey,
              root: rootHash,
              oids: ["o1"],
              delegate,
              revision: world.revision,
              observation: { ...facts, phase: "broadcast" as const, depth: null, covered: false },
              acknowledged: true,
            };
          }),
          supersessionStatus: () => Effect.sync(() => structuredClone(world.status)),
          acceptSupersession: (b, proof) => Effect.gen(function* () {
            const entries = world.journalEntries();
            assert.equal(entries.at(-1)?.kind, "supersession_decision");
            world.acceptedProofs.push(structuredClone(proof));
            world.status = {
              ...world.status,
              proof: {
                version: 1,
                entry: b.entry_key!,
                revision: proof.revision,
                txid: proof.txid,
                conflictTxid: proof.conflictTxid,
                blockHash: proof.blockHash,
                height: proof.height,
                tipHeight: proof.tipHeight,
                tipHash: proof.tipHash,
                active: true,
              },
            };
            if (world.loseAcceptReply) {
              return yield* Effect.fail(new (class extends Error {})("lost callback reply") as never);
            }
            return structuredClone(world.status);
          }),
        },
        delegate: () => Effect.succeed(delegate),
        broadcast: () => Effect.die("unused"),
        capture: () => Effect.succeed(null),
        height: () => Effect.succeed(200),
        commitment: {
          coreTip: () => Effect.succeed({ height: 200, hash: "e".repeat(64) }),
          spacedTip: () => Effect.succeed({ hash: "e".repeat(64) }),
          transactionPosition: () => Effect.succeed(null),
          commitmentRoot: () => Effect.succeed(null),
          newestRootAnchor: () => Effect.succeed(200),
        },
        supersession: {
          coreTip: () => Effect.sync(() => { world.rpcCalls.push("getblockchaininfo"); return { height: 200, hash: "e".repeat(64) }; }),
          spacedTip: () => Effect.sync(() => { world.rpcCalls.push("getserverinfo"); return { hash: "e".repeat(64) }; }),
          decodeRawTransaction: () => Effect.sync(() => {
            world.rpcCalls.push("decoderawtransaction");
            return {
              txid,
              vin: [{ txid: "d".repeat(64), vout: 0 }],
              vout: [{ scriptPubKey: { hex: "6a20" + rootHash } }],
            };
          }),
          getRawTransaction: conflict => Effect.sync(() => {
            world.rpcCalls.push("getrawtransaction");
            return {
              txid: conflict,
              blockhash: "b".repeat(64),
              vin: [{ txid: (world.validInput ? "d" : "9").repeat(64), vout: 0 }],
            };
          }),
          getBlockHeader: () => Effect.sync(() => {
            world.rpcCalls.push("getblockheader");
            return { height: 195, confirmations: world.conf };
          }),
          getBlockHash: () => Effect.sync(() => {
            world.rpcCalls.push("getblockhash");
            return (world.activeBlock ? "b" : "9").repeat(64);
          }),
          onchainCommitment: () => Effect.sync(() => world.rootOnChain as never),
        },
        rebroadcast: {
          inMempool: () => Effect.succeed(false),
          transactionPosition: () => Effect.succeed(null),
          sendRawTransaction: () => Effect.die("unexpected sendrawtransaction"),
        },
      };
      return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const controller = yield* BoundController.open(
          { database: dbPath, makeJournal: () => new FileControllerJournal(journalDir, "runner") },
          ports,
        );
        return yield* work(controller);
      })));
    },
    runner: () => new Runner(
      { boundEntries: true, status: () => ({ chain: { network: "regtest", best_block_hash: "e".repeat(64), blocks: 200 } }) },
      {
        operatorWallet: "w",
        capabilities: { attach_txid: false },
        btc: { call: () => ({}) },
        spaced: { call: () => ({}) },
        subs: { get: () => ({}), post: () => ({}) },
        subsRead: { get: () => ({}), post: () => ({}) },
        batch: () => world.batch() as unknown as Record<string, unknown>,
        issue: () => "b1",
        recordSupersession: (bid, conflict) => world.open(c => c.recordSupersession(bid, conflict)) as unknown as Promise<Record<string, unknown>>,
      },
      { network: "regtest" },
    ),
  };
  return world;
}

test("A47: owner confirmation and settled exact conflict are required without creating or signing any transaction", async (t) => {
  const w = makeSupersessionWorld(t);
  await assert.rejects(w.runner().supersede("b1", "f".repeat(64)), NotConfirmedError);
  assert.deepEqual(w.acceptedProofs, []);

  for (const mutate of [
    () => { w.conf = 5; },
    () => { w.rootOnChain = {}; },
    () => { w.validInput = false; },
    () => { w.activeBlock = false; },
  ]) {
    w.conf = 6; w.rootOnChain = null; w.validInput = true; w.activeBlock = true;
    mutate();
    await assert.rejects(w.open(c => c.recordSupersession("b1", "f".repeat(64))), /not settled|still includes|conflict|active|locks retained|changed/);
  }
  w.conf = 6; w.rootOnChain = null; w.validInput = true; w.activeBlock = true;

  const result = await w.runner().supersede("b1", "f".repeat(64), "b1") as unknown as SupersessionReceipt;
  assert.equal(result.proof?.active, true);
  assert.equal(w.batch().state, "superseded");
  assert.equal(w.acceptedProofs.length, 1);
  assert.equal(w.rpcCalls.some(m => m.includes("send") || m.includes("sign")), false);
});

test("A48: journal outage or lost callback reply never advances the controller without an acknowledged proof", async (t) => {
  const w = makeSupersessionWorld(t);
  w.journalDown = true;
  await assert.rejects(w.open(c => c.recordSupersession("b1", "f".repeat(64))), /journal unavailable/);
  assert.deepEqual(w.acceptedProofs, []);
  w.journalDown = false;

  w.loseAcceptReply = true;
  await assert.rejects(w.open(c => c.recordSupersession("b1", "f".repeat(64))), /lost callback reply/);
  assert.equal(w.batch().state, "broadcast");
  w.loseAcceptReply = false;

  await w.open(c => c.recordSupersession("b1", "f".repeat(64)));
  assert.equal(w.acceptedProofs.length, 1);
  assert.equal(w.batch().state, "superseded");
});

test("A49: reversal is journaled once and conflicting members refuse watch and rebroadcast", async (t) => {
  const w = makeSupersessionWorld(t);
  await w.open(c => c.recordSupersession("b1", "f".repeat(64)));
  w.status = { ...w.status, proof: { ...w.status.proof!, active: false } };

  assert.equal(await w.open(c => c.watch("b1")), "broadcast");
  assert.equal(await w.open(c => c.watch("b1")), "broadcast");
  const alerts = await w.open(c => c.alerts()) as { kind: string }[];
  assert.equal(alerts.filter(a => a.kind === "supersession_reversed").length, 1);

  w.status = { ...w.status, conflicted: true };
  w.journalDown = true;
  await assert.rejects(w.open(c => c.watch("b1")), /journal unavailable/);
  w.journalDown = false;

  await assert.rejects(w.open(c => c.watch("b1")), /manual recovery/);
  await assert.rejects(w.open(c => c.rebroadcastCommitment("b1")), /manual recovery/);
  const latestBatchEvent = w.journalEntries().filter(e => e.kind === "batch").at(-1);
  assert.equal((latestBatchEvent?.batch as { state?: string })?.state, "broadcast");
});

test("A50: registry client rejects unbound or malformed supersession proof receipts and never uses anonymous transitions", async (t) => {
  const w = makeSupersessionWorld(t);
  await w.open(c => c.recordSupersession("b1", "f".repeat(64)));
  const b = w.batch();

  const paths: string[] = [];
  let payload: unknown = structuredClone(w.status);
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      paths.push(req.url ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  assert(address && typeof address !== "string");

  const client = new HttpRegistry(`http://127.0.0.1:${address.port}`, Effect.succeed(credential));
  const good = await Effect.runPromise(client.supersessionStatus(b));
  assert.equal(good.proof?.active, true);

  for (const [key, value] of [
    ["revision", true],
    ["txid", "9".repeat(64)],
    ["height", 199],
    ["originalRaw", "00"],
  ] as const) {
    const malformed = structuredClone(w.status) as unknown as { proof: Record<string, unknown> };
    malformed.proof[key] = value;
    payload = malformed;
    await assert.rejects(Effect.runPromise(client.supersessionStatus(b)), /supersession|invalid/);
  }
  assert.equal(paths.every(p => !p.includes("transition")), true);
});

test("O76: shipped supersession command recovers lost replies and process exit, then refuses conflicted reversal without another send", async (t) => {
  for (const fault of ["before", "after", "stop-after-proof"] as const) {
    await sale(t, async w => {
      await w.prepare();
      await w.confirm("issue");
      assert.equal(sends(w), 1);
      w.facts.height = w.facts.rootHeight = null;

      if (fault === "before") w.proxy.control.beforePath = "/operator/supersessions";
      if (fault === "after") w.proxy.control.afterPath = "/operator/supersessions";

      if (fault === "stop-after-proof") {
        const stopped = await w.step("supersede", "b1", "stop-after-proof");
        assert.equal(stopped.stopped, true);
      } else {
        await assert.rejects(w.step("supersede"), /unavailable|supersession/);
      }

      const recovered = await w.step("supersede");
      assert.equal(recovered.batch.state, "superseded");
      assert.equal(w.batch().state, "superseded");
      assert.equal(sends(w), 1);

      for (const token of w.tokens) {
        assert.equal((await Effect.runPromise(w.store.order(token))).status, "converted");
      }
      await Effect.runPromise(w.store.cancel(w.tokens[1]!));
      w.supersessionValid.value = false;
      await Effect.runPromise(w.store.observe());

      for (let i = 0; i < 2; i++) {
        await assert.rejects(w.step("watch"), /manual recovery/);
        assert.equal(w.batch().state, "broadcast");
        assert.equal(sends(w), 1);
        const alerts = await w.step("alerts") as { kind: string }[];
        assert.equal(alerts.filter(a => a.kind === "supersession_reversed").length, 1);
      }
      assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "issuing");
      assert.equal((await Effect.runPromise(w.store.order(w.tokens[1]!))).status, "cancelled");
    });
  }
});
