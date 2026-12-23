import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { httpBatchProver, validProver, type BatchProver } from "../../src/controller/prover-http.ts";
import { advanceProof, proofOutstanding, requireAppliedProof } from "../../src/controller/batch-prover.ts";
import { pendingProof, pendingAtHead } from "../../src/controller/pending-proof.ts";
import { proofHash } from "../../src/application/reconciliation-records.ts";
import type { CheckpointPorts } from "../../src/controller/ports.ts";
import { journalEvidence, type ControllerEvent, type ReceiptBlobs } from "../../src/controller/journal.ts";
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
      preparation: { ...k.ports.preparation, native: { ...httpPreparationNative(native.url),
        // Reproduce the old submitter only for the legacy history fixture.
        provePush: (space: string) => k.ports.preparation.native.provePush!(encodeURIComponent(space)) } } } };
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

const digest = (input: Buffer) => createHash("sha256").update(input).digest("hex");
function stepRequest(previous: string, root: string) {
  const vector = (value: string) => {
    const length = Buffer.alloc(4);
    length.writeUInt32LE(value.length);
    return Buffer.concat([length, Buffer.from(value)]);
  };
  const header = Buffer.alloc(18);
  header.writeBigInt64LE(2n, 1);
  header.writeBigInt64LE(1n, 9);
  header[17] = 1;
  return Buffer.concat([header, vector(previous), vector(root), vector("exclusion"), vector("batch")]);
}

interface PreparedStep {
  dir: string; database: string; journalDirectory: string; directory: string; url: string; endpoint: string;
  confirmed: readonly ControllerEvent[]; prior: string; root: string; receipt: Buffer; blobs: Map<string, Buffer>;
}

