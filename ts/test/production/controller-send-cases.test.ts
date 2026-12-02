import { sale, sends as saleSends } from "./pilot-sale-fixture.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { ControllerError } from "../../src/controller/errors.ts";
import { BatchDatabase } from "../../src/controller/database.ts";
import { fixture, use } from "./application-fixture.ts";
import { paidPair } from "./entry-fixture.ts";
import { credential } from "./entry-http-common.ts";
import { checkpoint, delegate, kernel, local, put, sends, txid, using } from "./controller-port-fixture.ts";
import { journalEvidence, latest } from "../../src/controller/journal.ts";

const exec = promisify(execFile);
function child(root: string, origin: string, mode: string, broadcastOrigin: string, bid = "b1") {
  return exec(process.execPath, ["test/production/controller-port-process.ts", root, origin, mode, broadcastOrigin, bid],
    { timeout: 30_000 });
}

test("A20: TypeScript controller makes every unusable broadcast answer uncertain and never repeats it", async (t) => {
  for (const [status, body] of [[200, ""], [200, "not-json"], [200, "{}"], [200, '{"txid":"short"}'],
    [200, '{"txid":"' + "f".repeat(64) + '"'], [503, "subs failed"], [500, JSON.stringify({ txid })],
    [200, '{"txid":"' + txid + '","txid":"' + txid + '"}'], [200, "z".repeat(2100)]] as const) {
    const f = fixture(t);
    await use(f, store => Effect.gen(function* () {
      yield* paidPair(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
      yield* Effect.promise(async () => {
        const k = kernel(f.root, listener.url); k.calls.answer = { status, body };
        const result = await using(k, controller => controller.issue("b1"));
        assert.equal(result.state, "broadcast_uncertain"); assert.equal(result.attempted, 1); assert.equal(k.calls.broadcasts, 1);
        if (body.length > 2000) assert.match(result.answer!, /cut: 2110 characters in all/);
        else assert.equal(result.answer, `HTTP ${status}: ${body}`);
        await using(k, controller => Effect.gen(function* () {
          assert.equal((yield* controller.alerts()).filter(alert => alert.kind === "broadcast_uncertain").length, 1);
          yield* Effect.promise(() => assert.rejects(Effect.runPromise(controller.resume("b1")), /unattempted/));
          yield* Effect.promise(() => assert.rejects(Effect.runPromise(controller.send("b1")), /already attempted/));
        }));
        assert.equal(k.calls.broadcasts, 1); assert.equal(k.calls.captures, 0);
      });
    }));
  }

  {
    const f = fixture(t);
    await use(f, store => Effect.gen(function* () {
      yield* paidPair(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
      yield* Effect.promise(async () => {
        const k = kernel(f.root, listener.url);
        const server = createServer((request, response) => {
          request.resume();
          if (!request.url?.endsWith("/broadcast")) { response.destroy(); return; }
          response.writeHead(200, { "Content-Type": "application/json", "Content-Length": 128 });
          response.write('{"txid":"' + txid.slice(0, 12), () => response.socket?.destroy());
        });
        await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
        t.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
        const address = server.address(); assert(address && typeof address !== "string");
        const origin = `http://127.0.0.1:${address.port}`;
        const subject = { ...k, ports: { ...k.ports, broadcast: (space: string, feeRate: number) => {
          k.calls.broadcasts++;
          return Effect.tryPromise({
            try: async () => {
              const response = await fetch(`${origin}/spaces/${space}/broadcast`, { method: "POST",
                headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fee_rate: feeRate }) });
              return { status: response.status, body: await response.text() };
            },
            catch: () => new ControllerError({ code: "unavailable", message: "truncated broadcast transport" }),
          });
        } } };
        const result = await using(subject, controller => controller.issue("b1"));
        assert.equal(result.state, "broadcast_uncertain"); assert.equal(result.attempted, 1); assert.equal(k.calls.broadcasts, 1);
        assert.equal(result.answer, "no usable broadcast answer"); assert.equal(k.calls.captures, 0);
        await using(subject, controller => Effect.gen(function* () {
          const readback = yield* controller.readback("b1");
          assert.equal(readback.adopted, false); assert.equal(readback.acknowledged, false); assert.equal(readback.txid, null); assert.equal(readback.evidence?.mempool, null);
          assert.equal((yield* controller.batch("b1")).state, "broadcast_uncertain");
          yield* Effect.promise(() => assert.rejects(Effect.runPromise(controller.resume("b1")), /unattempted/));
        }));
        assert.equal(k.calls.readbacks, 1); assert.equal(k.calls.broadcasts, 1); assert.equal(k.calls.captures, 0);
      });
    }));
  }


  for (const scenario of ["wallet-only", "matching", "conflicting"] as const) {
    const k = kernel(fixture(t).root), other = "9".repeat(64);
    const row = checkpoint({ state: "broadcast_uncertain", attempted: 1, intent: 1, entry_key: "1".repeat(32), delegate_in: delegate, fee_rate: 1 });
    put(k.database, row); k.journal.append(row);
    if (scenario !== "wallet-only") k.calls.mempool = { txid, location: "mempool" };
    if (scenario === "wallet-only") k.calls.wallet = [{ txid, blockHeight: null, rootSeen: true, events: null }];
    if (scenario === "matching") k.calls.wallet = [{ txid, blockHeight: null, rootSeen: true, events: null }];
    if (scenario === "conflicting") k.calls.wallet = [{ txid: other, blockHeight: null, rootSeen: true, events: null }];
    const result = await using(k, controller => controller.readback("b1"));
    if (scenario === "conflicting") {
      assert.equal(result.adopted, false); assert.equal(result.acknowledged, false); assert.equal(result.reason, "conflicting positive readback evidence");
      assert.equal(local(k.database).state, "broadcast_uncertain"); assert.equal(k.calls.captures, 0);
    } else {
      assert.equal(result.adopted, true); assert.equal(result.acknowledged, true); assert.equal(result.txid, txid); assert.equal(local(k.database).state, "broadcast"); assert.equal(k.calls.captures, 1);
    }
    assert.equal(k.calls.broadcasts, 0);
  }

  for (const scenario of ["malformed", "capture-failure", "journal-loss"] as const) {
    const k = kernel(fixture(t).root);
    const row = checkpoint({ state: "broadcast_uncertain", attempted: 1, intent: 1, entry_key: "1".repeat(32), delegate_in: delegate, fee_rate: 1 });
    put(k.database, row); k.journal.append(row); k.calls.mempool = { txid, location: "mempool" };
    if (scenario === "malformed") k.calls.wallet = [{ txid: "short", blockHeight: null, rootSeen: true, events: null }];
    if (scenario === "capture-failure") k.calls.captureError = true;
    if (scenario === "journal-loss") k.journal.appendDown = true;
    if (scenario === "malformed") {
      await assert.rejects(using(k, controller => controller.readback("b1")), /invalid wallet broadcast readback/);
      assert.equal(local(k.database).state, "broadcast_uncertain"); assert.equal(k.calls.captures, 0); assert.equal(k.calls.broadcasts, 0); continue;
    }
    if (scenario === "capture-failure") {
      await assert.rejects(using(k, controller => controller.readback("b1")), /simulated capture failure/);
      assert.equal(local(k.database).state, "broadcast"); assert.equal(local(k.database).raw, null); assert.equal(k.calls.captures, 1);
      const acknowledged = k.journal.entries().at(-1); assert.equal(acknowledged?.kind, "batch"); assert.equal((acknowledged?.batch as { state?: string }).state, "broadcast");
      await using(k, controller => Effect.gen(function* () {
        assert.equal((yield* controller.batch("b1")).state, "broadcast");
        yield* Effect.promise(() => assert.rejects(Effect.runPromise(controller.resume("b1")), /unattempted/));
      }));
      assert.equal(k.calls.broadcasts, 0); assert.equal(k.calls.captures, 1); continue;
    }
    const unavailable = await using(k, controller => controller.readback("b1"));
    assert.equal(unavailable.adopted, false); assert.equal(unavailable.acknowledged, false); assert.equal(unavailable.txid, txid);
    assert.equal(unavailable.reason, "positive readback evidence was not acknowledged; remains uncertain");
    assert.equal(local(k.database).state, "broadcast_uncertain"); assert.equal(k.calls.captures, 0);
    k.journal.appendDown = false;
    const adopted = await using(k, controller => controller.readback("b1"));
    assert.equal(adopted.adopted, true); assert.equal(adopted.acknowledged, true); assert.equal(local(k.database).state, "broadcast"); assert.equal(k.calls.captures, 1);
    await using(k, controller => Effect.gen(function* () { assert.equal((yield* controller.batch("b1")).state, "broadcast"); }));
    assert.equal(k.calls.broadcasts, 0);
  }
  for (const window of ["before-permission", "after-permission"] as const) {
    const f = fixture(t);
    await use(f, store => Effect.gen(function* () {
      yield* paidPair(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
      yield* Effect.promise(async () => {
        const k = kernel(f.root, listener.url);
        if (window === "before-permission") k.calls.commitmentLost = true;
        else k.calls.beforeArm = () => { k.calls.commitmentLost = true; };
        await assert.rejects(using(k, controller => controller.issue("b1")),
          window === "before-permission" ? /reconciliation required|differs/ : /live commitment changed after broadcast permission/);
        const batch = local(k.database);
        assert.equal(k.calls.broadcasts, 0);
        if (window === "before-permission") {
          assert.equal(batch.state, "issuing"); assert.equal(batch.attempted, 0);
        } else {
          assert.equal(batch.state, "broadcast_uncertain"); assert.equal(batch.attempted, 1);
          await assert.rejects(using(k, controller => controller.send("b1")), /already attempted|unavailable/);
          assert.equal(k.calls.broadcasts, 0);
        }
      });
    }));
  }

});


test("interrupted broadcast settles exactly once across SQLite and journal crash boundaries", async (t) => {
  for (const boundary of ["journal-outage", "startup-crashes"]) {
    const f = fixture(t), k = kernel(f.root);
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      request.resume();
      response.end(JSON.stringify({ txid }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    t.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
    const address = server.address();
    assert(address && typeof address !== "string");
    await use(f, store => Effect.gen(function* () {
      yield* paidPair(store, f);
      const listener = yield* serveOperator(store, Effect.succeed(credential));
      yield* Effect.promise(async () => {
        const run = (mode: string) => child(f.root, listener.url, mode, `http://127.0.0.1:${address.port}`);
        await assert.rejects(run("stop-after-send"), { code: 9 });
        const interrupted = local(k.database);
        assert.equal(interrupted.state, "issuing");
        assert.equal(interrupted.attempted, 1);
        assert.equal(interrupted.txid, null);
        assert.deepEqual(requests, ["POST /spaces/@space/broadcast"]);
        const before = readFileSync(k.journal.path);
        assert.equal(latest(k.journal.entries()).get("b1")?.state, "issuing");
        if (boundary === "startup-crashes") {
          await assert.rejects(run("stop-inside-uncertain"), { code: 10 });
          assert.deepEqual(local(k.database), interrupted);
          const db = new BatchDatabase(k.database);
          try { assert.deepEqual(db.alerts(), []); } finally { db.close(); }
          assert.deepEqual(readFileSync(k.journal.path), before);
          await assert.rejects(run("stop-before-uncertain-append"), { code: 11 });
        } else {
          const marker = join(k.directory, "controller.down");
          writeFileSync(marker, "");
          await run("inspect");
          unlinkSync(marker);
        }
        const db = new BatchDatabase(k.database);
        try {
          assert.equal(db.get("b1").state, "broadcast_uncertain");
          assert.match(db.get("b1").answer!, /interrupted/);
          assert.deepEqual(db.alerts().map(row => [row.bid, row.kind]), [["b1", "broadcast_uncertain"]]);
        } finally { db.close(); }
        assert.deepEqual(readFileSync(k.journal.path), before);

        for (let reopen = 0; reopen < 2; reopen++) {
          const result = JSON.parse((await run("resume-and-readback")).stdout);
          assert.match(result.error, /unattempted/);
          assert.equal(result.state, "broadcast_uncertain");
          assert.equal(result.attempted, 1);
          assert.equal(result.alerts.length, 1);
          assert.equal(result.readback.adopted, false);
          assert.deepEqual(result.readback.evidence, {
            commitment: null, delegateNow: null, mempool: null, wallet: [], commitStatus: null,
          });
          const entries = k.journal.entries();
          assert.deepEqual(latest(entries).get("b1"), local(k.database));
          assert.equal(entries.filter(event => event.kind === "batch" &&
            (event.batch as { state: string }).state === "broadcast_uncertain").length, 1);
        }
        assert.deepEqual(requests, ["POST /spaces/@space/broadcast"]);
      });
    }));
  }
});

function staleRestoreState(k: ReturnType<typeof kernel>, signed = true) {
  const intent = checkpoint({ state: "issuing", attempted: 1, intent: 1, entry_key: "1".repeat(32),
    delegate_in: delegate, fee_rate: 1 });
  const outstanding = { ...intent, bid: "b3", space: "@third", members: ["o3"], root: "3".repeat(64) };
  put(k.database, intent);
  put(k.database, outstanding);
  k.journal.append({ ...intent, state: "broadcast", txid, raw: signed ? "010203" : null });
  k.journal.append({ ...outstanding, attempted: 0 });
  k.journal.append(checkpoint({ bid: "b2", space: "@second", members: ["o4"] }));
  return { intent, outstanding };
}

function recoveryRows(database: string) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return db.prepare("select n,replayed_at,reconciled_at,ready_at,journal_seq,journal_sha256 from recoveries order by n").all() as
      { n: number; replayed_at: number | null; reconciled_at: number | null; ready_at: number | null; journal_seq: number | null; journal_sha256: string | null }[];
  } finally { db.close(); }
}


test("A21: TypeScript controller restore replays exact sends and reconciles outstanding intents", async (t) => {
  const f = fixture(t), k = kernel(f.root);
  const { intent, outstanding } = staleRestoreState(k);
  const before = readFileSync(k.journal.path);
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "inspect", ""), /restore required/);
  const stale = new BatchDatabase(k.database);
  let recoveryNumber: number;
  try {
    assert.deepEqual(stale.batches(), [intent, outstanding]);
    assert.deepEqual(stale.alerts(), []);
    const required = stale.pendingRecovery();
    assert.ok(required); assert.equal(required.replayed_at, null); assert.equal(required.reconciled_at, null);
    recoveryNumber = required.n;
  } finally { stale.close(); }
  assert.deepEqual(readFileSync(k.journal.path), before);

  const restored = JSON.parse((await child(f.root, "http://127.0.0.1:1", "restore", "")).stdout) as {
    restored: { missing: string[]; replayed: boolean; uncertain: string[]; batches: { bid: string; state: string; txid: string | null; raw: string | null }[] } };
  assert.deepEqual(restored.restored.missing, ["b2"]); assert.equal(restored.restored.replayed, true);
  assert.deepEqual(restored.restored.uncertain, ["b3"]);
  const first = restored.restored.batches.find(row => row.bid === "b1")!;
  assert.equal(first.state, "broadcast"); assert.equal(first.txid, txid); assert.equal(first.raw, "010203");
  assert.equal(restored.restored.batches.find(row => row.bid === "b2")!.state, "checkpointed");
  assert.equal(restored.restored.batches.find(row => row.bid === "b3")!.state, "broadcast_uncertain");
  const afterRestore = readFileSync(k.journal.path);

  for (const bid of ["b1", "b3", "b1", "b3"]) {
    const opened = JSON.parse((await child(f.root, "http://127.0.0.1:1", "resume-and-readback", "", bid)).stdout) as {
      error: string | null; state: string; attempted: number;
      readback: { adopted: boolean; evidence?: object } };
    assert.match(opened.error ?? "", /unattempted/); assert.equal(opened.attempted, 1);
    assert.equal(opened.state, bid === "b1" ? "broadcast" : "broadcast_uncertain");
    assert.equal(opened.readback.adopted, false);
    if (bid === "b3") assert.ok(opened.readback.evidence); else assert.equal(opened.readback.evidence, undefined);
  }
  const registryRequests: string[] = [];
  const registryServer = createServer((request, response) => {
    registryRequests.push(`${request.method} ${request.url}`); request.resume();
    response.writeHead(500, { "Content-Type": "text/plain" }); response.end("unexpected registry contact");
  });
  await new Promise<void>(done => registryServer.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => { registryServer.close(() => done()); registryServer.closeAllConnections(); }));
  const registryAddress = registryServer.address(); assert(registryAddress && typeof registryAddress !== "string");
  const blocked = JSON.parse((await child(f.root, `http://127.0.0.1:${registryAddress.port}`, "resume-and-readback", "", "b2")).stdout) as {
    error: string | null; state: string; attempted: number; entry: string | null; readback: { adopted: boolean; reason?: string } };
  assert.match(blocked.error ?? "", /recovery is not ready/);
  assert.equal(blocked.state, "checkpointed"); assert.equal(blocked.attempted, 0); assert.equal(blocked.entry, null);
  assert.equal(blocked.readback.adopted, false); assert.equal(blocked.readback.reason, "not uncertain");
  assert.deepEqual(registryRequests, []);

  const db = new BatchDatabase(k.database);
  try {
    const rows = db.batches();
    assert.equal(rows.find(row => row.bid === "b1")!.txid, txid); assert.equal(rows.find(row => row.bid === "b1")!.raw, "010203");
    assert.equal(rows.find(row => row.bid === "b2")!.state, "checkpointed");
    assert.equal(rows.find(row => row.bid === "b3")!.state, "broadcast_uncertain");
    const recovery = db.pendingRecovery();
    assert.ok(recovery); assert.equal(recovery.n, recoveryNumber);
    assert.ok(recovery.replayed_at); assert.ok(recovery.reconciled_at); assert.equal(recovery.ready_at, null);
    assert.deepEqual(db.alerts(), []);
  } finally { db.close(); }
  assert.deepEqual(readFileSync(k.journal.path), afterRestore);
  assert.equal(sends(f.root), 0);
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "restore", ""), /never overwrites/);
  assert.deepEqual(readFileSync(k.journal.path), afterRestore);
});

