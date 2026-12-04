import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Effect } from "effect";
import { SalesStore } from "../../src/application/store.ts";
import { restoreApplication } from "../../src/application/recovery.ts";
import { serveOperator } from "../../src/application/operator-http.ts";
import { parseAttendedRefundCommand, runAttendedRefundCommand } from "../../src/attended-refund-runner.ts";
import { invoice, payment, use } from "./application-fixture.ts";
import { credential } from "./entry-http-common.ts";
import { runtimeFixture } from "./runtime-fixture.ts";
import { recovered } from "./recovery-fixture.ts";
import { paymentId, sendingFixture } from "./refund-sending-fixture.ts";

type Fixture = ReturnType<typeof sendingFixture>;

async function cancelledOrder<A>(t: TestContext, work: (f: Fixture, store: SalesStore, url: string) => Promise<A>) {
  const f = sendingFixture(t);
  return use(f, store => Effect.gen(function* () {
    yield* store.listName("n0@space", 10_000);
    yield* store.pause(false);
    const order = yield* invoice(store);
    f.node.outputs = [{ ...payment(1, 10_000, 6), outpoint: paymentId }];
    yield* store.setRefundDestination(order.token, "buyer-refund");
    yield* store.cancel(order.token);
    const listener = yield* serveOperator(store, Effect.succeed(credential));
    return yield* Effect.promise(() => work(f, store, listener.url));
  }));
}

const prepare = (store: SalesStore) => Effect.runPromise(store.prepareOperatorRefund("o1", "cancellation", "buyer"));
const broadcast = (url: string, id: string, txid: string) => runAttendedRefundCommand(
  parseAttendedRefundCommand(["broadcast-refund", id, "--txid", txid, "--confirm", id]), url, credential);

async function sellerBroadcast(t: TestContext, url: string) {
  const { root, config } = await runtimeFixture(t);
  const configuration = join(root, "runtime.json");
  writeFileSync(config.credentials.operator, credential, { mode: 0o600 });
  writeFileSync(configuration, JSON.stringify({ ...config, listen: { ...config.listen, operator: Number(new URL(url).port) } }));
  const main = fileURLToPath(new URL("../../src/seller.ts", import.meta.url));
  return async (id: string, txid: string) => {
    const { stdout } = await promisify(execFile)(process.execPath,
      [main, configuration, "broadcast-refund", id, "--txid", txid, "--confirm", id], { timeout: 15_000 });
    return JSON.parse(stdout) as { txid: string };
  };
}

test("J1: the journal-only replacement observes the signed refund and preserves its reservation before any send", async (t) => {
  const { f, group } = await cancelledOrder(t, async (f, store) => ({ f, group: await prepare(store) }));
  assert.equal(f.sent.length, 0);
  const config = { ...f.config, database: join(f.root, "restored.db") }, observed: string[] = [];
  const refunds = f.adapters.refunds!, sender = refunds.sender!;
  f.adapters.refunds = { ...refunds, sender: { ...sender, observe: transactions => {
    observed.push(...transactions.map(tx => tx.txid));
    return sender.observe(transactions);
  } } };
  await Effect.runPromise(Effect.scoped(restoreApplication(config)));
  const report = await Effect.runPromise(Effect.scoped(SalesStore.inspectRecovery(config, f.adapters)));
  assert.equal(report.ready, false);
  assert.equal(report.refunds.built, 1);
  const { state } = await recovered(config);
  const restored = state.groups[0]!;
  assert.equal(restored.id, group.id);
  assert.equal(restored.transaction?.txid, group.txid);
  assert.equal(restored.charged, 10_000);
  assert(group.txid && observed.includes(group.txid));
  assert.equal(f.sent.length, 0);
});

test("J2: the attended runner withholds an unacknowledged reservation and returns a public receipt after one send", async (t) => {
  await cancelledOrder(t, async (f, store, url) => {
    const cli = await sellerBroadcast(t, url);
    f.journal.down = true;
    const reserved = await prepare(store);
    assert.equal(reserved.phase, "reserved");
    assert.equal(reserved.acknowledged, false);
    assert.equal(f.senderState.builds, 0);
    await assert.rejects(broadcast(url, reserved.id, "0".repeat(64)), /reviewed refund transaction is not current/);
    await assert.rejects(cli(reserved.id, "0".repeat(64)), /seller command failed/);
    assert.equal(f.sent.length, 0);
    f.journal.down = false;
    const built = await prepare(store);
    assert.equal(built.id, reserved.id);
    const receipt = await cli(built.id, built.txid!);
    assert.equal(receipt.txid, built.txid);
    assert.doesNotMatch(JSON.stringify(receipt), /"(raw|psbt)"/);
    assert.equal(f.sent.length, 1);
  });
});

test("J5: a locally signed refund requires journal acknowledgment before either runner or direct broadcast", async (t) => {
  await cancelledOrder(t, async (f, store, url) => {
    const cli = await sellerBroadcast(t, url);
    const refunds = f.adapters.refunds!;
    f.adapters.refunds = { ...refunds, build: request =>
      refunds.build(request).pipe(Effect.tap(() => Effect.sync(() => { f.journal.down = true; }))) };
    const built = await prepare(store);
    assert.equal(built.phase, "built");
    assert.equal(built.acknowledged, false);
    await assert.rejects(broadcast(url, built.id, built.txid!), /acknowledged/);
    await assert.rejects(cli(built.id, built.txid!), /seller command failed/);
    assert.equal(f.sent.length, 0);
    await Effect.runPromise(store.broadcastOperatorRefund(built.id, built.txid!));
    assert.equal(f.sent.length, 0);
    f.journal.down = false;
    await cli(built.id, built.txid!);
    assert.equal(f.sent.length, 1);
    assert.equal(f.senderState.builds, 1);
  });
});
