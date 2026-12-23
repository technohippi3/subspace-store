import { sale, sends, publications } from "./pilot-sale-fixture.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { fixture, use } from "./application-fixture.ts";
import { credential } from "./entry-http-common.ts";
import { withPreparation } from "./controller-preparation-fixture.ts";
import { paidMembers } from "./controller-rebuild-fixture.ts";
import { kernel, local, using } from "./controller-port-fixture.ts";

test("X1: the controller freezes only the remaining paid member after a buyer cancels", async (t) => {
  await withPreparation(t, async (k, _f, _native, store, _operator, tokens) => {
    await Effect.runPromise(store.cancel(tokens[0]!));
    const batch = await using(k, controller => controller.freeze("@space"));
    assert.deepEqual(batch.members, ["o2"]);
    assert.equal((await Effect.runPromise(store.order(tokens[0]!))).status, "cancelled");
    assert.equal(k.calls.broadcasts, 0);
  });
});

test("X4: losing the broadcast answer keeps the buyer locked and forbids a second send", async (t) => {
  const f = fixture(t);
  await use(f, store => Effect.gen(function* () {
    const tokens = yield* paidMembers(store, f);
    const operator = yield* serveOperator(store, Effect.succeed(credential));
    const k = kernel(f.root, operator.url);
    k.calls.broadcastError = true;
    const issued = yield* Effect.promise(() => using(k, controller => controller.issue("b1")));
    assert.equal(issued.state, "broadcast_uncertain");
    yield* Effect.promise(() => assert.rejects(Effect.runPromise(store.cancel(tokens[0]!)), /issuing/));
    yield* Effect.promise(() => assert.rejects(using(k, controller => controller.resume("b1")), /unattempted|already attempted/));
    assert.equal((yield* store.order(tokens[0]!)).status, "issuing");
    yield* Effect.promise(() => assert.rejects(using(k, controller => controller.rollbackLocal("b1")), /possible send|known-unsent/));
    assert.equal(local(k.database).state, "broadcast_uncertain");
    assert.equal(k.calls.broadcasts, 1);
  }));
});

test("X2: cancellation during proof rebuilds the paid successor and leaves the refund available", async (t) => {
  await sale(t, async w => {
    await Effect.runPromise(w.store.setRefundDestination(w.tokens[0]!, "buyer-refund"));
    await w.step("commit");
    let enter!: () => void, unblock!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const release = new Promise<void>(resolve => { unblock = resolve; });
    w.native.control.before = async path => {
      if (path.endsWith("/pipeline")) { enter(); await release; }
    };
    const proving = w.step("prove");
    try {
      await Promise.race([entered, proving.then(() => { throw Error("proof bypassed native pipeline"); })]);
      await Effect.runPromise(w.store.cancel(w.tokens[0]!));
    } finally { unblock(); }
    await proving;
    assert.equal((await w.confirm("continue")).state, "checkpointed");
    await w.confirm("issue");
    assert.equal(w.batch().state, "rebuilt");
    assert.deepEqual(w.batch("b2").members, ["o2"]);
    assert.equal(w.calls.filter(path => path.endsWith("/rollback-local")).length, 1);
    assert.equal(sends(w), 0);
    const refund = await Effect.runPromise(w.store.prepareOperatorRefund("o1", "cancellation", "buyer"));
    assert(refund.txid);
    await Effect.runPromise(w.store.broadcastOperatorRefund(refund.id, refund.txid));
    assert.equal(w.f.sent.length, 1);
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "cancelled");
  });
});

test("X3: cancellation and issuance serialize in both orders and when they race", async (t) => {
  for (const order of ["cancel-first", "issue-first", "concurrent"]) await sale(t, async w => {
    await w.prepare();
    const cancel = () => Effect.runPromise(w.store.cancel(w.tokens[0]!));
    let cancelled: boolean;
    if (order === "cancel-first") { await cancel(); await w.step("issue"); cancelled = true; }
    else if (order === "issue-first") { await w.step("issue"); await assert.rejects(cancel(), /issuing/); cancelled = false; }
    else {
      const [issue, cancellation] = await Promise.allSettled([w.step("issue"), cancel()]);
      assert.equal(issue.status, "fulfilled"); cancelled = cancellation.status === "fulfilled";
    }
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, cancelled ? "cancelled" : "issuing");
    assert.equal(sends(w), cancelled ? 0 : 1);
    if (cancelled) assert.deepEqual(w.batch("b2").members, ["o2"]);
  });
});