test("interrupted controller replay resumes reconciliation without repeating committed replay", async (t) => {
  const f = fixture(t), k = kernel(f.root); staleRestoreState(k);
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "stop-after-replay", ""), { code: 12 });
  const stopped = new BatchDatabase(k.database);
  try {
    assert.equal(stopped.batches().find(row => row.bid === "b2")!.state, "checkpointed");
    assert.equal(stopped.batches().find(row => row.bid === "b3")!.state, "issuing");
    const recovery = stopped.pendingRecovery();
    assert.ok(recovery); assert.ok(recovery.replayed_at); assert.equal(recovery.reconciled_at, null);
  } finally { stopped.close(); }
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "inspect", ""), /restore required/);

  const restored = JSON.parse((await child(f.root, "http://127.0.0.1:1", "restore", "")).stdout) as {
    restored: { missing: string[]; replayed: boolean; uncertain: string[] } };
  assert.deepEqual(restored.restored.missing, []); assert.equal(restored.restored.replayed, false);
  assert.deepEqual(restored.restored.uncertain, ["b3"]);
  const db = new BatchDatabase(k.database);
  try {
    assert.equal(db.batches().find(row => row.bid === "b3")!.state, "broadcast_uncertain");
    const recovery = db.pendingRecovery(); assert.ok(recovery?.replayed_at); assert.ok(recovery.reconciled_at);
  } finally { db.close(); }
  assert.equal(sends(f.root), 0);
});