async function controlledStep(t: TestContext, failure: "lost" | "unknown" | "unverified" | "before" | "pending",
  inspect?: (step: PreparedStep) => Promise<void>, snapshotFault?: "missing" | "position" | "input" | "prefix") {
  await withPreparation(t, async (k, f, native) => {
    const state = readNative(f.root), space = state.spaces["@space"]!, prior = "b".repeat(64);
    space.root = space.chain = prior; space.txid = "c".repeat(64); space.idx = 0;
    saveNative(f.root, state);
    const blobs = new Map<string, Buffer>(), receipt = Buffer.from("step receipt");
    const receiptBlobs: ReceiptBlobs = {
      put(_operation, _index, bytes) { blobs.set(digest(bytes), bytes); return digest(bytes); },
      get(_operation, _index, hash) { return blobs.get(hash)!; },
    };
    Object.assign(k.journal, { receiptBlobs });
    let root = "", submissions = 0, reads = 0, writes = 0, polls = 0, applied = false, matches = false;
    let configured = true, wrongRoot = true, verifierDown = false, copies = 0;
    const prover: BatchProver = {
      endpoint: "https://provider.invalid", lock: join(f.root, "billing.lock"),
      provider: {
        async submit(input, identity) {
          assert.equal(copies, 1);
          ++submissions;
          assert.deepEqual(input, stepRequest(prior, root));
          assert.equal(identity.inputDigest, digest(input));
          if (failure === "unknown") throw Error("lost acceptance");
          return digest(input);
        },
        async job(id) {
          polls++;
          if (failure === "pending") throw Error("offline");
          return { job_id: id, job_type: "step", status: "complete" };
        },
        async receipt() { ++reads; return receipt; },
      },
      async next() {
        if (applied) return null;
        const bytes = stepRequest(prior, wrongRoot ? prior : root);
        if (snapshotFault === "input" && copies) bytes[bytes.length - 1] = 0;
        return bytes;
      },
      verify(kind, initial, current, bytes) {
        assert.deepEqual([kind, initial, current, bytes], ["step", prior, root, receipt]);
        if (failure === "unverified" || verifierDown) throw Error("invalid proof");
        return Buffer.alloc(161);
      },
      async fulfill(label, bytes) {
        ++writes;
        assert.equal(label, "@space");
        assert.deepEqual(bytes, Buffer.concat([Buffer.from([2]), Buffer.alloc(8), receipt]));
        assert.equal(k.journal.entries().at(-1)?.kind, "proof_fulfill_intent");
        applied = failure !== "before";
        throw Error("lost fulfillment reply");
      },
      applied(identity, bytes) { return matches && identity.commitment === root && receipt.equals(bytes); },
    };
    const checkpoint: CheckpointPorts = { snapshot: (label, position) => Effect.gen(function* () {
      const result = yield* checkpointPort.snapshot(label);
      if (!label.startsWith("prove-")) return result;
      assert.equal(label, "prove-" + digest(stepRequest(prior, root)));
      const history = k.journal.entries(), prefix = journalEvidence(history);
      assert.deepEqual(position, {sequence:prefix.sequence, hash:prefix.sha256});
      assert(!history.some(e => e.kind.startsWith("prover_")));
      ++copies;
      if (snapshotFault === "prefix") k.journal.appendEvent("concurrent_write", { version:1 });
      return snapshotFault === "position" ? result : { ...result, controllerJournal: position };
    }) };
    const subject = { ...k, ports: { ...k.ports, release: httpPreparationNative(native.url).release,
      ...(snapshotFault === "missing" ? {} : {checkpoint}),
      preparation: { ...k.ports.preparation, native: httpPreparationNative(native.url), prover } } };
    await using(subject, c => c.freeze("@space", ["o1"]));
    await using(subject, c => c.stage("b1"));
    root = (await using(subject, c => c.commitLocal("b1"))).root!;
    native.control.transform = (path, body) => {
      if (!path.endsWith("/pipeline")) return body;
      const row = body as { steps: object };
      return { ...row, prover_configured: configured, pending_proofs: applied ? 0 : 1,
        proof_index: applied ? null : 1, proof_total: applied ? null : 1,
        steps: { ...row.steps, proving: applied ? "complete" : "in_progress" } };
    };
    const prove = () => using(subject, c => c.prove("b1"));
    await assert.rejects(prove(), /ownership/);
    configured = false;
    await assert.rejects(prove(), /request differs/);
    assert.equal(submissions, 0);
    wrongRoot = false;
    if (snapshotFault) {
      await assert.rejects(prove(), snapshotFault === "missing" ? /not configured/ :
        snapshotFault === "position" ? /unacknowledged proof snapshot/ : /changed during checkpoint/);
      assert.deepEqual([copies, submissions, reads, writes, k.calls.broadcasts], [snapshotFault === "missing" ? 0 : 1, 0, 0, 0, 0]);
      assert(!k.journal.entries().some(e => e.kind.startsWith("prover_")));
      return;
    }
    await assert.rejects(prove());
    await assert.rejects(prove());
    const peer = { get: async (path: string) => (await fetch(native.url + path)).json(),
      post: () => { throw Error("unexpected recovery write"); } };
    const report = async (withReader = true) => {
      const host = new RecoveryHostController({ databasePath: k.database, journal: k.journal,
        ...(withReader && { proofReadback: { endpoint: prover.endpoint, applied: prover.applied, verify: prover.verify, next: prover.next, pending: () => !applied } }),
        store: { boundEntries: true, order: () => ({ name: "n0@space", status: "converted", recipient_spk: scripts(1)[0]! }) },
        btc: { call: () => { throw Error("unexpected RPC"); } }, spaced: { call: () => ({ state_root: prior }) },
        subs: peer, subsRead: peer, operatorWallet: "fixture", snapshotDir: f.root });
      try { return await host.recoveryReport(); } finally { host.close(); }
    };
    if (failure === "pending") {
      const history = k.journal.entries(), prefix = journalEvidence(history);
      assert.equal(history.at(-1)?.kind,"prover_acceptance");
      assert.equal((await report()).ready,false);
      const b = await using(subject, c => c.batch("b1"));
      const label = digest(stepRequest(prior,root));
      const snapshot = {name:"2-prove-"+label,digest:"9".repeat(64),store:1,controller:prefix.sequence-3};
      const fact = { root,pending:true,txid:null,commitmentIdx:1,staged:0,pendingProofs:1,proofIndex:1,proofTotal:1,
        provingJobActive:false,proverConfigured:false,steps:{local:"complete",proving:"in_progress",
        broadcast:"pending",confirmed:"pending",finalized:"pending",published:"pending"} };
      const proving = await pendingProof(b,fact,history,snapshot,k.journal,{...prover,pending:()=>true});
      const prepared = {bid:"b1",space:b.space,root,priorRoot:prior,state:b.state,index:1,entryKey:null,
        digest:b.digest,oids:[...b.members],proving:{...proving},snapshot,prefix};
      const statement = {version:3,prepared};
      k.journal.appendEvent("store_reconciliation",{statement,proofHash:proofHash(statement)});
      const expected = [submissions,polls,reads,writes,k.calls.broadcasts];
      const confirmed = k.journal.entries();
      const inspected = await report();
      assert.equal(inspected.ready,false);
      assert.match(JSON.stringify(inspected.batches),/proving_pending/);
      assert.doesNotMatch(JSON.stringify((await report(false)).batches),/proving_pending/);
      wrongRoot = true;
      assert.doesNotMatch(JSON.stringify((await report()).batches),/proving_pending/);
      assert.deepEqual(k.journal.entries(),confirmed);
      assert.deepEqual([submissions,polls,reads,writes,k.calls.broadcasts],expected);
      assert.deepEqual([submissions,reads,writes],[1,0,0]);
      return;
    }
    const waiting = await report();
    const beforeRollback = k.journal.entries();
    await assert.rejects(using(subject, c => c.rollbackLocal("b1")), /submission or receipt uncertain|fulfillment incomplete/);
    assert.deepEqual(k.journal.entries(), beforeRollback);
    const held = await using(subject, c => c.batch("b1"));
    assert.equal(held.state, "committed_local");
    assert.equal(held.entry_key, null);
    assert.equal(readNative(f.root).spaces["@space"]!.root, root);
    assert.equal(waiting.ready, false);
    assert.match(JSON.stringify(waiting.waiting), failure === "unknown" ? /submission or receipt uncertain/ : /fulfillment incomplete/);
    if (failure === "lost") {
      matches = true;
      assert.equal((await prove()).state, "proved");
      assert.equal((await report()).ready, true);
      const confirmed = k.journal.entries();
      if (inspect) {
        await inspect({ dir: f.root, database: f.config.database, journalDirectory: f.config.journalDirectory,
          directory: k.directory, url: native.url, endpoint: prover.endpoint, confirmed, prior, root, receipt, blobs });
        assert.deepEqual(k.journal.entries(), confirmed);
        assert.deepEqual([submissions, reads, writes, k.calls.broadcasts], [1, 1, 1, 0]);
        return;
      }
      assert.equal((await report(false)).ready, false);
      verifierDown = true;
      assert.equal((await report()).ready, false);
      verifierDown = false;
      applied = false;
      assert.equal((await report()).ready, false);
      applied = true;
      configured = true;
      assert.equal((await report()).ready, false);
      configured = false;
      matches = false;
      assert.equal((await report()).ready, false);
      assert.deepEqual(k.journal.entries(), confirmed);
      await assert.rejects(using(subject, c => c.checkpoint("b1")), /receipt readback differs/);
      matches = true;
      blobs.clear();
      assert.equal((await report()).ready, false);
      await assert.rejects(prove());
    }
    assert.equal(copies, 1);
    assert.deepEqual([submissions, reads, writes], [1, failure === "unknown" ? 0 : 1, ["lost", "before"].includes(failure) ? 1 : 0]);
    assert.equal(k.calls.broadcasts, 0);
  });
}

