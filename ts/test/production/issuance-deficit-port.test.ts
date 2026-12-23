import { traceFixtureHttp } from "./fixture-http-diagnostics.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { servePending } from "../../src/application/pending-http.ts";
import type { SalesStore } from "../../src/application/store.ts";
import { kernelHttpPorts } from "../../src/controller/kernel-adapters.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import { payment, use } from "./application-fixture.ts";
import { nativeServer, readNative } from "./controller-preparation-native.ts";
import { preparationKernel, pendingCredential } from "./controller-preparation-fixture.ts";
import { local, using, type Kernel } from "./controller-port-fixture.ts";
import { batches, RecordingNative, scripts } from "./controller-rebuild-fixture.ts";
import { credential } from "./entry-http-common.ts";
import { sendingFixture } from "./refund-sending-fixture.ts";

const run = Effect.runPromise;
const tipHash = "b".repeat(64);
type Fixture = ReturnType<typeof sendingFixture>;
interface World {
  f: Fixture;
  k: Kernel;
  store: SalesStore;
  token: string;
  broadcasts: () => number;
  rollbackCount: () => number;
}

async function issuedOrder<A>(t: TestContext, phase: "lost" | "mined" | "fulfilled", work: (w: World) => Promise<A>, split = false) {
  const f = sendingFixture(t);
  f.node.tip = 210;
  f.adapters.snapshot = () => Effect.sync(() => ({ tip: f.node.tip, tipHash, outputs: structuredClone(f.node.outputs) }));
  f.adapters.certificateChain = () => Effect.succeed(true);
  return use(f, store => Effect.gen(function* () {
    const tokens: string[] = [], keys = scripts(2);
    yield* store.pause(false);
    for (const [i, key] of keys.entries()) {
      const handle = "n" + i + "@space";
      yield* store.listName(handle, 10_000);
      const order = yield* store.request({ handle, script_pubkey: key });
      tokens.push(order.token);
      yield* store.quote(order.token);
    }
    f.node.outputs = keys.map((_, i) => ({ ...payment(i + 1, 10_000), outpoint: String(i + 1).padStart(64, "0") + ":0" }));
    if (split) {
      const original = f.node.outputs[0]!;
      f.node.outputs.splice(0, 1, { ...original, sats: 2000 }, { ...original, sats: 8000, outpoint: "8".repeat(64) + ":0" });
    }
    yield* store.observe();
    const operator = yield* serveOperator(store, Effect.succeed(credential));
    const pending = yield* servePending(store, Effect.succeed(pendingCredential));
    return yield* Effect.promise(async () => {
      const native = await nativeServer(t, f.root, pending.url, pendingCredential);
      const original = preparationKernel(f, operator.url, native.url);
      const httpRegistry = new HttpRegistry(operator.url, Effect.succeed(credential));
      const release = new RecordingNative(f.root), http = kernelHttpPorts(native.url);
      const snapshot = { directory: original.directory, objects: 3, storeJournal: { sequence: 1, hash: null }, controllerJournal: { sequence: 1, hash: null } };
      let sends = 0;
      const k = {
        ...original,
        ports: {
          ...original.ports,
          ...http,
          registry: {
            ...original.ports.registry,
            supersessionStatus: (b: Parameters<HttpRegistry["supersessionStatus"]>[0]) => httpRegistry.supersessionStatus(b),
            acceptSupersession: (b: Parameters<HttpRegistry["acceptSupersession"]>[0], p: Parameters<HttpRegistry["acceptSupersession"]>[1]) => httpRegistry.acceptSupersession(b, p),
          },
          release,
          checkpoint: { snapshot: () => Effect.succeed(snapshot) },
          broadcast: (space: string, rate: number) => { sends++; return http.broadcast(space, rate); },
          supersession: {
            coreTip: () => http.commitment!.coreTip(),
            spacedTip: () => http.commitment!.spacedTip(),
            decodeRawTransaction: (rawHex: string) => Effect.sync(() => ({
              txid: rawHex.slice(2),
              vin: [{ txid: "d".repeat(64), vout: 0 }],
              vout: [{ scriptPubKey: { hex: "6a20" + (readNative(f.root).spaces["@space"]!.root ?? "0".repeat(64)) } }],
            })),
            getRawTransaction: (txid: string) => Effect.succeed({ txid, blockhash: "e".repeat(64), vin: [{ txid: "d".repeat(64), vout: 0 }] }),
            getBlockHeader: () => Effect.succeed({ height: 200, confirmations: 11 }),
            getBlockHash: () => Effect.succeed("e".repeat(64)),
            onchainCommitment: (space: string, rootHash: string) => http.commitment!.commitmentRoot(space, rootHash).pipe(Effect.map(v => v ?? null)),
          },
        },
      };
      const { batch } = await using(k, c => c.prepare("@space"));
      assert.equal(batch.state, "checkpointed");
      if (phase === "lost") native.control.loseAfter = "/spaces/%40space/broadcast";
      if (phase === "mined") native.control.transform = (path, value) => {
        if (path.startsWith("/chain/transactions/")) return { height: 100, depth: 110 };
        if (path.includes("/roots/")) return { ...(value as object), height: 100 };
        return value;
      };
      const issued = await using(k, c => c.issue("b1"));
      assert.equal(issued.state, phase === "lost" ? "broadcast_uncertain" : "broadcast");
      assert(readNative(f.root).spaces["@space"]!.txid);
      if (phase === "mined") assert.equal(await using(k, c => c.watch("b1")), "mined");
      if (phase === "fulfilled") {
        await using(k, c => c.verifyCertificates("b1"));
        await using(k, c => c.enrollPublication("b1"));
        await using(k, c => c.publish("b1", ["o1", "o2"]));
        for (const oid of ["o1", "o2"]) assert.equal((await using(k, c => c.confirmFulfillment("b1", oid))).confirmed, true);
      }
      return work({ f, k, store, token: tokens[0]!, broadcasts: () => sends, rollbackCount: () => release.state().rollbacks });
    });
  }));
}