test("controller restore resumes interrupted reconciliation without repeating committed replay", async (t) => {
  const f = fixture(t), k = kernel(f.root); staleRestoreState(k);
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "stop-after-replay", ""), { code: 12 });
  const replayedAt = recoveryRows(k.database)[0]!.replayed_at; assert.ok(replayedAt);
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "stop-after-reconcile-patch", ""), { code: 13 });
  assert.equal(readFileSync(k.journal.path).includes("broadcast_uncertain"), false);

  const restored = JSON.parse((await child(f.root, "http://127.0.0.1:1", "restore", "")).stdout) as {
    restored: { replayed: boolean; uncertain: string[] } };
  assert.equal(restored.restored.replayed, false); assert.deepEqual(restored.restored.uncertain, ["b3"]);
  const rows = recoveryRows(k.database);
  assert.equal(rows[0]!.replayed_at, replayedAt); assert.ok(rows[0]!.reconciled_at);
  const uncertainty = readFileSync(k.journal.path, "utf8").trim().split("\n")
    .filter(line => JSON.parse(line).batch?.state === "broadcast_uncertain");
  assert.equal(uncertainty.length, 1); assert.equal(sends(f.root), 0);
});

test("controller restore reconciliation requires the journal prefix actually replayed", async (t) => {
  const f = fixture(t), k = kernel(f.root); staleRestoreState(k);
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "inspect", ""), /restore required/);
  const original = readFileSync(k.journal.path);
  const tail = checkpoint({ bid: "b4", space: "@fourth", members: ["o5"], state: "issuing", intent: 1,
    attempted: 0, entry_key: "4".repeat(32), delegate_in: delegate, fee_rate: 1 });
  k.journal.append(tail);
  const extended = readFileSync(k.journal.path), replayedEvidence = journalEvidence(k.journal.entries());
  assert.notDeepEqual(extended, original);

  await assert.rejects(child(f.root, "http://127.0.0.1:1", "stop-after-replay", ""), { code: 12 });
  writeFileSync(k.journal.path, original);
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "restore", ""), /restore prefix/);
  assert.deepEqual(readFileSync(k.journal.path), original);
  let rows = recoveryRows(k.database);
  assert.equal(rows.length, 1);
  assert.ok(rows[0]!.replayed_at); assert.equal(rows[0]!.reconciled_at, null); assert.equal(rows[0]!.ready_at, null);
  assert.equal(rows[0]!.journal_seq, replayedEvidence.sequence); assert.equal(rows[0]!.journal_sha256, replayedEvidence.sha256);
  let db = new BatchDatabase(k.database);
  try { assert.equal(db.batches().find(row => row.bid === "b4")!.state, "issuing"); } finally { db.close(); }

  writeFileSync(k.journal.path, extended);
  const restored = JSON.parse((await child(f.root, "http://127.0.0.1:1", "restore", "")).stdout) as {
    restored: { missing: string[]; replayed: boolean; uncertain: string[] } };
  assert.deepEqual(restored.restored.missing, []); assert.equal(restored.restored.replayed, false);
  assert.deepEqual(restored.restored.uncertain, ["b3", "b4"]);
  rows = recoveryRows(k.database);
  assert.ok(rows[0]!.replayed_at); assert.ok(rows[0]!.reconciled_at); assert.equal(rows[0]!.ready_at, null);
  db = new BatchDatabase(k.database);
  try {
    assert.equal(db.batches().find(row => row.bid === "b3")!.state, "broadcast_uncertain");
    assert.equal(db.batches().find(row => row.bid === "b4")!.state, "broadcast_uncertain");
  } finally { db.close(); }
  assert.equal(sends(f.root), 0);
});

