import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { Effect } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import type { Batch } from "../../src/controller/records.ts";
import { fixture, use } from "./application-fixture.ts";
import { credential, faultProxy } from "./entry-http-common.ts";
import { local, put, using } from "./controller-port-fixture.ts";
import { batches, paidMembers, rebuildKernel } from "./controller-rebuild-fixture.ts";
import { issue, prepared, resume, runner, runnerRaw, seedCheckpoint } from "./controller-runner-fixture.ts";


type RebuildChildOutput = { error: string | null; batches: Batch[]; native: { rollbacks: number; parks: number } };
async function rebuildChild(root: string, origin: string, mode: string) {
  try {
    const result = await promisify(execFile)(process.execPath,
      ["test/production/controller-rebuild-process.ts", root, origin, mode], { timeout: 30_000 });
    return { code: 0, stdout: result.stdout, stderr: result.stderr, data: JSON.parse(result.stdout) as RebuildChildOutput };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", data: null };
  }
}

test("A27: TypeScript release refuses unavailable history, conflicting precommit state and foreign native roots or scripts", async (t) => {
  for (const fault of ["journal", "script", "foreign-root", "mixed-root", "older-precommit", "native-shape", "park-shape"]) {
    const f = fixture(t);
    await use(f, store => Effect.gen(function* () {
      yield* paidMembers(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
      yield* Effect.promise(async () => {
        const proxy = await faultProxy(t, listener.url), k = rebuildKernel(f.root, proxy.url), native = k.native.state();
        if (fault === "journal") k.journal.down = true;
        if (fault === "script") native.handles.n0!.script_pubkey = "5120" + "f".repeat(64);
        if (fault === "foreign-root") native.handles.n0!.commitment_root = "b".repeat(64);
        if (fault === "mixed-root") native.handles.n0!.commitment_root = null;
        if (fault === "native-shape") (native.handles.n0 as unknown as { parked: string }).parked = "false";
        k.native.save(native);
        if (fault === "park-shape") k.native.afterPark = () => { const value = k.native.state(); value.handles.n0!.parked = true; k.native.save(value); };
        if (fault === "older-precommit") put(k.database, { ...local(k.database), root: null, state: "frozen" });
        await assert.rejects(using(k, c => c.releaseUnsent("b1", ["o2"])), /journal|binding|root|recipient|membership/);
        assert.equal(k.native.state().rollbacks, fault === "park-shape" ? 1 : 0); assert.equal(batches(k.database).length, 1);
        if (["journal", "older-precommit"].includes(fault)) assert.equal(proxy.control.closes, 0);
      });
    }));
  }
});


test("A28: TypeScript rollback readback survives process restart and rejects a corrupt sole-successor digest", async (t) => {
  const f = fixture(t);
  await use(f, store => Effect.gen(function* () {
    yield* paidMembers(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const k = rebuildKernel(f.root, listener.url);
      const first = await rebuildChild(f.root, listener.url, "lose-rollback-reply");
      assert.equal(first.code, 0, first.stderr); assert.match(first.data!.error ?? "", /lost rollback reply/);
      assert.equal(first.data!.native.rollbacks, 1); assert.equal(first.data!.batches[0]!.state, "rebuilding");
      const resumed = await rebuildChild(f.root, listener.url, "resume");
      assert.equal(resumed.code, 0, resumed.stderr); assert.equal(resumed.data!.error, null);
      assert.equal(resumed.data!.native.rollbacks, 1); assert.equal(resumed.data!.batches[0]!.state, "rebuilt");
      assert.deepEqual(resumed.data!.batches.filter(batch => batch.supersedes === "b1").map(batch => batch.bid), ["b2"]);
      const repeated = await rebuildChild(f.root, listener.url, "resume");
      assert.equal(repeated.code, 0, repeated.stderr); assert.equal(repeated.data!.error, null);
      assert.equal(repeated.data!.native.rollbacks, 1); assert.equal(repeated.data!.batches.length, 2);
      const child = repeated.data!.batches.find(batch => batch.bid === "b2")!;
      put(join(f.root, "controller.db"), { ...child, digest: "corrupt" });
      const corrupt = await rebuildChild(f.root, listener.url, "resume");
      assert.notEqual(corrupt.code, 0); assert.match(corrupt.stderr + corrupt.stdout, /differs|identity|successor/);
      assert.equal(batches(join(f.root, "controller.db")).length, 2); assert.equal(k.native.state().rollbacks, 1);
    });
  }));
});