async function deficit(w: World, sats: number) {
  const order = await run(w.store.order(w.token));
  assert.deepEqual(order.reconciling, ["post_issuance_deficit"]);
  const status = await run(w.store.operatorStatus());
  assert(status.alerts.some(a => a.order === "o1" && a.kind === "post_issuance_deficit" && a.amount === sats));
  assert.equal((await run(w.store.inspectionOrder("o1"))).price_reserve, 10_000);
  return order;
}
async function locked(w: World) {
  await assert.rejects(run(w.store.cancel(w.token)), /issuing|fulfilled|reconciliation/);
  for (const kind of ["cancellation", "excess"] as const) await assert.rejects(run(w.store.prepareOperatorRefund("o1", kind, "buyer")));
  assert.equal(w.f.sent.length, 0);
}
function unchanged(w: World) {
  assert.equal(w.broadcasts(), 1);
  assert.equal(w.rollbackCount(), 0);
  assert.equal(readNative(w.f.root).commits, 1);
  assert.equal(batches(w.k.database).length, 1);
}

test("N7: loss of the issuance response and payment holds the original reservation and forbids another send", async (t) => {
  traceFixtureHttp(t);
  await issuedOrder(t, "lost", async w => {
    w.f.node.outputs.shift();
    assert.equal((await deficit(w, 10_000)).status, "issuing");
    await locked(w);
    const later = await run(w.store.request({ handle: "n0@space", script_pubkey: scripts(3)[2]! }));
    await assert.rejects(run(w.store.quote(later.token)), /taken/);
    await assert.rejects(using(w.k, c => c.resume("b1")), /no unattempted/);
    await assert.rejects(using(w.k, c => c.rollbackLocal("b1")), /possible send|known-unsent/);
    assert.equal(local(w.k.database).state, "broadcast_uncertain");
    unchanged(w);
  });
});

test("N8: a two-confirmation payment retains the mined commitment and both members", async (t) => {
  traceFixtureHttp(t);
  await issuedOrder(t, "mined", async w => {
    const original = local(w.k.database);
    w.f.node.outputs[0]!.confirmations = 2;
    await deficit(w, 10_000);
    await locked(w);
    assert.equal(await using(w.k, c => c.watch("b1")), "mined");
    assert.equal(local(w.k.database).root, original.root);
    assert.deepEqual(local(w.k.database).members, ["o1", "o2"]);
    unchanged(w);
  });
});

