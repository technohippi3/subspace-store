import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Effect } from "effect";
import { BatchDatabase } from "../../src/controller/database.ts";
import { BoundController } from "../../src/controller/issuance.ts";
import { FileControllerJournal, latest } from "../../src/controller/journal.ts";
import type { CapturedTransaction, ControllerPorts } from "../../src/controller/ports.ts";
import { checkpoint, put } from "./controller-port-fixture.ts";
import { scripts } from "./controller-rebuild-fixture.ts";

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
  let txs: Record<string, number | null | undefined> = { [t0]: 400, [t2]: null, [t3]: null, [t4]: null };
  const vins: Record<string, string[]> = {
    [t4]: [t3, t0],
    [t3]: [t2],
    [t2]: [t0],
  };
  const raws: Record<string, string> = { [t0]: "02" + t0, [t2]: raw2, [t3]: raw3, [t4]: raw4 };
  const sentRaw: string[] = [];

  const computeAncestors = (txid: string): [string, string][] => {
    const out: [string, string][] = [];
    const seen = new Set<string>();
    const visit = (cur: string) => {
      for (const parent of vins[cur] ?? []) {
        if (seen.has(parent)) continue;
        seen.add(parent);
        if (!(parent in txs)) continue;
        const height = txs[parent];
        if (typeof height === "number" && height > 0) continue;
        visit(parent);
        out.push([parent, raws[parent]!]);
      }
    };
    visit(txid);
    return out;
  };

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
      capture: batch => Effect.sync((): CapturedTransaction | null => {
        if (!batch.txid || !(batch.txid in txs)) return null;
        return {
          txid: batch.txid,
          raw: raws[batch.txid]!,
          ancestors: computeAncestors(batch.txid),
        };
      }),
      height: () => Effect.succeed(500),
      rebroadcast: {
        rawMempool: () => Effect.sync(() => Object.entries(txs).filter(([, h]) => h === null).map(([id]) => id)),
        transactionPosition: id => Effect.sync(() => {
          const h = txs[id];
          return typeof h === "number" ? { height: h, depth: 500 - h } : null;
        }),
        sendRawTransaction: rawHex => Effect.sync(() => {
          sentRaw.push(rawHex);
          const id = rawHex.slice(2);
          txs[id] = null;
          return id;
        }),
      },
    };
    return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const c = yield* BoundController.open(
        { database: dbPath, makeJournal: () => new FileControllerJournal(journalDir, "runner") },
        ports,
      );
      return yield* work(c);
    })));
  };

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