test("controller restore applies newer acknowledged bytes after interrupted replay", async (t) => {
  const f = fixture(t), k = kernel(f.root); staleRestoreState(k, false);
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "inspect", ""), /restore required/);
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "stop-after-replay", ""), { code: 12 });
  const previous = latest(k.journal.entries()).get("b1")!, ancestors = JSON.stringify([["e".repeat(64), "040506"]]);
  assert.equal(previous.raw, null);
  k.journal.append({ ...previous, raw: "010203", ancestors });

  const restored = JSON.parse((await child(f.root, "http://127.0.0.1:1", "restore", "")).stdout) as {
    restored: { missing: string[]; replayed: boolean; uncertain: string[] } };
  assert.deepEqual(restored.restored.missing, []); assert.equal(restored.restored.replayed, true);
  assert.deepEqual(restored.restored.uncertain, ["b3"]);
  const opened = JSON.parse((await child(f.root, "http://127.0.0.1:1", "inspect", "")).stdout) as {
    batch: { raw: string | null; ancestors: string | null }; alerts: unknown[] };
  assert.equal(opened.batch.raw, "010203"); assert.equal(opened.batch.ancestors, ancestors);
  assert.deepEqual(opened.alerts, []);
  const db = new BatchDatabase(k.database);
  try {
    const row = db.batches().find(value => value.bid === "b1")!;
    assert.equal(row.raw, "010203"); assert.equal(row.ancestors, ancestors);
    const recovery = db.pendingRecovery(); assert.ok(recovery?.replayed_at); assert.ok(recovery.reconciled_at);
  } finally { db.close(); }
  assert.equal(sends(f.root), 0);
});

