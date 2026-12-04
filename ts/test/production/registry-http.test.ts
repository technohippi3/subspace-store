import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { fixture, invoice, payment, setup, use } from "./application-fixture.ts";

const operator = "mock-operator-entry-credential".padEnd(48, "x");
test("O10: the Python runner and controller gate use current TypeScript journal evidence before a send", async (t) => {
  const f = fixture(t), file = join(f.root, "mock-operator-token"); writeFileSync(file, operator, { mode: 0o600 });
  await use(f, store => Effect.gen(function* () {
    yield* setup(store); yield* invoice(store); f.node.outputs = [payment(1)]; yield* store.observe();
    const op = yield* serveOperator(store, Effect.succeed(operator));
    const client = async (mode: string) => {
      const result = await promisify(execFile)("python3", ["test/production/runner-registry-client.py", mode, op.url, file,
        f.config.database, f.config.journalDirectory]);
      return JSON.parse(result.stdout) as { ok?: boolean; sent?: number; attempted?: number };
    };
    assert.equal((yield* Effect.promise(() => client("inspect"))).ok, true);
    assert.equal((yield* Effect.promise(() => client("controller-down"))).sent, 0);
    f.journal.down = true;
    assert.equal((yield* Effect.promise(() => client("store-down"))).sent, 0);
    assert.equal((yield* store.inspectionOrder("o1")).journaled_status, "issuing");
    f.journal.down = false;
    assert.deepEqual(yield* Effect.promise(() => client("send")), { sent: 1, attempted: 1 });
  }));
});