test("X5: elapsed days and negative readback cannot free an uncertain order", async (t) => {
  await sale(t, async w => {
    await w.prepare(); w.native.control.loseAfter = "/spaces/%40space/broadcast";
    assert.equal((await w.confirm("issue")).state, "broadcast_uncertain");
    w.f.node.now += 3 * 86400; w.f.node.tip += 300;
    writeFileSync(join(w.f.root, "mempool-absent"), "");
    assert.equal((await w.step("readback")).adopted, false);
    await assert.rejects(Effect.runPromise(w.store.cancel(w.tokens[0]!)), /issuing/);
    assert.equal(w.batch().state, "broadcast_uncertain"); assert.equal(sends(w), 1);
  });
});

test("X6: a mined commitment reorg keeps its price locked against cancellation", async (t) => {
  await sale(t, async w => {
    await w.prepare(); await w.confirm("issue");
    w.facts.height = w.facts.rootHeight = 100;
    assert.equal((await w.step("watch")).phase, "mined");
    w.facts.height = w.facts.rootHeight = null;
    assert.equal((await w.step("watch")).phase, "broadcast");
    await assert.rejects(Effect.runPromise(w.store.cancel(w.tokens[0]!)), /issuing/);
    assert.equal(sends(w), 1);
  });
});

test("X8: the buyer cannot cancel after verified relay fulfillment", async (t) => {
  await sale(t, async w => {
    await w.prepare(); await w.confirm("issue"); await w.confirm("certify"); await w.confirm("publish");
    for (const oid of ["o1","o2"]) {
      assert.equal((await w.cli(["fulfill", "b1", oid, "--confirm", oid])).delivery.confirmed, true);
    }
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "fulfilled");
    await assert.rejects(Effect.runPromise(w.store.cancel(w.tokens[0]!)), /issuing|fulfilled/);
    assert.equal(publications(w), 1); assert.equal(sends(w), 1);
  });
});

test("X9: refunding excess on an issuing order preserves the original price reserve", async (t) => {
  await sale(t, async w => {
    w.f.node.outputs[0] = { ...w.f.node.outputs[0]!, sats: 13_000, outpoint: "9".repeat(64) + ":0" };
    await w.prepare(); await w.confirm("issue");
    await Effect.runPromise(w.store.setRefundDestination(w.tokens[0]!, "buyer-refund"));
    const refund = await Effect.runPromise(w.store.prepareOperatorRefund("o1", "excess", "buyer"));
    assert.equal(refund.charged_sats, 3000);
    assert(refund.txid);
    await Effect.runPromise(w.store.broadcastOperatorRefund(refund.id, refund.txid));
    assert.equal(w.f.sent.length, 1); assert.equal((await Effect.runPromise(w.store.inspectionOrder("o1"))).price_reserve, 10_000);
    await assert.rejects(Effect.runPromise(w.store.cancel(w.tokens[0]!)), /issuing/); assert.equal(sends(w), 1);
  });
});

test("X7: confirmed bound delegate conflict plus root absence restores paid state before cancellation", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    await w.confirm("issue");
    w.facts.height = w.facts.rootHeight = null;
    const out = await w.step("supersede");
    assert.equal(out.batch.state, "superseded");
    assert.equal(w.batch().state, "superseded");
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "converted");
    const cancelled = await Effect.runPromise(w.store.cancel(w.tokens[0]!));
    assert.equal(cancelled.cancellation, "final");
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "cancelled");
  });
});

test("X10: reversed supersession relocks paid members and records an incident for a cancelled member", async (t) => {
  for (const cancel of [false, true]) {
    await sale(t, async w => {
      await w.prepare();
      await w.confirm("issue");
      w.facts.height = w.facts.rootHeight = null;
      await w.step("supersede");
      if (cancel) await Effect.runPromise(w.store.cancel(w.tokens[0]!));
      w.supersessionValid.value = false;
      await Effect.runPromise(w.store.observe());
      if (cancel) {
        await assert.rejects(w.step("watch"), /manual recovery/);
        assert.equal(w.batch().state, "broadcast");
        const alerts = await w.step("alerts") as { kind: string }[];
        assert(alerts.some(a => a.kind === "supersession_reversed"));
        const order = await Effect.runPromise(w.store.order(w.tokens[0]!));
        assert.equal(order.status, "cancelled");
        assert.equal(order.recovery_incident?.open, true);
      } else {
        const watched = await w.step("watch");
        assert.equal(watched.phase, "broadcast");
        assert.equal(w.batch().state, "broadcast");
        assert((watched.alerts as { kind: string }[]).some(a => a.kind === "supersession_reversed"));
        const order = await Effect.runPromise(w.store.order(w.tokens[0]!));
        assert.equal(order.status, "issuing");
        await assert.rejects(Effect.runPromise(w.store.cancel(w.tokens[0]!)), /issuing/);
      }
      await assert.rejects(w.prepare(), /another batch is open/);
    });
  }
});