test("controller restore refuses live preparation ownership or an unresolved effect before mutation", async (t) => {
  for (const scenario of ["owner", "unresolved"] as const) {
    const f = fixture(t), k = kernel(f.root);
    const { intent, outstanding } = staleRestoreState(k), row = checkpoint();
    const identity = { version: 1 as const, bid: row.bid, space: row.space, members: row.members, digest: "c".repeat(64) };
    k.journal.appendEvent("preparation_pending", { ...identity, phase: "owned" });
    if (scenario === "unresolved")
      k.journal.appendEvent("preparation_effect", { ...identity, operation: "sync", labels: [], phase: "intent", acknowledged: null });
    const before = readFileSync(k.journal.path);
    await assert.rejects(child(f.root, "http://127.0.0.1:1", "restore", ""), /preparation ownership or effect/);
    const db = new BatchDatabase(k.database);
    try {
      assert.deepEqual(db.batches(), [intent, outstanding]);
      assert.deepEqual(db.alerts(), []);
      assert.equal(db.pendingRecovery(), undefined);
    } finally { db.close(); }
    assert.deepEqual(readFileSync(k.journal.path), before);
  }
});

test("a newly missing batch receives its own recovery before an interrupted second replay", async (t) => {
  const f = fixture(t), k = kernel(f.root); staleRestoreState(k);
  await child(f.root, "http://127.0.0.1:1", "restore", "");
  assert.equal(recoveryRows(k.database).length, 1);
  k.journal.append(checkpoint({ bid: "b4", space: "@fourth", members: ["o5"] }));
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "inspect", ""), /restore required/);
  const established = recoveryRows(k.database);
  assert.equal(established.length, 2);
  assert.ok(established[0]!.replayed_at); assert.ok(established[0]!.reconciled_at);
  assert.equal(established[1]!.replayed_at, null); assert.equal(established[1]!.reconciled_at, null);
  assert.ok(established[1]!.journal_seq! > established[0]!.journal_seq!);
  assert.notEqual(established[1]!.journal_sha256, established[0]!.journal_sha256);

  await assert.rejects(child(f.root, "http://127.0.0.1:1", "stop-after-replay", ""), { code: 12 });
  const stopped = recoveryRows(k.database);
  assert.equal(stopped.length, 2);
  assert.deepEqual(stopped[0], established[0]);
  assert.ok(stopped[1]!.replayed_at); assert.equal(stopped[1]!.reconciled_at, null); assert.equal(stopped[1]!.ready_at, null);
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "inspect", ""), /restore required/);
});

