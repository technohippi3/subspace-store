import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { sale, sends } from "./pilot-sale-fixture.ts";
import { runtimeFixture } from "./runtime-fixture.ts";
import { configuration } from "../../src/runtime/config.ts";
import { scripts } from "./controller-rebuild-fixture.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { fixture, use } from "./application-fixture.ts";
import { credential } from "./entry-http-common.ts";
import { checkpoint, local, put, using } from "./controller-port-fixture.ts";
import { batches, paidMembers, rebuildKernel, recordedSends } from "./controller-rebuild-fixture.ts";
import { withPreparation as preparedFixture } from "./controller-preparation-fixture.ts";
import { readNative } from "./controller-preparation-native.ts";

test("B5: TypeScript failures persist across guard crashes, third failure pauses one block and historical parent stays childless", async (t) => {
  const f = fixture(t);
  await use(f, store => Effect.gen(function* () {
    yield* paidMembers(store, f, 4); const listener = yield* serveOperator(store, Effect.succeed(credential)), k = rebuildKernel(f.root, listener.url, 4);
    const initial = { ...local(k.database), members: ["o1", "o2", "o3", "o4"] }; put(k.database, initial); k.journal.append(initial);
    yield* Effect.promise(async () => {
      const child = async (mode: string, bid: string, failed: string) => promisify(execFile)(process.execPath,
        ["test/production/controller-rebuild-process.ts", f.root, listener.url, mode, bid, failed, "failure"], { timeout: 30_000 });
      let bid = "b1";
      for (let n = 1; n <= 3; n++) {
        if (n === 1) await assert.rejects(child("stop-after-guard", bid, `o${n}`), (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === 9);
        const result = JSON.parse((await child("continue", bid, `o${n}`)).stdout) as { error: string | null };
        const guards = k.journal.entries().filter(event => event.kind === "rebuild_guard"); assert.equal(guards.at(-1)!.count, n);
        if (n === 3) { assert.match(result.error!, /three rebuilds/); break; }
        assert.equal(result.error, null); bid = `b${n + 1}`;
        const next = batches(k.database).find(b => b.bid === bid)!, root = String(n + 1).repeat(64);
        const prepared = { ...next, state: "checkpointed" as const, root }; put(k.database, prepared); k.journal.append(prepared);
        const native = k.native.state(); for (const id of next.members) native.handles[`n${Number(id.slice(1)) - 1}`]!.commitment_root = root; k.native.save(native);
      }
      assert.equal(k.journal.entries().filter(event => event.kind === "rebuild_guard" && event.last_bid === "b1").length, 1);
      assert.equal(recordedSends(f.root), 0); assert(!batches(k.database).some(b => b.supersedes === "b3"));
      const next = checkpoint({ bid: "b4", members: ["o4"], root: "4".repeat(64) }); put(k.database, next); k.journal.append(next);
      const native = k.native.state(); native.handles.n3!.commitment_root = next.root; native.head = next.root; native.txid = null; native.pending = true; k.native.save(native);
      await assert.rejects(using(k, c => c.issue("b4")), /next block/);
      await assert.rejects(using(k, c => c.send("b4")), /next block/); assert.equal(k.calls.broadcasts, 0);
      native.height++; k.native.save(native); assert.equal((await using(k, c => c.issue("b4"))).state, "broadcast");
      assert.equal(k.journal.entries().filter(event => event.kind === "rebuild_guard").at(-1)!.count, 0);
      await assert.rejects(using(k, c => c.releaseUnsent("b3", ["o3"], true)), /three rebuilds/);
      assert(!batches(k.database).some(b => b.supersedes === "b3"));
      await using(k, c => Effect.gen(function* () { assert.equal((yield* c.alerts()).filter(a => a.kind === "rebuilds").length, 1); }));
    });
  }));
});


test("B6: TypeScript freeze admits one open batch and preserves explicit exact eligible selection", async (t) => {
  await preparedFixture(t, async (k, f) => {
    for (const members of [["o1", "o1"], ["o1", "o999"], []]) await assert.rejects(using(k, c => c.freeze("@space", members)), /invalid|unavailable/);
    assert.equal(batches(k.database).length, 0);
    f.node.outputs[1]!.confirmations = 2;
    await assert.rejects(using(k, c => c.freeze("@space", ["o1", "o2"])), /unavailable/); assert.equal(batches(k.database).length, 0);
    const frozen = await using(k, c => c.freeze("@space", ["o1"])); assert.deepEqual(frozen.members, ["o1"]);
    f.node.outputs[1]!.confirmations = 3;
    await assert.rejects(using(k, c => c.freeze("@space", ["o2"])), /another batch/);
    assert.equal(readNative(f.root).syncs, 0); assert.equal(readNative(f.root).commits, 0);
  });
});


test("B3: both members are journaled as issuing before the controller broadcasts once", async (t) => {
  const f = fixture(t);
  await use(f, store => Effect.gen(function* () {
    yield* paidMembers(store, f);
    const operator = yield* serveOperator(store, Effect.succeed(credential));
    const k = rebuildKernel(f.root, operator.url);
    const broadcast = k.ports.broadcast;
    const ports = { ...k.ports, broadcast: (space: string, feeRate: number) => Effect.gen(function* () {
      for (const oid of ["o1", "o2"]) {
        const order = yield* store.inspectionOrder(oid).pipe(Effect.orDie);
        assert.equal(order.status, "issuing");
        assert.equal(order.journaled_status, "issuing");
      }
      const intent = local(k.database);
      assert.equal(intent.delegate_in, "d".repeat(64) + ":0");
      assert.equal(intent.intent, 1);
      assert.equal(intent.attempted, 1);
      assert(k.journal.entries().some(event => event.kind === "batch" &&
        (event.batch as { delegate_in?: string }).delegate_in === intent.delegate_in && intent.delegate_in !== null));
      return yield* broadcast(space, feeRate);
    }) };
    const issued = yield* Effect.promise(() => using({ ...k, ports }, c => c.issue("b1")));
    assert.equal(issued.state, "broadcast");
    assert.equal(k.calls.broadcasts, 1);
  }));
});

test("B1: a checkpoint payment depth loss rebuilds and the funded successor broadcasts", async (t) => {
  await sale(t, async w => {
    await w.prepare(); w.f.node.outputs[0]!.confirmations = 2;
    await w.step("issue");
    assert.equal(w.batch().state, "rebuilt");
    assert.deepEqual(w.batch("b2").members, ["o2"]);
    assert.equal(sends(w), 0);
    const failed = await Effect.runPromise(w.store.inspectionOrder("o1"));
    assert.equal(failed.status, "converted");
    assert(failed.reasons.includes("issuance"));
    assert.equal(failed.price_reserve, 10_000);
    assert.equal((await Effect.runPromise(w.store.registry.entry("o1"))).batch_entry, false);
    await w.confirm("continue", "b2");
    assert.equal((await w.confirm("issue", "b2")).state, "broadcast");
    assert.equal(sends(w), 1);
  });
});

test("B2: pilot admission rejects proof inputs and rechecks cancelled bindings at issue", async (t) => {
  const { config } = await runtimeFixture(t);
  assert.throws(() => configuration({ ...config, eligibility: { quota: 1 } }), /invalid.*runtime configuration/);
  await sale(t, async w => {
    await Effect.runPromise(w.store.listName("n4@space", 10_000));
    const before = (await Effect.runPromise(w.store.inspectionOrders())).orders.length;
    await assert.rejects(Effect.runPromise(w.store.request({ handle: "n4@space", script_pubkey: scripts(2)[0]! })), /script already used/);
    await assert.rejects(Effect.runPromise(w.store.request({ handle: "n4@space", script_pubkey: scripts(3)[2]!, eligibility: { quota: 1 } })), /invalid recipient request/);
    assert.equal((await Effect.runPromise(w.store.inspectionOrders())).orders.length, before);
    await w.prepare(); await Effect.runPromise(w.store.cancel(w.tokens[0]!));
    await w.step("issue"); assert.deepEqual(w.batch("b2").members, ["o2"]); assert.equal(sends(w), 0);
  });
});

test("B4: a fresh controller process repeats the funding check before issuance", async (t) => {
  await sale(t, async w => {
    assert.equal((await w.prepare()).state, "checkpointed");
    w.f.node.outputs[1]!.confirmations = 2;
    await w.step("issue");
    assert.equal(w.batch().state, "rebuilt"); assert.deepEqual(w.batch("b2").members, ["o1"]);
    assert.equal((await Effect.runPromise(w.store.inspectionOrder("o2"))).price_reserve, 10_000);
    assert.equal(sends(w), 0);
  });
});

test("B7: the intent and recorded native send use the delegate that settled after freeze", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    const moved = "e".repeat(64) + ":1";
    w.native.control.delegate = moved;
    assert.equal((await w.confirm("issue")).state, "broadcast");
    assert.equal(w.batch().delegate_in, moved);
    const intent = w.journal.entries().filter(e => e.kind === "batch" && (e.batch as {intent:number}).intent).at(-1);
    assert.equal((intent!.batch as {delegate_in:string}).delegate_in, moved);
    assert.deepEqual(w.native.control.broadcastDelegates, [moved]);
  });
});