test("A31: TypeScript release restart unions exclusions and never downgrades acknowledged progress", async (t) => {
  for (const [localState, journalState] of [["releasing", "releasing"], ["rebuilding", "releasing"], ["releasing", "rebuilding"],
    ["rebuilding", "rebuilding"]] as const) {
    const f = fixture(t);
    await use(f, store => Effect.gen(function* () {
      yield* paidMembers(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential)), k = rebuildKernel(f.root, listener.url);
      const row = { ...local(k.database), entry_key: "1".repeat(32), state: journalState, release_failed: '["o2"]' };
      yield* store.registry.entries.close({ entry: row.entry_key, root: row.root!, oids: row.members });
      yield* Effect.promise(async () => {
        k.journal.append(row); put(k.database, { ...row, state: localState, release_failed: '["o1"]' });
        const inspected = await rebuildChild(f.root, listener.url, "inspect");
        assert.equal(inspected.code, 0, inspected.stderr); assert.equal(inspected.data!.error, null);
        const saved = inspected.data!.batches[0]!; assert.deepEqual(JSON.parse(saved.release_failed!), ["o1", "o2"]);
        assert.equal(saved.state, [localState, journalState].includes("rebuilding") ? "rebuilding" : "releasing");
        const resumed = await rebuildChild(f.root, listener.url, "resume");
        assert.equal(resumed.code, 0, resumed.stderr); assert.equal(resumed.data!.error, null);
        assert.equal(resumed.data!.native.rollbacks, 1); assert.equal(resumed.data!.batches.length, 1);
        assert.equal(resumed.data!.batches[0]!.state, "rebuilt");
      });
    }));
  }
});



test("A32: TypeScript attended runner retires an all-failed batch without a successor lookup", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t);
  await use(f, store => Effect.gen(function* () {
    const tokens = yield* paidMembers(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
    for (const value of tokens) yield* store.cancel(value);
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, listener.url); seedCheckpoint(f.root);
      const database = join(f.root, "controller.db"), journalPath = join(f.root, "controller-journal", "runner.jsonl");
      const beforeDatabase = readFileSync(database), beforeJournal = readFileSync(journalPath);
      const wrong = await runnerRaw(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig,
        ["issue", "b1", "--fee-rate", "3", "--confirm", "b2"]);
      assert.notEqual(wrong.code, 0); assert.match(wrong.stderr, /not confirmed/);
      assert.deepEqual(readFileSync(database), beforeDatabase); assert.deepEqual(readFileSync(journalPath), beforeJournal);

      const correct = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, issue);
      assert.equal(correct.error, null); assert.equal(correct.bid, "b1"); assert.equal(correct.state, "rebuilt"); assert.equal(correct.txid, null);
      assert.equal(correct.attempted, 0); assert.equal(correct.sends, 0);
      assert.equal(proxy.control.creates, 0); assert.equal(proxy.control.closes, 1);
      const parent = local(database); assert.equal(parent.bid, "b1"); assert.equal(parent.state, "rebuilt");
      assert.deepEqual(JSON.parse(parent.release_failed!), ["o1", "o2"]);
      assert.equal(batches(database).length, 1); assert.equal(batches(database).filter(batch => batch.supersedes === "b1").length, 0);
      const lookups = proxy.control.lookups, closes = proxy.control.closes, journalAfterCorrect = readFileSync(journalPath, "utf8");
      const databaseAfterCorrect = readFileSync(database);
      const wrongResume = await runnerRaw(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig,
        ["resume", "b1", "--confirm", "b2"]);
      assert.notEqual(wrongResume.code, 0); assert.match(wrongResume.stderr, /not confirmed/);
      assert.deepEqual(readFileSync(database), databaseAfterCorrect); assert.equal(readFileSync(journalPath, "utf8"), journalAfterCorrect);

      const repeat = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, resume);
      assert.deepEqual(repeat, correct);
      assert.equal(proxy.control.lookups, lookups); assert.equal(proxy.control.closes, closes);
      assert.equal(batches(database).length, 1); assert.equal(readFileSync(journalPath, "utf8"), journalAfterCorrect);
    });
  }));
});