test("controller restore refuses a shortened journal before replay can delete stale rows", async (t) => {
  const f = fixture(t), k = kernel(f.root);
  const { intent, outstanding } = staleRestoreState(k);
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "inspect", ""), /restore required/);
  writeFileSync(k.journal.path, "");
  await assert.rejects(child(f.root, "http://127.0.0.1:1", "restore", ""), /restore prefix/);
  const db = new BatchDatabase(k.database);
  try {
    assert.deepEqual(db.batches(), [intent, outstanding]);
    const recovery = db.pendingRecovery();
    assert.ok(recovery); assert.equal(recovery.replayed_at, null); assert.equal(recovery.reconciled_at, null);
    assert.ok(recovery.journal_seq); assert.match(recovery.journal_sha256 ?? "", /^[0-9a-f]{64}$/);
  } finally { db.close(); }
  assert.equal(readFileSync(k.journal.path, "utf8"), "");
});

test("TypeScript controller records interrupted uncertainty and its alert atomically while the journal is down", async (t) => {
  const f = fixture(t), k = kernel(f.root), row = checkpoint({ state: "issuing", entry_key: "1".repeat(32),
    intent: 1, attempted: 0, delegate_in: delegate, fee_rate: 1 });
  put(k.database, { ...row, attempted: 1 }); k.journal.append(row); k.journal.down = true;
  await using(k, controller => Effect.gen(function* () {
    assert.equal((yield* controller.batch("b1")).state, "broadcast_uncertain");
    assert.equal((yield* controller.alerts()).length, 1);
  }));
  k.journal.down = false;
  await using(k, controller => Effect.gen(function* () {
    assert.equal((yield* controller.alerts()).length, 1); assert.equal((yield* controller.batch("b1")).attempted, 1);
  }));
  assert.equal(k.journal.entries().at(-1)!.kind, "batch"); assert.equal(k.calls.broadcasts, 0);
  // Force the alert write itself to fail: SQLite must roll back the state change too.
  const other = fixture(t), failing = kernel(other.root); put(failing.database, { ...row, attempted: 1 }); failing.journal.append(row);
  const admitted = new BatchDatabase(failing.database), db = new DatabaseSync(failing.database);
  db.exec("create trigger refuse_alert before insert on alerts begin select raise(abort, 'simulated alert write failure'); end"); db.close();
  assert.throws(() => admitted.uncertain("b1", "interrupted", "test transaction"), /simulated alert write failure/);
  admitted.close();
  assert.equal(local(failing.database).state, "issuing");
  const inspect = new DatabaseSync(failing.database);
  assert.equal(inspect.prepare("select count(*) as n from alerts").get()!.n, 0);
  inspect.exec("drop trigger refuse_alert"); inspect.close();
  await using(failing, controller => controller.batch("b1"));
});


