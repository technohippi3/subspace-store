// Copied into the temporary ts/ root during O149 replay execution.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Effect as Fx, Scope } from "../../ts/test/fixtures/pinned-effect.ts";
const { Effect } = await import(new URL("./pinned-effect.ts", import.meta.url).href) as typeof import("../../ts/test/fixtures/pinned-effect.ts");
const { restoreApplication } = (await import(new URL("./src/application/recovery.ts", import.meta.url).href)) as {
  restoreApplication: (opts: Record<string, unknown>) => Fx.Effect<any, Error, Scope.Scope>;
};
const { RecoveryCommand, SshJournal } = (await import(new URL("./src/storage/ssh-journal.ts", import.meta.url).href)) as {
  RecoveryCommand: new (node: string, client: string, config: string) => { request<T>(req: object): T };
  SshJournal: new (cmd: any) => any;
};
const { DurableStore } = (await import(new URL("./src/storage/store.ts", import.meta.url).href)) as {
  DurableStore: {
    open(opts: Record<string, unknown>): Fx.Effect<
      {
        checkpoint(): Fx.Effect<{ sequence: number }, Error>;
        status(): Fx.Effect<unknown, Error>;
        confirm(sequence: number): Fx.Effect<boolean, Error>;
      },
      Error,
      Scope.Scope
    >;
  };
};
const { refundPolicy } = (await import(new URL("./test/production/application-fixture.ts", import.meta.url).href)) as {
  refundPolicy: unknown;
};
import { startRestoreTiming } from "./timing.mts";

const [configFile, root, workload] = process.argv.slice(2);
if (!configFile || !root) throw Error("usage: run.ts <configFile> <root>");
mkdirSync(join(root, "journal"), { mode: 0o700 });
const command = new RecoveryCommand(
  process.execPath,
  join(process.env.SUBSPACE_PACKAGE_CLIENT_DIRECTORY!, "client.ts"),
  configFile,
);
const finishTiming = startRestoreTiming(root);
const began = performance.now();
const originalRequest = command.request.bind(command);
let failedCommand: Record<string, unknown> | undefined;
command.request = <T>(request: object): T => {
  const start = performance.now();
  try {
    return originalRequest<T>(request);
  } catch (error) {
    const req = request as { op?: unknown; after?: unknown; limit?: unknown };
    failedCommand = { operation: req.op, after: req.after, limit: req.limit, elapsedMs: performance.now() - start };
    throw error;
  }
};
let receipt: any;
try {
  receipt = await Effect.runPromise(
    Effect.scoped(
      restoreApplication({
        database: join(root, "restored.db"),
        journalDirectory: join(root, "journal"),
        riskBudgetSats: 1_000_000,
        refundPolicy,
        makeJournal: () => new SshJournal(command),
      }),
    ),
  );
  assert.equal(receipt.acknowledged, true);
  assert.equal(receipt.orders.total, 10000);
  assert.equal(receipt.orders.unknown_payment_history, workload === "--paid-history" ? 7990 : 7995);
  assert.equal(receipt.sales_paused, true);
  assert.equal(receipt.restore_required, true);
} catch (error) {
  writeFileSync(join(root, "partial-timings.json"), JSON.stringify({ failedCommand, timings: finishTiming() }), { mode: 0o600 });
  throw error;
}
command.request = originalRequest;
const applicationMilliseconds = Math.round(performance.now() - began);
const timings = finishTiming();
console.log(JSON.stringify({ phase: "restore", nodeVersion: process.version, receipt, applicationMilliseconds, timings }));
const measurements = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const storage = yield* DurableStore.open({
        database: join(root, "restored.db"),
        journalDirectory: join(root, "journal"),
        requireRestore: true,
        makeJournal: () => new SshJournal(command),
      });
      const position = yield* storage.checkpoint();
      let started = performance.now();
      yield* storage.status();
      const statusMilliseconds = performance.now() - started;
      const samples: number[] = [];
      for (let i = 0; i < (workload === "--paid-history" ? 3 : 1); i++) {
        started = performance.now();
        const acknowledged = yield* storage.confirm(position.sequence);
        samples.push(Math.round(performance.now() - started));
        assert.equal(acknowledged, true);
      }
      return {
        phase: "guard",
        statusMilliseconds: Math.round(statusMilliseconds),
        liveGuardMilliseconds: samples[0],
        ...(workload === "--paid-history" && {
          liveGuardSamplesMilliseconds: samples,
          allGuardsWithinTarget: samples.every(ms => ms < 1000),
        }),
        scope: "actual DurableStore.confirm current-head full-live-prefix guard; lower bound for a guarded request, not an HTTP latency claim",
      };
    }),
  ),
);
console.log(JSON.stringify(measurements));