test("A29: TypeScript precommit release leaves the prior native root intact and refuses an unresolved local commit", async (t) => {
  for (const committed of [false, true]) {
    const f = fixture(t);
    await use(f, store => Effect.gen(function* () {
      yield* paidMembers(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential)), k = rebuildKernel(f.root, listener.url);
      yield* Effect.promise(async () => {
        const row = { ...local(k.database), state: "staged" as const, root: null, prior_root: "e".repeat(64) };
        put(k.database, row); writeFileSync(k.journal.path, JSON.stringify({ seq: 1, kind: "batch", batch: row }) + "\n");
        const journal = new FileControllerJournal(k.directory);
        const native = k.native.state(); native.chain = row.prior_root; native.head = row.prior_root; native.txid = "f".repeat(64); native.pending = false;
        for (const handle of Object.values(native.handles)) handle.commitment_root = null;
        native.handles.old = { script_pubkey: native.handles.n0!.script_pubkey, commitment_root: "a".repeat(64), parked: false };
        k.native.save(native);
        if (committed) journal.appendEvent("commit_local_intent", { bid: "b1", space: "@space" });
        const subject = { ...k, config: { database: k.database, makeJournal: () => journal } };
        if (committed) await assert.rejects(using(subject, c => c.releaseUnsent("b1", ["o2"], true)), /no confirmed root/);
        else {
          assert.equal(await using(subject, c => c.releaseUnsent("b1", ["o2"], true)), "b2");
          assert.equal(batches(k.database)[1]!.prior_root, row.prior_root);
          assert.equal(k.native.state().rollbacks, 0);
          assert.equal(k.native.state().handles.old!.commitment_root, "a".repeat(64));
          const legacy = { ...subject, ports: { ...subject.ports, registry: { ...subject.ports.registry, boundEntries: false } } };
          assert.equal(await using(legacy, c => c.rollbackLocal("b2")), null);
          assert.equal(batches(k.database).find(batch => batch.bid === "b2")!.state, "rebuilt");
          assert.equal(k.native.state().rollbacks, 1);
        }
        assert.equal(k.native.state().rollbacks, committed ? 0 : 1); assert.equal(k.native.state().parks, 0);
        if (committed) assert.equal(k.native.state().handles.old!.commitment_root, "a".repeat(64));
        assert.equal(journal.entries().filter(e => e.kind === "entry_rollback_intent").length, 0);
      });
    }));
  }


  {
    const f = fixture(t);
    await use(f, store => Effect.gen(function* () {
      yield* paidMembers(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential)), k = rebuildKernel(f.root, listener.url);
      yield* Effect.promise(async () => {
        const row = { ...local(k.database), state: "frozen" as const, root: null, digest: "c".repeat(64) };
        put(k.database, row); writeFileSync(k.journal.path, JSON.stringify({ seq: 1, kind: "batch", batch: row }) + "\n");
        const journal = new FileControllerJournal(k.directory), identity = { version: 1 as const, bid: row.bid, space: row.space, members: row.members, digest: row.digest };
        journal.appendEvent("preparation_pending", { ...identity, phase: "owned" });
        journal.appendEvent("preparation_abort", identity);
        journal.appendEvent("preparation_effect", { ...identity, operation: "pending_clear", labels: [], phase: "intent", acknowledged: null });
        journal.appendEvent("preparation_effect", { ...identity, operation: "pending_clear", labels: [], phase: "confirmed", acknowledged: true });
        journal.appendEvent("preparation_pending", { ...identity, phase: "cleared" });
        const legacy = { ...k, config: { database: k.database, makeJournal: () => journal },
          ports: { ...k.ports, registry: { ...k.ports.registry, boundEntries: false } } };
        await assert.rejects(using(legacy, c => c.rollbackLocal("b1")), /preparation was aborted/);
        assert.equal(k.native.state().rollbacks, 0); assert.equal(local(k.database).state, "frozen");
        assert.equal(journal.entries().filter(e => e.kind === "preparation_abort" && e.bid === "b1").length, 1);
      });
    }));
  }
});


test("A30: TypeScript exclusions grow during release and original retries cannot retire or create twice", async (t) => {
  const f = fixture(t);
  await use(f, store => Effect.gen(function* () {
    yield* paidMembers(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential)), k = rebuildKernel(f.root, listener.url);
    k.native.afterRollback = () => { f.node.outputs[0]!.confirmations = 2; };
    yield* Effect.promise(async () => {
      assert.equal(await using(k, c => c.releaseUnsent("b1", ["o2"])), null);
      assert.equal(await using(k, c => c.releaseUnsent("b1", ["o2"])), null);
      assert.deepEqual(JSON.parse(local(k.database).release_failed!), ["o1", "o2"]); assert.equal(batches(k.database).length, 1);
      await using(k, c => Effect.gen(function* () { assert.equal((yield* c.alerts()).filter(a => a.kind === "every_member_failed").length, 1); }));
      assert.equal(k.native.state().rollbacks, 1);
    });
  }));
});

