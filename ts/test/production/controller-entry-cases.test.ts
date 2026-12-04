import { test } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Effect } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import { selectTypeScriptStoreProtocol } from "../../src/controller-runner.ts";
import { fixture, use } from "./application-fixture.ts";
import { paidPair } from "./entry-fixture.ts";
import { credential, faultProxy } from "./entry-http-common.ts";
import { checkpoint, delegate, kernel, local, using } from "./controller-port-fixture.ts";
import { issue, prepared, resume, runner, seedCheckpoint } from "./controller-runner-fixture.ts";



test("A24: TypeScript protocol selection refuses invalid modes and malformed entry receipts without fallback", async (t) => {
  let setups = 0, storeCalls = 0, nativeCalls = 0, anonymous = 0;
  for (const host of [{ store: { implementation: "python" } }, { store: { implementation: "unknown" } }, { store: {} }, {}]) {
    assert.throws(() => { selectTypeScriptStoreProtocol(host); setups++; storeCalls++; nativeCalls++; anonymous++; }, /unsupported store implementation/);
  }
  assert.equal(selectTypeScriptStoreProtocol({ store: { implementation: "typescript" } }), "typescript");
  assert.equal(setups, 0); assert.equal(storeCalls, 0); assert.equal(nativeCalls, 0); assert.equal(anonymous, 0);

  const batch = checkpoint({ entry_key: "1".repeat(32), delegate_in: delegate });
  const receipt = { found: true, entry: batch.entry_key, root: batch.root, oids: batch.members, phase: "open", delegate: null, acknowledged: true, batchable: true };
  let raw = JSON.stringify(receipt), lookups = 0;
  const server = createServer((request, response) => {
    if (request.url === "/operator/issuing") anonymous++;
    else { assert.equal(request.url, "/operator/issuance-entries/lookup"); lookups++; }
    assert.equal(request.headers.authorization, `Bearer ${credential}`); response.end(raw);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
  const address = server.address(); assert(address && typeof address !== "string");
  const registry = new HttpRegistry(`http://127.0.0.1:${address.port}`, Effect.succeed(credential));
  for (const bad of [{ ...receipt, entry: "2".repeat(32) }, { ...receipt, root: "b".repeat(64) },
    { ...receipt, oids: ["o1"] }, { ...receipt, oids: ["o2", "o1"] }, { ...receipt, acknowledged: 1 },
    { ...receipt, found: 1 }, { ...receipt, extra: true }, { ...receipt, phase: "closed" },
    { ...receipt, phase: "armed", delegate: "d".repeat(64) + ":4294967296" }, { found: false, extra: true }]) {
    raw = JSON.stringify(bad); await assert.rejects(Effect.runPromise(registry.lookup(batch)), /controller/);
  }
  raw = JSON.stringify(receipt).replace('"found":true', '"found":true,"\u0066ound":true');
  await assert.rejects(Effect.runPromise(registry.lookup(batch)), /duplicate/);
  assert.equal(anonymous, 0); assert.equal(lookups, 11); assert.equal(setups, 0); assert.equal(storeCalls, 0); assert.equal(nativeCalls, 0);
});

test("A25: TypeScript runner restart retains one acknowledged entry identity and one send", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t); seedCheckpoint(f.root);
  await use(f, store => Effect.gen(function* () {
    yield* paidPair(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, listener.url), down = join(f.root, "controller-journal", "runner.down");
      writeFileSync(down, "");
      const refused = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, issue);
      assert.equal(refused.state, "checkpointed"); assert.equal(refused.key, null); assert.equal(refused.sends, 0);
      assert.match(refused.error ?? "", /journal/); assert.equal(proxy.control.lookups, 0); assert.equal(proxy.control.creates, 0);
      unlinkSync(down); proxy.control.after = true;
      const lost = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, issue);
      assert.equal(lost.state, "checkpointed"); assert(lost.key); assert.equal(lost.sends, 0);
      assert.match(lost.error ?? "", /registry response unavailable/); assert.equal(proxy.control.upstreamCreates, 1);
      const journal = new FileControllerJournal(join(f.root, "controller-journal"), "runner");
      assert(journal.entries().some(event => event.kind === "batch" && (event.batch as { entry_key?: string }).entry_key === lost.key));
      const recovered = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, issue);
      assert.equal(recovered.state, "broadcast", recovered.error ?? undefined); assert.equal(recovered.key, lost.key); assert.equal(recovered.sends, 1);
      assert.equal(recovered.error, null); assert.equal(proxy.control.creates, 1); assert.equal(proxy.control.upstreamCreates, 1);
      const reopened = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, resume);
      assert.equal(reopened.state, "broadcast"); assert.equal(reopened.key, lost.key); assert.equal(reopened.sends, 1);
      assert.match(reopened.error ?? "", /unattempted|already attempted/);
      assert.equal(proxy.control.creates, 1); assert.equal(proxy.control.upstreamCreates, 1);
    });
  }));
});