test("N12: a mined shortfall grants no rollback, replacement or supersession authority", async (t) => {
  traceFixtureHttp(t);
  await issuedOrder(t, "mined", async w => {
    w.f.node.outputs[0]!.confirmations = 2;
    await deficit(w, 10_000);
    await assert.rejects(using(w.k, c => c.rollbackLocal("b1")), /possible send|known-unsent/);
    await assert.rejects(using(w.k, c => c.freeze("@space")), /another batch is open/);
    await assert.rejects(using(w.k, c => c.recordSupersession("b1", "f".repeat(64))), /still includes|remains on chain|locks retained|unavailable/);
    const b = local(w.k.database);
    await assert.rejects(run(w.store.registry.supersessions.accept({ entry: b.entry_key, root: b.root, oids: b.members,
      delegate: b.delegate_in, revision: 1, txid: b.txid, originalRaw: b.raw, conflictTxid: "f".repeat(64),
      blockHash: "e".repeat(64), height: 200, tipHeight: 210, tipHash, rootAbsent: true, confirm: b.entry_key })), /observation changed|verification unavailable/);
    assert.equal(local(w.k.database).state, "mined");
    assert.equal((await run(w.store.order(w.token))).status, "issuing");
    unchanged(w);
  });
});

test("N9: losing a fulfilled payment preserves the buyer's delivery and the price reserve", async (t) => {
  traceFixtureHttp(t);
  await issuedOrder(t, "fulfilled", async w => {
    const before = (await run(w.store.inspectionOrder("o1"))).fulfillment;
    assert(before);
    w.f.node.outputs.shift();
    assert.equal((await deficit(w, 10_000)).status, "fulfilled");
    assert.deepEqual((await run(w.store.inspectionOrder("o1"))).fulfillment, before);
    await locked(w);
    unchanged(w);
  });
});

test("N10: the fulfilled deficit clears when the re-mined payment reaches three confirmations", async (t) => {
  traceFixtureHttp(t);
  await issuedOrder(t, "fulfilled", async w => {
    const original = w.f.node.outputs.shift()!;
    await deficit(w, 10_000);
    original.confirmations = 2;
    w.f.node.outputs.push(original);
    await deficit(w, 10_000);
    original.confirmations = 3;
    const order = await run(w.store.order(w.token));
    assert.deepEqual(order.reconciling, []);
    assert.equal(order.status, "fulfilled");
    assert.equal((await run(w.store.inspectionOrder("o1"))).price_reserve, 10_000);
  });
});

test("N11: recording a fulfilled merchant loss clears the reason and survives a store reopen", async (t) => {
  traceFixtureHttp(t);
  const saved = await issuedOrder(t, "fulfilled", async w => {
    w.f.node.outputs.shift();
    await deficit(w, 10_000);
    await run(w.store.recordMerchantLoss("o1", "post_issuance_deficit"));
    const status = await run(w.store.operatorStatus());
    assert.equal(status.orders.find(o => o.order === "o1")!.losses.post_issuance_deficit, 10_000);
    assert.deepEqual((await run(w.store.order(w.token))).reconciling, []);
    return { f: w.f, token: w.token };
  });
  await use(saved.f, store => Effect.gen(function* () {
    const order = yield* store.order(saved.token), status = yield* store.operatorStatus();
    assert.equal(status.orders.find(o => o.order === "o1")!.losses.post_issuance_deficit, 10_000);
    assert.deepEqual(order.reconciling, []);
    assert.equal(order.status, "fulfilled");
  }));
});

test("N13: a recorded 8000 loss suppresses repeat alerts and only the additional 2000 is reported", async (t) => {
  traceFixtureHttp(t);
  await issuedOrder(t, "fulfilled", async w => {
    w.f.node.outputs = w.f.node.outputs.filter(o => o.sats !== 8000);
    await deficit(w, 8000);
    await run(w.store.recordMerchantLoss("o1", "post_issuance_deficit"));
    const before = (await run(w.store.operatorStatus())).alerts.length;
    for (let i = 0; i < 2; i++) {
      w.f.node.tip++;
      assert.deepEqual((await run(w.store.order(w.token))).reconciling, []);
    }
    assert.equal((await run(w.store.operatorStatus())).alerts.length, before);
    w.f.node.outputs = w.f.node.outputs.filter(o => o.sats !== 2000);
    assert.equal((await deficit(w, 2000)).status, "fulfilled");
    const status = await run(w.store.operatorStatus());
    assert.equal(status.alerts.at(-1)!.amount, 2000);
    assert.equal(status.alerts.at(-1)!.kind, "post_issuance_deficit");
    assert.equal(status.orders.find(o => o.order === "o1")!.losses.post_issuance_deficit, 8000);
  }, true);
});