test("A7: checkpoint copies only after connection refusal and requires a healthy restart", async (t) => {
  for (const failure of ["healthy", "error", "silent", "no-restart"]) await sale(t, async w => {
    await w.step("commit"); await w.step("prove");
    const probe = createServer((_request, response) => {
      if (failure !== "silent") { response.writeHead(failure === "error" ? 503 : 200); response.end("{}"); }
    });
    await new Promise<void>(done => probe.listen(0, "127.0.0.1", done));
    const address = probe.address(); assert(address && typeof address !== "string");
    const close = () => new Promise<void>(done => { probe.close(() => done()); probe.closeAllConnections(); });
    if (failure === "no-restart") await close();
    try {
      const log = join(w.f.root, "attempts");
      const record = (action: string) => [process.execPath, "-e", 'require("node:fs").appendFileSync(process.argv[1], process.argv[2]+"\\n")', log, action];
      w.config.subs.statusUrl = "http://127.0.0.1:" + address.port;
      Object.assign(w.config.checkpoint, { stopCommand: record("stop"), startCommand: record("start"), readyTimeoutMilliseconds: 300 });
      w.save();
      await assert.rejects(w.confirm("continue"), failure === "no-restart" ? /did not answer/ : /shutdown is not established/);
      assert.equal(w.batch().state, "proved");
      assert.equal(readFileSync(log, "utf8"), failure === "no-restart" ? "stop\nstart\n" : "stop\n");
      const entries = readdirSync(w.config.checkpoint.snapshotDirectory, { recursive: true, withFileTypes: true });
      assert.equal(entries.some(f => f.isFile()), failure === "no-restart");
    } finally { if (failure !== "no-restart") await close(); }
  });
});