test("O221: absent or stale proof snapshots and changes across native restart refuse before submission", async (t) => {
  for (const fault of ["missing", "position", "input", "prefix"] as const)
    await controlledStep(t, "lost", undefined, fault);
  await controlledStep(t, "lost");
});

test("O198: reconcile lost fulfillment only from the exact verified native receipt and saved encrypted object", async (t) => {
  await controlledStep(t, "lost");
});

test("O203: installed readiness reads the live WAL and refuses incomplete order or proof evidence", async (t) => {
  await controlledStep(t, "lost", async ({ dir, database, journalDirectory, directory, url, endpoint,
    confirmed, prior, root, receipt, blobs }) => {
    // Exercise the installed readiness entry point with its real store-order
    // lookup and SQLite proof reader. Stub only external RPC, storage and the verifier.
    const { openReadinessRunner } = await import("../../../deploy/native/controller-readiness.ts");
    const { RecoveryCommand } = await import("../../src/storage/ssh-journal.ts");
    const { frameRecord } = await import("../../src/controller/journal-protocol.ts");
    const lock = join(dir, "maintenance.lock"), verifier = join(dir, "verify");
    writeFileSync(lock, "", { mode: 0o600 });
    writeFileSync(verifier, `#!${process.execPath}
const assert = require("node:assert/strict");
assert.deepEqual(process.argv.slice(2), ${JSON.stringify(["proof", "step", prior, root])});
assert.equal(require("node:fs").readFileSync(0, "hex"), "${receipt.toString("hex")}");
process.stdout.write(JSON.stringify(${JSON.stringify({ kind: "step", initial: prior, root, commitment: "00".repeat(161) })}));
`, { mode: 0o700 });
    const data = join(dir, "subs", "@space");
    mkdirSync(data, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(data, "subs.db"));
    db.exec("pragma journal_mode=wal; pragma wal_autocheckpoint=0");
    db.exec("create table commitments(id,idx,root,prev_root,commit_txid,step_receipt_id); create table receipts(id,kind,data)");
    db.prepare("insert into commitments values(2,1,?,?,null,1)").run(root, prior);
    db.exec("pragma wal_checkpoint(truncate)");
    db.prepare("insert into receipts values(1,'step',?)").run(receipt);
    assert(readFileSync(join(data, "subs.db-wal")).length > 32);
    const entries = confirmed.map(event => {
      const bytes = Buffer.from(frameRecord(event));
      return { sequence: event.seq, sha256: digest(bytes), data: bytes.toString("base64") };
    });
    const rpc = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const part of req) chunks.push(Buffer.from(part));
      const request = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(request.method, "getcommitment");
      res.end(JSON.stringify({ id: request.id, result: { state_root: prior } }));
    });
    await new Promise<void>(done => rpc.listen(0, "127.0.0.1", done));
    const address = rpc.address(); assert(address && typeof address !== "string");
    let disconnected = false;
    const remote = t.mock.method(RecoveryCommand.prototype, "request", (req: { op: string; sha256?: string }) => {
      if (disconnected) throw Error("journal offline");
      if (req.op === "journal-read") return { head: entries.length, entries };
      assert.equal(req.op, "prover-blob-get");
      return { sha256: req.sha256, data: blobs.get(req.sha256!)!.toString("base64") };
    });
    const cookie = join(dir, "rpc-cookie");
    writeFileSync(cookie, "fixture:readback", { mode: 0o600 });
    const local = { url: "http://127.0.0.1:" + address.port, cookie_file: cookie };
    const raw = { network: "regtest", version: 2, maintenance_lock: lock,
      recovery_backend: { version: 1, node: process.execPath, client: join(dir, "client"), config: join(dir, "config") },
      store: { implementation: "typescript", db: database, journal_dir: journalDirectory,
        url, operator_token_file: lock },
      controller: { dir, journal_dir: directory, snapshot_dir: dir, operator_wallet: "fixture" },
      bitcoind: local, spaced: local, relay: { url }, verifier,
      subs: { url, data_dir: join(dir, "subs"), capabilities: { attach_txid: true },
        stop_command: ["/bin/false"], start_command: ["/bin/false"] },
      prover: { endpoint, auth: "bearer", token_file: join(dir, "absent"), jobIdFormat: "input-sha256", verifier },
    };
    try {
      const installed = await openReadinessRunner(join(import.meta.dirname, "../../src"), raw);
      try {
        const ready = () => installed.controller.recoveryReport!();
        const ok = await ready();
        assert.equal(ok.ready, true, JSON.stringify(ok.waiting));
        db.exec("delete from receipts");
        const absent = await ready();
        assert.equal(absent.ready, false);
        assert.match(JSON.stringify(absent.waiting), /native receipt readback differs/);
        db.exec("insert into receipts values(1,'step',x'00')");
        assert.equal((await ready()).ready, false);
        db.prepare("update receipts set data=?").run(receipt);
        db.prepare("update commitments set root=?").run(prior);
        assert.equal((await ready()).ready, false);
        db.prepare("update commitments set root=?").run(root);
        const code = readFileSync(verifier);
        writeFileSync(verifier, `#!${process.execPath}\nprocess.exit(1)\n`);
        assert.equal((await ready()).ready, false);
        writeFileSync(verifier, code);
        disconnected = true;
        await assert.rejects(async () => ready(), /journal offline/);
        disconnected = false;
        assert.equal((await ready()).ready, true);
      } finally { installed.close(); }
      const missing = await openReadinessRunner(join(import.meta.dirname, "../../src"),
        { ...raw, store: { ...raw.store, db: join(dir, "missing-store.db") } });
      try { await assert.rejects(async () => missing.controller.recoveryReport!(), /missing store order/); }
      finally { missing.close(); }
    } finally { db.close(); remote.mock.restore(); rpc.close(); }
  });
});