test("A22: TypeScript controller atomically adopts later acknowledged sent states once without sending", async (t) => {
  const f = fixture(t), k = kernel(f.root);
  const rows = [checkpoint({ state: "issuing", attempted: 1, intent: 1, entry_key: "1".repeat(32), delegate_in: delegate, fee_rate: 1 }),
    checkpoint({ bid: "b2", state: "broadcast_uncertain", attempted: 1, intent: 1, entry_key: "2".repeat(32), delegate_in: delegate, fee_rate: 1 })];
  for (const row of rows) { put(k.database, row); k.journal.append({ ...row, state: "broadcast", txid, raw: "010203", ancestors: "[]" }); }
  for (let i = 0; i < 2; i++) await using(k, controller => Effect.gen(function* () {
    for (const row of rows) {
      const b = yield* controller.batch(row.bid); assert.equal(b.state, "broadcast"); assert.equal(b.txid, txid); assert.equal(b.raw, "010203");
      yield* Effect.promise(() => assert.rejects(Effect.runPromise(controller.resume(row.bid)), /no unattempted controller intent/));
    }
    const alerts = yield* controller.alerts();
    for (const row of rows)
      assert.equal(alerts.filter(alert => alert.kind === "database_behind_journal" && alert.bid === row.bid).length, 1);
    assert.equal(alerts.filter(alert => alert.kind === "database_behind_journal").length, 2);
  }));
  const inspection = new DatabaseSync(k.database, { readOnly: true });
  try { assert.equal(inspection.prepare("select count(*) as n from recoveries").get()!.n, 0); }
  finally { inspection.close(); }
  assert.equal(k.calls.broadcasts, 0);
});


test("X11: death before or after network dispatch journals uncertainty and adopts only a recorded spend", async (t) => {
  for (const fault of ["before-send", "after-send"]) await sale(t, async w => {
    await w.prepare();
    assert.equal((await w.confirm("issue", "b1", fault)).stopped, true);
    assert.equal((await w.step("status")).state, "broadcast_uncertain");
    const frame = w.journal.entries().filter(e => e.kind === "batch").at(-1)!;
    assert.equal((frame.batch as {state:string}).state, "broadcast_uncertain");
    await assert.rejects(Effect.runPromise(w.store.cancel(w.tokens[0]!)), /issuing/);
    await assert.rejects(w.step("resume"), /unattempted|already attempted/);
    assert.equal((await w.step("readback")).adopted, fault === "after-send");
    assert.equal(w.batch().state, fault === "after-send" ? "broadcast" : "broadcast_uncertain");
    assert.equal(saleSends(w), fault === "after-send" ? 1 : 0);
  });
});
