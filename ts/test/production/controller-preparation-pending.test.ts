import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import { pendingIntent, preparationHistory } from "../../src/controller/preparation-history.ts";
import { withPreparation } from "./controller-preparation-fixture.ts";
import { credential, faultProxy } from "./entry-http-common.ts";
import { checkpoint, delegate, put, using } from "./controller-port-fixture.ts";
import { batches, scripts } from "./controller-rebuild-fixture.ts";
import { payment } from "./application-fixture.ts";
import { httpPreparationNative } from "../../src/controller/preparation-adapters.ts";
import { RecoveryHostController } from "../../src/controller/recovery-host.ts";
import { readNative, saveNative } from "./controller-preparation-native.ts";

async function delayedPending(t: TestContext, target: string, root: string, clear: boolean) {
  let queued = false;
  const file = join(root, "delayed-pending.json"), server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const part of request) chunks.push(Buffer.from(part)); const raw = Buffer.concat(chunks).toString();
    if (!queued && request.url === "/operator/pending" && ((JSON.parse(raw) as { oids: string[] }).oids.length === 0) === clear) {
      queued = true; writeFileSync(file, raw); response.destroy(); return;
    }
    try { const upstream = await fetch(target + request.url, { method: request.method!, headers: { Authorization: `Bearer ${credential}` },
      ...(request.method === "POST" ? { body: raw } : {}) }); response.writeHead(upstream.status); response.end(await upstream.text()); }
    catch { response.destroy(); }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
  const address = server.address(); assert(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}`, apply: async () => {
    const response = await fetch(target + "/operator/pending", { method: "POST", headers: { Authorization: `Bearer ${credential}` }, body: readFileSync(file, "utf8") }); assert.equal(response.status, 200);
  } };
}

test("O8: TypeScript pending false acknowledgments are completed requests but withhold sync or staged transition", async (t) => {
  for (const clear of [false, true]) await withPreparation(t, async (k, f, native) => {
    await using(k, c => c.freeze("@space"));
    if (clear) native.control.after = path => { if (path === "/registry/sync") f.journal.down = true; }; else f.journal.down = true;
    await assert.rejects(using(k, c => c.stage("b1")), /not acknowledged/);
    const held = preparationHistory(k.journal.entries()); assert.equal(held.owner?.bid, "b1"); assert.equal(held.unresolved, null);
    const response = k.journal.entries().filter(e => e.kind === "preparation_effect").at(-1)!;
    assert.equal(response.operation, clear ? "pending_clear" : "pending_set"); assert.equal(response.acknowledged, false);
    assert.equal(readNative(f.root).syncs, clear ? 1 : 0); assert.equal(batches(k.database)[0]!.state, "frozen");
    f.journal.down = false; native.control.after = undefined;
    assert.equal((await using(k, c => c.stage("b1"))).state, "staged"); assert.equal(readNative(f.root).syncs, 1);
  });
});

test("TypeScript pending set and clear missing replies before or after forwarding never grant another request", async (t) => {
  for (const clear of [false, true]) for (const boundary of ["before", "after"] as const) await withPreparation(t, async (k, f, native, _store, operator) => {
    const proxy = await faultProxy(t, operator), registry = new HttpRegistry(proxy.url, Effect.succeed(credential));
    const subject = { ...k, ports: { ...k.ports, preparation: { ...k.ports.preparation, registry } } };
    await using(subject, c => c.freeze("@space"));
    const armLoss = () => { proxy.control[boundary === "before" ? "beforePath" : "afterPath"] = "/operator/pending"; };
    if (clear) native.control.after = path => { if (path === "/registry/sync") armLoss(); }; else armLoss();
    await assert.rejects(using(subject, c => c.stage("b1")), /response unavailable/);
    const history = preparationHistory(k.journal.entries()); assert.equal(history.unresolved?.operation, clear ? "pending_clear" : "pending_set");
    await assert.rejects(using(subject, c => c.stage("b1")), /reconciliation/);
    await assert.rejects(using(subject, c => c.commitLocal("b1")), /reconciliation/);
    await assert.rejects(using(subject, c => c.releaseUnsent("b1", ["o2"])), /reconciliation/);
    assert.equal(readNative(f.root).syncs, clear ? 1 : 0); assert.equal(readNative(f.root).commits, 0);
  });
});

test("TypeScript delayed old pending set or clear cannot escape into another batch after an apparent readback", async (t) => {
  for (const clear of [false, true]) await withPreparation(t, async (k, f, native, _store, operator) => {
    const proxy = await delayedPending(t, operator, f.root, clear), registry = new HttpRegistry(proxy.url, Effect.succeed(credential));
    const subject = { ...k, ports: { ...k.ports, preparation: { ...k.ports.preparation, registry } } };
    await using(subject, c => c.freeze("@space")); await assert.rejects(using(subject, c => c.stage("b1")), /response unavailable/);
    await assert.rejects(using(subject, c => c.freeze("@other")), /reconciliation/);
    await assert.rejects(using(subject, c => c.releaseUnsent("b1", ["o2"])), /reconciliation/);
    await proxy.apply();
    await assert.rejects(using(subject, c => c.stage("b1")), /reconciliation/);
    assert.equal(preparationHistory(k.journal.entries()).unresolved?.operation, clear ? "pending_clear" : "pending_set");
    assert.equal(batches(k.database).length, 1); assert.equal(readNative(f.root).commits, 0);
    native.control.after = undefined;
  });
});

test("TypeScript stage owner fences an otherwise eligible existing issuing batch before arm or broadcast", async (t) => {
  await withPreparation(t, async (k, f, native, store) => {
    await using(k, c => c.freeze("@space"));
    await Effect.runPromise(store.listName("extra@other", 1000));
    const request = await Effect.runPromise(store.request({ handle: "extra@other", script_pubkey: scripts(3)[2]! }));
    await Effect.runPromise(store.quote(request.token)); f.node.outputs.push(payment(3)); await Effect.runPromise(store.observe());
    const other = checkpoint({ bid: "b2", space: "@other", members: ["o3"], state: "issuing", root: "c".repeat(64), entry_key: "2".repeat(32), intent: 1, delegate_in: delegate, fee_rate: 1 });
    await Effect.runPromise(k.ports.registry.enter(other)); put(k.database, other); k.journal.append(other);
    native.control.loseBefore = "/registry/sync"; await assert.rejects(using(k, c => c.stage("b1")), /unavailable/);
    const before = batches(k.database).find(b => b.bid === "b2")!; assert.equal(before.attempted, 0);
    await assert.rejects(using(k, c => c.send("b2")), /preparation|reconciliation/);
    assert.equal(batches(k.database).find(b => b.bid === "b2")!.attempted, 0); assert.equal(k.calls.broadcasts, 0);
    const entry = await Effect.runPromise(k.ports.registry.lookup(other)); assert(entry.found); assert.equal(entry.phase, "open");
  });
});

const checkpointPort = {
  snapshot: (label: string) => Effect.succeed({ directory: label, objects: 3,
    storeJournal: { sequence: 1, hash: "e".repeat(64) }, controllerJournal: { sequence: 1, hash: "f".repeat(64) } }),
};

test("O188: continuation requires the exact live pending receipt and rejects a late set after clear", async (t) => {
  for (const clear of [false, true]) await withPreparation(t, async (k, f, _native, _store, operator) => {
    const invalid = await fetch(operator + "/operator/pending/receipt", {
      method: "POST", headers: { Authorization: `Bearer ${credential}` }, body: JSON.stringify({ oids: [] }),
    });
    assert.equal(invalid.status, 400);
    await invalid.text();
    const proxy = await delayedPending(t, operator, f.root, clear);
    const registry = new HttpRegistry(proxy.url, Effect.succeed(credential));
    const subject = { ...k, ports: { ...k.ports, checkpoint: checkpointPort, preparation: { ...k.ports.preparation, registry } } };
    await using(subject, c => c.freeze("@space"));
    await assert.rejects(using(subject, c => c.stage("b1")), /response unavailable/);
    const pending = preparationHistory(k.journal.entries()).unresolved!;
    const key = pendingIntent(pending);
    await assert.rejects(using(subject, c => c.continuePreparation("b1")), /acknowledged pending receipt/);
    await assert.rejects(using(subject, c => c.abortPreparation("b1")), /completed ownership/);
    assert.equal(readNative(f.root).syncs, clear ? 1 : 0);
    await proxy.apply();
    assert.equal(await Effect.runPromise(registry.pendingReceipt(["o2"], key)), false);
    f.journal.down = true;
    await assert.rejects(using(subject, c => c.continuePreparation("b1")), /acknowledged pending receipt/);
    f.journal.down = false;
    const result = await using(subject, c => c.continuePreparation("b1", "@space"));
    assert.equal(result.batch.state, "checkpointed");
    assert.equal(preparationHistory(k.journal.entries()).owner, null);
    assert.equal(k.journal.entries().filter(e => e.kind === "preparation_effect" &&
      e.phase === "intent" && e.operation === "pending_set").length, 1);
    await assert.rejects(Effect.runPromise(registry.pending(clear ? [] : pending.members, key)));
    assert.equal((await using(subject, c => c.continuePreparation("b1"))).snapshot, null);
    assert.equal(readNative(f.root).syncs, 1);
    assert.equal(readNative(f.root).commits, 1);
    assert.equal(k.calls.broadcasts, 0);
  });
});

test("O188: only abort can finish its own lost pending clear and never sends it twice", async (t) => {
  await withPreparation(t, async (k, f, _native, _store, operator) => {
    const proxy = await delayedPending(t, operator, f.root, true);
    const registry = new HttpRegistry(proxy.url, Effect.succeed(credential));
    const subject = { ...k, ports: { ...k.ports, checkpoint: checkpointPort, preparation: { ...k.ports.preparation, registry } } };
    const abort = () => using(subject, c => c.abortPreparation("b1"));
    await using(subject, c => c.freeze("@space"));
    f.journal.down = true;
    await assert.rejects(using(subject, c => c.stage("b1")), /not acknowledged/);
    f.journal.down = false;
    await assert.rejects(abort(), /response unavailable/);
    const interrupted = preparationHistory(k.journal.entries());
    assert.equal(interrupted.unresolved?.operation, "pending_clear");
    assert.equal(interrupted.aborted.has("b1"), true);
    await assert.rejects(abort(), /abort clear receipt/);
    await proxy.apply();
    await assert.rejects(using(subject, c => c.continuePreparation("b1")), /aborted|reconciliation/);
    f.journal.down = true;
    await assert.rejects(abort(), /abort clear receipt/);
    assert.deepEqual(preparationHistory(k.journal.entries()).unresolved, interrupted.unresolved);
    f.journal.down = false;
    assert.equal((await abort()).state, "rebuilt");
    assert.equal((await abort()).state, "rebuilt");
    const events = k.journal.entries();
    assert.equal(preparationHistory(events).owner, null);
    assert.deepEqual(events.filter(e => e.kind === "preparation_effect" && e.operation === "pending_clear").map(e => e.phase),
      ["intent", "confirmed"]);
    const native = readNative(f.root);
    assert.equal(native.syncs + native.parks + native.commits, 0);
  });
});

test("O189: native recovery distinguishes lost push replies, vanished jobs and completed proof work", async (t) => {
  for (const mode of ["lost", "missing", "finished"]) await withPreparation(t, async (k, f, native) => {
    const state = readNative(f.root), space = state.spaces["@space"]!;
    space.root = space.chain = "b".repeat(64); space.txid = "c".repeat(64); space.idx = 0;
    saveNative(f.root, state);
    const subject = { ...k, ports: { ...k.ports, checkpoint: checkpointPort,
      preparation: { ...k.ports.preparation, native: httpPreparationNative(native.url) } } };
    await using(subject, c => c.freeze("@space", ["o1"]));
    await using(subject, c => c.stage("b1"));
    await using(subject, c => c.commitLocal("b1"));
    if (mode === "lost") native.control.loseAfter = "/spaces/%40space/proving/push";
    let pushed = false;
    native.control.transform = (path, body) => {
      if (path.endsWith("/proving/push")) pushed = true;
      if (path.endsWith("/pipeline") && pushed && mode === "missing") {
        const row = body as { steps: object };
        return { ...row, proof_index: 1, pending_proofs: 1, proving_job_active: false, steps: { ...row.steps, proving: "pending" } };
      }
      return body;
    };
    native.control.before = async path => {
      if (mode === "finished" && pushed && path.endsWith("/pipeline")) {
        native.control.before = undefined;
        throw Error("interrupted poll");
      }
    };
    await assert.rejects(using(subject, c => c.prove("b1")));
    const peer = { get: async (path: string) => (await fetch(native.url + path)).json(),
      post: () => { throw Error("recovery must be read-only"); } };
    const host = new RecoveryHostController({ databasePath: k.database, journal: k.journal,
      store: { boundEntries: true, order: () => ({ name: "n0@space", status: "converted", recipient_spk: scripts(1)[0]! }) },
      btc: { call: () => { throw Error("unexpected RPC"); } }, spaced: { call: () => ({ state_root: space.chain }) },
      subs: peer, subsRead: peer, operatorWallet: "fixture", snapshotDir: f.root });
    try {
      const report = await host.recoveryReport();
      assert.equal(report.ready, mode === "finished", JSON.stringify(report));
      if (mode !== "finished") assert.match(JSON.stringify(report.waiting), mode === "lost" ? /outcome uncertain/ : /job disappeared/);
    } finally { host.close(); }
    if (mode === "finished") assert.equal((await using(subject, c => c.continuePreparation("b1"))).batch.state, "checkpointed");
    else await assert.rejects(using(subject, c => c.continuePreparation("b1")), /reconciliation/);
    assert.equal(readNative(f.root).pushes, 1);
    assert.equal(k.calls.broadcasts, 0);
  });
});