test("O199: controller proof uncertainty blocks recovery and cannot repeat a submission, receipt pull or fulfillment", async (t) => {
  for (const mode of ["unknown", "unverified", "before"] as const) await controlledStep(t, mode);
});

test("O200: native proof transport confines bearer auth, enforces the fulfillment limit and reads the exact commitment", async (t) => {
  await withPreparation(t, async (_k, f) => {
    const token = randomBytes(32).toString("hex"), file = join(f.root, "billing-token");
    writeFileSync(file, token, { mode: 0o600 });
    const prior = "a".repeat(64), root = "b".repeat(64), step = stepRequest(prior, root), id = digest(step);
    const receipt = Buffer.from("verified"), limit = 2 * 1024 * 1024;
    let sends = 0, claims = 0, malformed = false;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const part of req) chunks.push(Buffer.from(part));
      const bytes = Buffer.concat(chunks);
      if (req.url?.startsWith("/spaces/")) {
        assert.equal(req.headers.authorization, undefined);
        if (req.url === "/spaces/%40space/proving/next") {
          res.end(Buffer.concat([Buffer.from([1]), step]));
          return;
        }
        assert.equal(req.url, "/spaces/%40space/proving/fulfill");
        ++sends;
        assert.equal(bytes.length, limit);
        res.end(JSON.stringify({ success: true }));
        return;
      }
      assert.equal(req.headers.authorization, "Bearer " + token);
      if (req.url === "/prove") {
        ++claims;
        assert.deepEqual(bytes, step);
        res.writeHead(202);
        res.end(JSON.stringify({ job_id: malformed ? digest(receipt) : id, status: "pending" }));
        return;
      }
      if (req.url === "/jobs/" + id + "/receipt") {
        res.end(malformed ? Buffer.alloc(limit - 8) : receipt);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    t.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
    const endpoint = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const config = { endpoint, token_file: file, auth: "bearer", jobIdFormat: "input-sha256", verifier: "/unused" } as const;
    for (const invalid of [{ endpoint: "http://provider.invalid" }, { auth: "none" }, { jobIdFormat: "uuid" }])
      assert.equal(validProver({ ...config, ...invalid }), false);
    const port = httpBatchProver(config, endpoint, f.root, f.root);
    const identity = { space: "@space", kind: "step", inputDigest: id, endpoint, commitment: root,
      billing: { id: "0200000000000000", index: 1, previous: prior } } as const;
    assert.deepEqual(await port.next("@space"), step);
    assert.equal(await port.provider.submit(step, identity), id);
    assert.equal(await port.provider.job(id, identity), null);
    assert.deepEqual(await port.provider.receipt(id, identity), receipt);
    malformed = true;
    await assert.rejects(port.provider.submit(step, identity), /acceptance differs/);
    await assert.rejects(port.provider.receipt(id, identity), /oversized/);
    await port.fulfill("@space", Buffer.alloc(limit));
    await assert.rejects(port.fulfill("@space", Buffer.alloc(limit + 1)), /size/);
    assert.deepEqual([claims, sends], [2, 1]);

    const dir = join(f.root, "@space");
    mkdirSync(dir);
    const db = new DatabaseSync(join(dir, "subs.db"));
    try {
      db.exec("create table commitments(id,idx,root,prev_root,commit_txid,step_receipt_id,aggregate_receipt_id); create table receipts(id,kind,data)");
      db.prepare("insert into commitments values(2,1,?,?,null,4,null)").run(root, prior);
      db.prepare("insert into receipts values(4,'step',?)").run(receipt);
      assert.equal(port.applied(identity, receipt), true);
      assert.equal(port.applied(identity, step), false);
      assert.equal(port.applied({ ...identity, kind: "fold" }, receipt), false);
      assert.equal(port.applied({ ...identity, commitment: prior }, receipt), false);
      db.exec("insert into commitments values(3,2,null,null,null,null,null)");
      assert.equal(port.applied(identity, receipt), false);
      db.exec("delete from commitments where idx=2; update commitments set commit_txid='sent'");
      assert.equal(port.applied(identity, receipt), false);
    } finally { db.close(); }
  });
});