test("A8: stopped subs data is copied and hashed before restart and checkpoint acknowledgment", async (t) => {
  await sale(t, async w => {
    await w.step("commit"); await w.step("prove");
    const sample = Buffer.from("checkpoint ordering fixture");
    writeFileSync(join(w.config.subs.dataDirectory, "state.json"), sample);
    const start = w.config.checkpoint.startCommand;
    const folder = join(w.config.checkpoint.snapshotDirectory, "001-b1");
    w.config.checkpoint.startCommand = [process.execPath, "-e", [
      'const fs = require("node:fs"), {DatabaseSync} = require("node:sqlite");',
      'const [dir, db, hash, executable, ...args] = process.argv.slice(1);',
      'const manifest = JSON.parse(fs.readFileSync(dir+"/manifest.json"));',
      'if (manifest.files["subs/state.json"] !== hash) process.exit(6);',
      'const reader = new DatabaseSync(db, {readOnly:true});',
      'if(reader.prepare("select state from batches where bid=?").get("b1").state !== "proved") process.exit(7);',
      'reader.close(); require("node:child_process").execFileSync(executable, args);',
    ].join("\n"), folder, w.config.controller.database, createHash("sha256").update(sample).digest("hex"), ...start];
    w.save();
    assert.equal((await w.confirm("continue")).state, "checkpointed");
    assert.deepEqual(readFileSync(join(folder, "subs/state.json")), sample);
    assert.equal(readFileSync(join(w.f.root, "subs-control-log"), "utf8"), "stop\nstart\n");
    assert.equal((await fetch(w.native.url + "/status")).status, 200);
  });
});

test("A9: attach_txid and attach_txid_value are refused without the U1(b) attach_txid capability", async (t) => {
  const { BoundController, NO_ATTACH } = await import("../../src/controller/issuance.ts");
  const { FileControllerJournal } = await import("../../src/controller/journal.ts");
  const { kernelHttpPorts } = await import("../../src/controller/kernel-adapters.ts");
  const { f } = await runtimeFixture(t).then(r => ({ f: r }));

  for (const [attachTxid, refused] of [[false, true], [true, false]] as const) {
    const posts: [string, unknown][] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      posts.push([request.url ?? "", JSON.parse(Buffer.concat(chunks).toString("utf8"))]);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert(address && typeof address !== "string");
    try {
      const dbPath = join(f.root, `c-${String(attachTxid)}.db`);
      const { BatchDatabase } = await import("../../src/controller/database.ts");
      new BatchDatabase(dbPath).close();
      const journalDir = join(f.root, `j-${String(attachTxid)}`);
      const { mkdirSync } = await import("node:fs");
      mkdirSync(journalDir, { recursive: true });
      const journal = new FileControllerJournal(journalDir, "runner");
      const seeded = {
        ...checkpoint({ bid: "b1", space: "@space", members: ["o1"], root: "1".repeat(64) }),
        state: "final" as const,
        txid: "a".repeat(64),
        mined_height: 100,
      };
      put(dbPath, seeded);
      journal.append(seeded);

      const http = kernelHttpPorts(`http://127.0.0.1:${address.port}`);
      const subRoot = join(f.root, `sub-${String(attachTxid)}`);
      mkdirSync(subRoot, { recursive: true });
      const k = rebuildKernel(subRoot, "http://127.0.0.1:9");
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const controller = yield* BoundController.open(
          { database: dbPath, makeJournal: () => new FileControllerJournal(journalDir, "runner"), capabilities: { attachTxid } },
          { ...k.ports, ...(http.attachTxid ? { attachTxid: http.attachTxid } : {}) },
        );
        yield* Effect.promise(async () => {
          for (const call of [
            () => Effect.runPromise(controller.attachTxid("b1")),
            () => Effect.runPromise(controller.attachTxidValue("b1", "b".repeat(64))),
          ]) {
            if (refused) {
              await assert.rejects(call(), (err: unknown) => err instanceof Error && err.message === NO_ATTACH);
            } else {
              await call();
            }
          }
        });
      })));
      assert.equal(posts.length, refused ? 0 : 2);
      if (!refused) {
        assert.deepEqual(posts[0], ["/spaces/%40space/commit/txid", { txid: "a".repeat(64) }]);
        assert.deepEqual(posts[1], ["/spaces/%40space/commit/txid", { txid: "b".repeat(64) }]);
      }
    } finally {
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    }
  }
});