test("A26: TypeScript controller checks the live intent before first arm and refuses a second send", async (t) => {
  const f = fixture(t);
  await use(f, store => Effect.gen(function* () {
    yield* paidPair(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, listener.url), k = kernel(f.root, proxy.url);
      k.journal.afterAppend = b => { if (b.state === "issuing") k.journal.down = true; };
      await assert.rejects(using(k, controller => controller.issue("b1")), /journal/);
      assert.equal(local(k.database).state, "issuing"); assert.equal(local(k.database).attempted, 0);
      assert.equal(k.calls.broadcasts, 0); assert.equal(proxy.control.arms, 0);
      k.journal.down = false; k.journal.afterAppend = undefined;
      f.node.outputs[0]!.confirmations = 2;
      await assert.rejects(using(k, controller => controller.send("b1")), /locks/);
      assert.equal(local(k.database).attempted, 0); assert.equal(proxy.control.arms, 0);
      f.node.outputs[0]!.confirmations = 3;
      const result = await using(k, controller => Effect.gen(function* () {
        const result = yield* controller.resume("b1");
        yield* Effect.promise(() => assert.rejects(Effect.runPromise(controller.send("b1")), /already attempted/));
        return result;
      }));
      assert.equal(result.state, "broadcast"); assert.equal(k.calls.broadcasts, 1); assert.equal(proxy.control.arms, 1);
    });
  }));
});


test("O15: a restarted controller recovers lost entry replies on either side of store commit", async (t) => {
  for (const loss of ["before", "after"] as const) {
    const { f, token, emptyPath, runnerConfig } = prepared(t);
    seedCheckpoint(f.root);
    await use(f, store => Effect.gen(function* () {
      yield* paidPair(store, f);
      const listener = yield* serveOperator(store, Effect.succeed(credential));
      const proxy = yield* Effect.promise(() => faultProxy(t, listener.url));
      const invoke = (command: string[]) => runner(f.root, "normal", proxy.url, token, f.config.database,
        f.config.journalDirectory, emptyPath, runnerConfig, command);
      proxy.control[loss] = true;
      const first = yield* Effect.promise(() => invoke(issue));
      assert.match(first.error ?? "", /registry response unavailable/);
      assert.equal(first.state, "checkpointed");
      assert.equal(first.sends, 0);
      assert.match(first.key ?? "", /^[a-f0-9]{32}$/);
      assert.equal((yield* store.inspectionOrder("o1")).status, loss === "before" ? "converted" : "issuing");
      const journal = new FileControllerJournal(join(f.root, "controller-journal"), "runner");
      assert(journal.entries().some(row => row.kind === "batch" && (row.batch as { entry_key?: string }).entry_key === first.key));
      const recovered = yield* Effect.promise(() => invoke(issue));
      assert.equal(recovered.error, null);
      assert.equal(recovered.state, "broadcast");
      assert.equal(recovered.key, first.key);
      assert.equal(recovered.sends, 1);
      const again = yield* Effect.promise(() => invoke(resume));
      assert.equal(again.key, first.key);
      assert.equal(again.sends, 1);
      assert.equal(proxy.control.upstreamCreates, 1);
    }));
  }
});