async function twoJobs(t: TestContext, mode: "advance" | "replace" | "refuse") {
  await withPreparation(t, async (k, f) => {
    const prior = "b".repeat(64), root = "c".repeat(64), initial = "a".repeat(64);
    const b = checkpoint({ state: "committed_local", root, prior_root: prior });
    k.journal.append(b);
    const step = stepRequest(prior, root);
    step.writeBigInt64LE(2n, 9);
    const header = Buffer.from(step.subarray(0, 154));
    header[0] = 1;
    const acc = Buffer.from("previous"), result = Buffer.from("first"), folded = Buffer.from("fold");
    const previous = Buffer.alloc(161), current = Buffer.alloc(161, 1);
    Buffer.from(initial, "hex").copy(previous, 64);
    const vector = (bytes: Buffer) => Buffer.concat([Buffer.from([bytes.length, 0, 0, 0]), bytes]);
    const fold = Buffer.concat([header, vector(acc), previous, vector(result), current]);
    const blobs = new Map<string, Buffer>();
    const receiptBlobs: ReceiptBlobs = {
      put(_op, _index, bytes) { blobs.set(digest(bytes), bytes); return digest(bytes); },
      get(_op, _index, key) { return blobs.get(key)!; },
    };
    const journal = Object.assign(k.journal, { receiptBlobs });
    const claims: string[] = [], writes: number[] = [];
    let request: Buffer | null = step, missing = false;
    const port: BatchProver = {
      endpoint: "https://provider.invalid", lock: join(f.root, "proof.lock"),
      provider: {
        async submit(bytes, identity) { claims.push(identity.kind); return digest(bytes); },
        async job(id, identity) { return { job_id: id, job_type: identity.kind, status: "complete" }; },
        async receipt(_id, identity) { return identity.kind === "step" ? result : folded; },
      },
      async next() { return request; },
      verify(kind, start, end, bytes) {
        if (bytes.equals(acc)) { assert.deepEqual([kind, start, end], ["step", initial, prior]); return previous; }
        if (bytes.equals(result)) { assert.deepEqual([kind, start, end], ["step", prior, root]); return current; }
        assert.deepEqual([kind, start, end, bytes], ["fold", initial, root, folded]);
        return Buffer.alloc(161);
      },
      async fulfill(_space, body) {
        writes.push(body[8]!);
        request = body[8] === 0 ? fold : null;
      },
      applied: (identity, bytes) => !missing && bytes.equals(identity.kind === "step" ? result : folded),
    };
    const fact = (left: number) => ({ root, pending: true, txid: null, commitmentIdx: 2, staged: 0,
      pendingProofs: left, proofIndex: left ? 3 - left : null, proofTotal: left ? 2 : null,
      provingJobActive: false, proverConfigured: false,
      steps: { local: "complete", proving: left ? "in_progress" : "complete", broadcast: "pending",
        confirmed: "pending", finalized: "pending", published: "pending" } });
    const copies: string[] = [];
    const run = async (left: number) => {
      const owner = {active: () => true};
      const plan = await advanceProof(b, fact(left), journal, port, owner);
      if (!plan) return;
      copies.push(plan.label);
      assert.equal(copies.length, claims.length + 1);
      assert.equal(plan.label, "prove-" + digest(request!));
      if (left === 1) assert.equal(journal.entries().at(-1)?.kind, "proof_fulfilled");
      await advanceProof(b, fact(left), journal, port, owner, plan);
    };
    const inactive = fact(2);
    inactive.steps.proving = "pending";
    await assert.rejects(advanceProof(b,inactive,journal,port,{active:()=>true}), /inactive native proof request/);
    assert.equal(claims.length,0);
    await run(2);
    await run(2);
    request = Buffer.concat([fold, Buffer.from([0])]);
    await assert.rejects(run(1), /trailing/);
    request = Buffer.from(fold);
    request[request.length - 1] = 2;
    await assert.rejects(run(1), /verified commitments/);
    assert.deepEqual(claims, ["step"]);
    request = fold;
    await run(1);
    assert.match(proofOutstanding(journal.entries(), b, journal)!, /incomplete/);
    await run(1);
    await run(0);
    assert.equal(proofOutstanding(journal.entries(), b, journal), null);
    requireAppliedProof(b, fact(0), journal, port);
    missing = true;
    assert.throws(() => requireAppliedProof(b, fact(0), journal, port), /readback differs/);
    assert.deepEqual(copies, ["prove-" + digest(step), "prove-" + digest(fold)]);
    assert.deepEqual(claims, ["step", "fold"]);
    assert.deepEqual(writes, [0, 1]);
    if (mode === "advance") return;
    missing = false;
    const history = journal.entries();
    for (const [left, input, kind, answer] of [[2, step, "step", result], [1, fold, "fold", folded]] as const) {
      const pipeline = fact(left);
      const reader = { next:async () => input, pending:() => true,
        verify: port.verify, applied: port.applied, endpoint: port.endpoint };
      const start = history.findIndex(e => e.kind === "prover_operation" && (e.identity as {kind:string}).kind === kind);
      assert(start > 0);
      const snapshot = { name: "11-prove-" + digest(input), controller:start, store:1, digest:"9".repeat(64) };
      const at = (n:number) => history.slice(0,start+n);
      const inspect = (n:number) => pendingProof(b,pipeline,at(n),snapshot,journal,reader,reader);
      if (mode === "replace") {
        for (const n of [0,1,3,6]) {
          const observed = await inspect(n);
          assert.equal(observed.kind,kind);
          assert.equal(observed.inputDigest,digest(input));
          assert.equal(observed.nativeId,input.subarray(1,9).toString("hex"));
          assert.equal(observed.jobId,n >= 3 ? digest(input) : null);
          assert.equal(observed.stepDigest,left === 1 ? digest(result) : null);
          assert.equal(observed.receiptDigest,n === 6 ? digest(answer) : null);
          const prefix = journalEvidence(at(n));
          const prepared = { bid:b.bid,state:b.state,root,priorRoot:prior,space:b.space,oids:[...b.members],digest:b.digest,
            index:2,entryKey:null,prefix,snapshot,proving:{...observed} };
          const statement = {version:3,prepared};
          const mark = {kind:"store_reconciliation",seq:prefix.sequence+1,statement,proofHash:proofHash(statement)};
          const retry = [...at(n),mark];
          assert(await pendingAtHead(b,pipeline,retry,journal,reader));
          assert.deepEqual(await pendingProof(b,pipeline,retry,snapshot,journal,reader,reader),observed);
          for (const change of [{prefix:{...prefix,sequence:0}},{prefix:{...prefix,sha256:"1".repeat(64)}},
              {snapshot:{...snapshot,name:"wrong"}},{space:"@other"},{root:prior},{proving:{...observed,jobId:"2".repeat(64)}}]) {
            const other = {version:3,prepared:{...prepared,...change}};
            const replaced = [...at(n),{...mark,statement:other,proofHash:proofHash(other)}];
            await assert.rejects(pendingProof(b,pipeline,replaced,snapshot,journal,reader,reader));
          }
          await assert.rejects(pendingAtHead(b,pipeline,[...at(n),{...mark,proofHash:"0".repeat(64)}],journal,reader));
        }
      } else {
        for (const n of [2,4,5,7,8]) await assert.rejects(inspect(n));
        for (const change of [{pendingProofs:0},{proofIndex:null},{provingJobActive:true},
          {proverConfigured:true},{txid:"1".repeat(64)},{steps:{...pipeline.steps,proving:"complete"}}])
          await assert.rejects(pendingProof(b,{...pipeline,...change},at(3),snapshot,journal,reader,reader));
        for (const state of [{...b,entry_key:"1".repeat(32)},{...b,intent:1 as const},{...b,attempted:1 as const}])
          await assert.rejects(pendingProof(state,pipeline,at(3),snapshot,journal,reader,reader));
        await assert.rejects(pendingProof(b,pipeline,at(3),snapshot,journal,reader,{...reader,pending:()=>false}));
        await assert.rejects(pendingProof(b,pipeline,at(3),snapshot,journal,{...reader,pending:()=>false},reader));
        await assert.rejects(pendingProof(b,pipeline,at(3),snapshot,journal,{...reader,next:async()=>null},reader));
        await assert.rejects(pendingProof(b,pipeline,at(3),snapshot,journal,{...reader,endpoint:"https://other.invalid"},reader));
        await assert.rejects(pendingProof(b,pipeline,at(3),{...snapshot,name:"11-prove-"+"a".repeat(64)},journal,reader,reader));
        await assert.rejects(pendingProof(b,pipeline,at(3),{...snapshot,controller:start+2},journal,reader,reader));
        await assert.rejects(pendingProof(b,pipeline,at(6),snapshot,journal,{...reader,verify:()=>{throw Error("changed");}},reader));
        for (const event of ["proof_push_intent","unexpected","prover_uncertain","prover_receipt_uncertain"]) {
          const bad = [...at(3),{kind:event,seq:start+4,bid:b.bid,operation:at(3).at(-1)!.operation!}];
          await assert.rejects(pendingProof(b,pipeline,bad,snapshot,journal,reader,reader));
        }
        const key = digest(answer);
        blobs.delete(key);
        await assert.rejects(inspect(6));
        blobs.set(key,answer);
        if (left === 1) {
          await assert.rejects(pendingProof(b,pipeline,at(3),snapshot,journal,reader,{...reader,applied:()=>false}));
          missing = true;
          await assert.rejects(inspect(3));
          missing = false;
          await assert.rejects(pendingProof(b,pipeline,at(3),{...snapshot,controller:start-1},journal,reader,reader));
        }
      }
    }
    assert.deepEqual(journal.entries(),history);
    assert.deepEqual(claims,["step","fold"]);
    assert.deepEqual(writes,[0,1]);
    assert.equal(k.calls.broadcasts,0);
  });
}

test("O201: a fold binds both verified commitments and the exact prior step before dispatch and checkpoint", async (t) => {
  await twoJobs(t,"advance");
});

test("O222: exact pending step and fold snapshots preserve a new job, acceptance or saved receipt without provider access", async (t) => {
  await twoJobs(t,"replace");
});

test("O223: a partial effect or drift in either native proof prefix prevents recovery", async (t) => {
  await twoJobs(t,"refuse");
});

test("O224: the controller distinguishes one verified wait and never marks a pending batch ready", async (t) => {
  await controlledStep(t,"pending");
});
