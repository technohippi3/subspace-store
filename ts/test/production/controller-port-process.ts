/** Disposable SQLite/HTTP crash fixture. No native service or wallet is used. */
import { appendFileSync, closeSync, fsyncSync, openSync } from "node:fs";
import { SINGLE_USE } from "../../src/http-client.ts";
import { join } from "node:path";
import { Effect } from "effect";
import { BoundController } from "../../src/controller/issuance.ts";
import { BatchDatabase } from "../../src/controller/database.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { restoreControllerJournal } from "../../src/controller/restore.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import type { Batch } from "../../src/controller/records.ts";
import { credential } from "./entry-http-common.ts";
import { delegate, staticPreparation, txid } from "./controller-port-fixture.ts";

const [root, origin, mode, broadcastOrigin, bid = "b1"] = process.argv.slice(2);
if (!root || !origin || !mode) throw Error("invalid crash fixture arguments");
if (mode === "stop-inside-uncertain") {
  const patch = BatchDatabase.prototype.patch;
  BatchDatabase.prototype.patch = function (bid, fields) {
    const value = patch.call(this, bid, fields);
    // The real UPDATE has run; uncertain() still owns the uncommitted transaction.
    if (fields.state === "broadcast_uncertain") process.exit(10);
    return value;
  };
}
if (mode === "stop-after-reconcile-patch") {
  const patch = BatchDatabase.prototype.patch;
  BatchDatabase.prototype.patch = function (bid, fields) {
    const value = patch.call(this, bid, fields);
    if (fields.state === "broadcast_uncertain" && fields.answer === "restored journaled intent without an answer") process.exit(13);
    return value;
  };
}
if (mode === "stop-after-replay") {
  const replay = BatchDatabase.prototype.replay;
  BatchDatabase.prototype.replay = function (values, recovery, evidence) {
    replay.call(this, values, recovery, evidence);
    process.exit(12);
  };
}
class Journal extends FileControllerJournal {
  override append(value: Batch): void {
    if (mode === "stop-before-uncertain-append" && value.state === "broadcast_uncertain") process.exit(11);
    super.append(value);
    if (mode === "stop-after-identity" && value.state === "checkpointed" && value.entry_key ||
        mode === "stop-after-intent" && value.state === "issuing" && !value.attempted) process.exit(9);
  }
}
const registry = new HttpRegistry(origin, Effect.succeed(credential));
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  if (mode === "restore" || mode === "stop-after-replay" || mode === "stop-after-reconcile-patch") {
    const restored = restoreControllerJournal({ database: join(root, "controller.db"),
      makeJournal: () => new Journal(join(root, "controller-journal")) });
    console.log(JSON.stringify({ restored }));
    return;
  }
  const controller = yield* BoundController.open({ database: join(root, "controller.db"),
    makeJournal: () => {
      if (mode === "fail-startup") throw Error("simulated startup failure");
      return new Journal(join(root, "controller-journal"));
    } }, {
    registry: { boundEntries: true, failing: (b, issuing) => registry.failing(b, issuing), lookup: b => registry.lookup(b),
      close: b => registry.close(b), order: (b, id) => registry.order(b, id),
      enter: b => registry.enter(b).pipe(Effect.tap(() => Effect.sync(() => { if (mode === "stop-after-entry") process.exit(9); }))),
      arm: b => Effect.gen(function* () {
        if (mode === "stop-before-arm") process.exit(9);
        const answer = yield* registry.arm(b); if (mode === "stop-after-arm") process.exit(9); return answer;
      }) },
    height: () => Effect.succeed(10), preparation: staticPreparation(), delegate: () => Effect.succeed(delegate), broadcast: (space, feeRate) => Effect.promise(async () => {
      if (broadcastOrigin) {
        const reply = await fetch(new URL(`/spaces/${space}/broadcast`, broadcastOrigin), {
          method: "POST", headers: { ...SINGLE_USE, "Content-Type": "application/json" }, body: JSON.stringify({ fee_rate: feeRate }),
        });
        if (mode === "stop-after-send") process.exit(9);
        return { status: reply.status, body: await reply.text() };
      }
      const path = join(root, "controller-sends.jsonl"); appendFileSync(path, JSON.stringify({ txid }) + "\n");
      const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
      if (mode === "stop-after-send") process.exit(9);
      return { status: 200, body: JSON.stringify({ txid }) };
    }), capture: () => Effect.succeed(null),
    readback: {
      onchainCommitment: () => Effect.succeed(null), liveDelegate: () => Effect.succeed(null),
      mempoolSpendWithRoot: () => Effect.succeed(null), walletSpendWithRoot: () => Effect.succeed([]),
      commitStatus: () => Effect.succeed(null),
    },
  });
  const before = yield* controller.batch(bid);
  if (mode === "inspect" || mode === "status") {
    console.log(JSON.stringify({ batch: before, alerts: yield* controller.alerts() }));
    return;
  }
  const error = yield* (before.state === "checkpointed" ? controller.issue(bid) : controller.resume(bid))
    .pipe(Effect.match({ onSuccess: () => null, onFailure: failure => failure.message }));
  const value = yield* controller.batch(bid);
  console.log(JSON.stringify({ state: value.state, attempted: value.attempted, entry: value.entry_key, error,
    alerts: yield* controller.alerts(), readback: mode === "resume-and-readback" ? yield* controller.readback(bid) : undefined }));
})));
