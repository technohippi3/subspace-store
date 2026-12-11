#!/usr/bin/env node
/** Generate actual controller abort history with recording native/store ports.
 *
 * Run on the fixture host over encrypted SSH, then materialize the database in
 * the stopped guest. Guest maintenance still uses its installed encrypted client.
 * This is lifecycle evidence; the fixture order has no financial history.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const [releaseDir, configPath] = process.argv.slice(2);
if (!releaseDir || !configPath) throw Error("usage: fixture-abort.ts <release> <config>");

const appRoot = process.env.SUBSPACE_PACKAGE_APPLICATION_SOURCE ?? resolve(HERE, "../..");
const { Effect } = await import(pathToFileURL(join(appRoot, "ts/test/fixtures/pinned-effect.ts")).href) as typeof import("../../ts/test/fixtures/pinned-effect.ts");
const tsSrc = join(appRoot, "ts/src");

const { BatchDatabase } = await import(pathToFileURL(join(tsSrc, "controller/database.ts")).href);
const { RemoteControllerJournal } = await import(pathToFileURL(join(tsSrc, "controller/journal.ts")).href);
const { PreparationBarrier, preparationHistory } = await import(pathToFileURL(join(tsSrc, "controller/preparation-history.ts")).href);
const { abortPreparation } = await import(pathToFileURL(join(tsSrc, "controller/preparation-abort.ts")).href);
const { successorDigest } = await import(pathToFileURL(join(tsSrc, "controller/rebuild-records.ts")).href);
const { batch: validBatch } = await import(pathToFileURL(join(tsSrc, "controller/records.ts")).href);
const { RecoveryCommand } = await import(pathToFileURL(join(tsSrc, "storage/ssh-journal.ts")).href);

const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
  database: string;
  recoveryConfig: string;
  node: string;
};

{
  const initConn = new DatabaseSync(cfg.database);
  try {
    const row = initConn.prepare("select count(*) as c from batches").get() as { c: number };
    if (row.c !== 0) throw Error("empty fixture controller required");
  } finally {
    initConn.close();
  }
}

const calls: string[][] = [];
const order = {
  oid: "o1",
  name: "cancelled@space",
  recipient_spk: "5120" + "1".padStart(64, "0"),
  status: "cancelled" as const,
};
const digest = successorDigest([order]);

const backend = new RecoveryCommand(cfg.node, join(releaseDir, "client/client.ts"), cfg.recoveryConfig);
const journal = new RemoteControllerJournal(backend);
const db = new BatchDatabase(cfg.database);

try {
  const b1 = validBatch({
    bid: "b1",
    space: "@space",
    members: ["o1"],
    digest,
    state: "frozen",
    prior_root: null,
    root: null,
    delegate_in: null,
    fee_rate: null,
    txid: null,
    mined_height: null,
    intent: 0,
    attempted: 0,
    supersedes: null,
    answer: null,
    raw: null,
    recovery_paused: 0,
    ancestors: null,
    entry_key: null,
    release_failed: null,
  });
  db.insert(b1);
  journal.append(b1);

  const barrier = new PreparationBarrier(journal);
  barrier.acquire(b1);
  barrier.intent(b1, "pending_set", []);
  barrier.confirm(b1, "pending_set", [], true);

  const ports = {
    registry: {
      converted: () => Effect.succeed([]),
      inspect: (oid: string) => {
        if (oid !== "o1") throw Error(`unexpected oid ${oid}`);
        return Effect.succeed(order);
      },
      batchable: () => Effect.succeed(false),
      pending: (oids: readonly string[]) => {
        calls.push([...oids]);
        return Effect.succeed(true);
      },
    },
    native: {
      pipeline: () =>
        Effect.succeed({
          root: null,
          txid: null,
          has_pending: false,
          staged_count: 0,
          commitment_idx: null,
          steps: {
            local: "pending",
            proving: "pending",
            broadcast: "pending",
            confirmed: "pending",
            finalized: "pending",
            published: "pending",
          },
        }),
      page: () => Effect.succeed({ page: 1, pages: 1, total: 0, handles: [] }),
      handle: () => Effect.succeed(null),
      sync: () => Effect.succeed({}),
      park: () => Effect.succeed({}),
      commit: () => Effect.succeed({}),
    },
    chainRoot: () => Effect.succeed(null),
  };

  const aborted = (await Effect.runPromise(abortPreparation(db, journal, ports, "b1"))) as { state: string };
  await Effect.runPromise(abortPreparation(db, journal, ports, "b1"));

  const rows = journal.entries();
  const state = preparationHistory(rows);
  if (aborted.state !== "rebuilt" || state.owner !== null || calls.length !== 1 || calls[0]!.length !== 0) {
    throw Error("abort state verification failed");
  }
  const protocolRow = rows.find((r: any) => r.kind === "controller_protocol");
  if (!protocolRow) throw Error("missing controller_protocol record");

  db.close();
  const finConn = new DatabaseSync(cfg.database);
  try {
    finConn.exec("pragma wal_checkpoint(TRUNCATE)");
  } finally {
    finConn.close();
  }

  process.stdout.write(
    JSON.stringify({
      state: aborted.state,
      journalPosition: rows.length,
      pendingClears: calls.length,
      protocolPosition: protocolRow.seq,
    }) + "\n",
  );
} finally {
  db.close();
}
