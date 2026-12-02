import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { paidCancellation as paid, sendingFixture } from "./refund-sending-fixture.ts";
import { use } from "./application-fixture.ts";
import { credential, faultProxy } from "./entry-http-common.ts";

test("O66: the shipped attended runner and TypeScript client recover dropped HTTP replies with explicit cause and transaction", async (t) => {
  const f = sendingFixture(t);
  await use(f, store => Effect.gen(function* () {
    yield* paid(store, f); const op = yield* serveOperator(store, Effect.succeed(credential));
    const proxy = yield* Effect.promise(() => faultProxy(t, op.url)), token = join(f.root, "operator-token"); writeFileSync(token, credential, { mode: 0o600 });
    const client = (mode: string, gid = "", txid = "") => promisify(execFile)("python3", ["test/production/refund-runner-client.py", mode, proxy.url, token,
      f.config.database, f.config.journalDirectory, gid, txid]);
    proxy.control.afterPath = "/operator/orders/o1/refunds";
    yield* Effect.promise(() => assert.rejects(client("prepare")));
    const prepared = JSON.parse((yield* Effect.promise(() => client("prepare"))).stdout) as { gid: string; txid: string };
    proxy.control.afterPath = `/operator/refunds/${prepared.gid}/broadcast`;
    yield* Effect.promise(() => assert.rejects(client("send", prepared.gid, prepared.txid)));
    const retry = JSON.parse((yield* Effect.promise(() => client("send", prepared.gid, prepared.txid))).stdout) as { status: string; txid: string };
    assert.equal(retry.txid, prepared.txid); assert.equal(retry.status, "mempool");
    assert.equal(f.senderState.builds, 1); assert.equal(f.sent.length, 1);
  }));
});
