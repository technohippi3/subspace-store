import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Effect } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { use } from "./application-fixture.ts";
import { commitmentFixture, armed } from "./commitment-fixture.ts";
import { credential, faultProxy } from "./entry-http-common.ts";
import { checkpoint, kernel, local, put, using, type Kernel } from "./controller-port-fixture.ts";
import type { BatchState } from "../../src/controller/records.ts";
import type { CommitmentChainPorts, CommitmentObservationFacts } from "../../src/controller/ports.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import { publications, sale, sends } from "./pilot-sale-fixture.ts";

function seed(k: Kernel, txid: string, state: BatchState = "broadcast") {
  const row = { ...local(k.database), state, entry_key: armed.entry, txid,
    delegate_in: armed.delegate, intent: 1, attempted: 1, mined_height: null };
  put(k.database, row); k.journal.append(row); return row;
}
function subject(k: Kernel, chain: CommitmentChainPorts) {
  return { ...k, ports: { ...k.ports, capture: () => Effect.succeed(null), commitment: chain } };
}
function frames(k: Kernel) {
  return readFileSync(join(k.directory, "controller.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}
function observationIntents(k: Kernel) {
  return frames(k).filter(frame => frame.kind === "commitment_observation");
}

test("A33: TypeScript controller observation acknowledgments precede progress and retries reobserve", async (t) => {
  const f = commitmentFixture(t); f.node.tip = 200;
  await use(f, store => Effect.gen(function* () {
    yield* f.prepare(store); const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, listener.url), k = kernel(f.root, proxy.url);
      let facts = f.facts(50, 50, 200), coreReads = 0;
      const chain: CommitmentChainPorts = {
        coreTip: () => Effect.sync(() => { coreReads++; return { height: facts.tipHeight, hash: facts.tipHash }; }),
        spacedTip: () => Effect.sync(() => ({ hash: facts.tipHash })),
        transactionPosition: () => Effect.sync(() => facts.minedHeight === null ? null : { height: facts.minedHeight, depth: facts.tipHeight - facts.minedHeight }),
        commitmentRoot: () => Effect.sync(() => facts.rootHeight === null ? null : { root: armed.root, height: facts.rootHeight }),
        newestRootAnchor: () => Effect.sync(() => facts.anchorHeight),
      };
      const controllerPorts = subject(k, chain); seed(k, facts.txid);
      proxy.control.beforeCommitment = payload => {
        const intent = observationIntents(k).at(-1), report = payload as Record<string, unknown>;
        assert.ok(intent); assert.equal(intent.entry_key, report.entry); assert.equal(intent.root, report.root);
        assert.deepEqual(intent.members, report.oids); assert.equal(intent.delegate, report.delegate);
        assert.equal(intent.expected_revision, report.expectedRevision); assert.deepEqual(intent.observation, report.observation);
      };

      await assert.rejects(using(controllerPorts, controller => Effect.gen(function* () {
        k.journal.down = true; return yield* controller.watch("b1");
      })), /journal|unavailable/);
      k.journal.down = false;
      assert.equal(proxy.control.commitments, 0); assert.equal(local(k.database).state, "broadcast");

      k.journal.commitmentObservationDown = true;
      await assert.rejects(using(controllerPorts, controller => controller.watch("b1")), /commitment observation journal/);
      k.journal.commitmentObservationDown = false;
      assert.equal(proxy.control.commitments, 0); assert.equal(local(k.database).state, "broadcast");

      const append = f.journal.append;
      f.journal.append = value => { if (value.changes.some(change => change.kind === "commitment")) f.journal.down = true; return append(value); };
      await assert.rejects(using(controllerPorts, controller => controller.watch("b1")), /observation not acknowledged/);
      f.journal.append = append; f.journal.down = false;
      assert.equal(proxy.control.commitments, 1); assert.equal(local(k.database).state, "broadcast");
      assert.equal(local(k.database).mined_height, null);

      f.node.tip = 201; facts = f.facts(50, 50, 200);
      const readsBeforeRetry = coreReads;
      assert.equal(await using(controllerPorts, controller => controller.watch("b1")), "final");
      assert.equal(local(k.database).state, "final"); assert.equal(local(k.database).mined_height, 50);
      assert.equal(proxy.control.commitments, 2); assert(coreReads > readsBeforeRetry);
      const recorded = await Effect.runPromise(store.registry.commitments.current(armed));
      assert.equal(recorded.revision, 2); assert.equal(recorded.observation?.tipHeight, 201);
      assert.equal(await using(controllerPorts, controller => controller.certificateStatus("b1")), "awaiting_certificate_verification");

      f.node.tip = 202; facts = f.facts(50, null, 200);
      assert.equal(await using(controllerPorts, controller => controller.watch("b1")), "mined");
      assert.equal(await using(controllerPorts, controller => controller.watch("b1")), "mined");
      assert.equal(proxy.control.commitments, 4);
      const lost = await Effect.runPromise(store.registry.commitments.current(armed));
      assert.equal(lost.revision, 4); assert.equal(lost.observation?.phase, "mined"); assert.equal(lost.observation?.tipHeight, 202);
      const alerts = await using(controllerPorts, controller => controller.alerts());
      assert.equal(alerts.filter(alert => alert.kind === "finality_lost").length, 1);
      await assert.rejects(using(controllerPorts, controller => controller.verifyCertificates("b1")), /not final/);
      assert.equal((await using(controllerPorts, controller => controller.alerts())).filter(alert => alert.kind === "finality_lost").length, 1);
    });
  }));
});

test("TypeScript watch preserves a locally superseded batch without supersession recovery", async (t) => {
  const f = commitmentFixture(t); f.node.tip = 200;
  await use(f, store => Effect.gen(function* () {
    yield* f.prepare(store); const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, listener.url), k = kernel(f.root, proxy.url), facts = f.facts(50, 50, 200);
      let coreReads = 0;
      const chain: CommitmentChainPorts = {
        coreTip: () => Effect.sync(() => { coreReads++; return { height: facts.tipHeight, hash: facts.tipHash }; }),
        spacedTip: () => Effect.succeed({ hash: facts.tipHash }),
        transactionPosition: () => Effect.succeed({ height: 50, depth: 150 }),
        commitmentRoot: () => Effect.succeed({ root: armed.root, height: 50 }),
        newestRootAnchor: () => Effect.succeed(200),
      };
      seed(k, facts.txid, "superseded");
      const beforeJournal = readFileSync(join(k.directory, "controller.jsonl"));
      assert.equal(await using(subject(k, chain), controller => controller.watch("b1")), "superseded");
      assert.equal(local(k.database).state, "superseded"); assert.equal(proxy.control.commitments, 0); assert.equal(coreReads, 0);
      assert.deepEqual(readFileSync(join(k.directory, "controller.jsonl")), beforeJournal);
    });
  }));
});

test("A34: TypeScript commitment observation retries changed tips and requires matching root height", async (t) => {
  {
    const f = commitmentFixture(t); f.node.tip = 201; f.chain.hash = "e".repeat(64);
    await use(f, store => Effect.gen(function* () {
      yield* f.prepare(store); const listener = yield* serveOperator(store, Effect.succeed(credential));
      yield* Effect.promise(async () => {
        const proxy = await faultProxy(t, listener.url), k = kernel(f.root, proxy.url), facts = f.facts(201, 201, 201);
        let coreReads = 0, currentHash = "c".repeat(64);
        const chain: CommitmentChainPorts = {
          coreTip: () => Effect.sync(() => {
            coreReads++; const height = coreReads === 1 ? 200 : 201; currentHash = height === 200 ? "c".repeat(64) : "e".repeat(64);
            return { height, hash: currentHash };
          }),
          spacedTip: () => Effect.sync(() => ({ hash: currentHash })),
          transactionPosition: () => Effect.succeed({ height: 201, depth: 0 }),
          commitmentRoot: () => Effect.succeed({ root: armed.root, height: 201 }),
          newestRootAnchor: () => Effect.succeed(201),
        };
        seed(k, facts.txid);
        assert.equal(await using(subject(k, chain), controller => controller.watch("b1")), "mined");
        assert.equal(coreReads, 4); assert.equal(proxy.control.commitments, 1);
        const recorded = await Effect.runPromise(store.registry.commitments.current(armed));
        assert.equal(recorded.observation?.tipHeight, 201); assert.equal(recorded.observation?.minedHeight, 201);
      });
    }));
  }
  {
    const f = commitmentFixture(t); f.node.tip = 200;
    await use(f, store => Effect.gen(function* () {
      yield* f.prepare(store); const listener = yield* serveOperator(store, Effect.succeed(credential));
      yield* Effect.promise(async () => {
        const proxy = await faultProxy(t, listener.url), k = kernel(f.root, proxy.url), facts = f.facts(50, 50, 194);
        let coreReads = 0, currentHash = "c".repeat(64);
        const chain: CommitmentChainPorts = {
          coreTip: () => Effect.sync(() => {
            coreReads++; const height = coreReads % 2 ? 200 : 201; currentHash = height === 200 ? "c".repeat(64) : "e".repeat(64);
            return { height, hash: currentHash };
          }),
          spacedTip: () => Effect.sync(() => ({ hash: currentHash })),
          transactionPosition: () => Effect.succeed({ height: 50, depth: 150 }),
          commitmentRoot: () => Effect.succeed({ root: armed.root, height: 50 }),
          newestRootAnchor: () => Effect.succeed(194),
        };
        seed(k, facts.txid);
        await assert.rejects(using(subject(k, chain), controller => controller.watch("b1")), /changed during commitment observation/);
        assert.equal(coreReads, 6); assert.equal(proxy.control.commitments, 0); assert.equal(local(k.database).state, "broadcast");
      });
    }));
  }
  {
    const f = commitmentFixture(t); f.node.tip = 200;
    await use(f, store => Effect.gen(function* () {
      yield* f.prepare(store); const listener = yield* serveOperator(store, Effect.succeed(credential));
      yield* Effect.promise(async () => {
        const proxy = await faultProxy(t, listener.url), k = kernel(f.root, proxy.url), facts = f.facts(50, 50, 194);
        const chain: CommitmentChainPorts = {
          coreTip: () => Effect.succeed({ height: 200, hash: facts.tipHash }),
          spacedTip: () => Effect.succeed({ hash: facts.tipHash }),
          transactionPosition: () => Effect.succeed({ height: 50, depth: 150 }),
          commitmentRoot: () => Effect.succeed({ root: armed.root, height: 51 }),
          newestRootAnchor: () => Effect.succeed(194),
        };
        seed(k, facts.txid);
        assert.equal(await using(subject(k, chain), controller => controller.watch("b1")), "mined");
        assert.equal(proxy.control.commitments, 1); assert.equal(local(k.database).state, "mined");
        const recorded = await Effect.runPromise(store.registry.commitments.current(armed));
        assert.equal(recorded.observation?.depth, 150); assert.equal(recorded.observation?.rootHeight, null); assert.equal(recorded.observation?.phase, "mined");
      });
    }));
  }
});


test("A35: TypeScript commitment receipts enforce identity shape and report acknowledgments", async (t) => {
  const batch = { ...checkpoint(), state: "broadcast" as const, entry_key: armed.entry, txid: "a".repeat(64),
    delegate_in: armed.delegate, intent: 1, attempted: 1 };
  const facts: CommitmentObservationFacts = { txid: batch.txid, tipHeight: 200, tipHash: "b".repeat(64), minedHeight: 50, rootHeight: 50, anchorHeight: 194 };
  const binding = { entry: armed.entry, root: armed.root, oids: [...armed.oids], delegate: armed.delegate };
  const validObservation = { ...facts, phase: "final", depth: 150, covered: true };
  const validReceipt = { ...binding, revision: 1, observation: validObservation, acknowledged: true };
  let response: unknown = validReceipt, reportRequests = 0;
  const server = createServer((request, responseWriter) => {
    const parts: Buffer[] = [];
    request.on("data", part => parts.push(Buffer.from(part)));
    request.on("end", () => { if (request.url === "/operator/commitments") reportRequests++; responseWriter.writeHead(200, { "Content-Type": "application/json" }); responseWriter.end(JSON.stringify(response)); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address(); if (!address || typeof address === "string") throw Error("receipt fixture unavailable");
  const registry = new HttpRegistry(`http://127.0.0.1:${address.port}`, Effect.succeed(credential));

  response = validReceipt;
  assert.equal((await Effect.runPromise(registry.commitmentStatus(batch))).observation?.txid, facts.txid);
  response = { ...validReceipt, observation: { ...validObservation, txid: "c".repeat(64) } };
  await assert.rejects(Effect.runPromise(registry.commitmentStatus(batch)), /transaction differs/);
  response = { ...binding, revision: 0, observation: null, acknowledged: true };
  assert.equal((await Effect.runPromise(registry.commitmentStatus(batch))).revision, 0);

  response = validReceipt;
  assert.equal((await Effect.runPromise(registry.reportCommitment(batch, 0, facts))).revision, 1);
  assert.equal(reportRequests, 1);
  await assert.rejects(Effect.runPromise(registry.reportCommitment(batch, 0, { ...facts, txid: "c".repeat(64) })), /transaction differs/);
  assert.equal(reportRequests, 1);
  const invalid = [
    { entry: "2".repeat(32) }, { root: "c".repeat(64) }, { oids: ["o2", "o1"] }, { delegate: "e".repeat(64) + ":0" }, { revision: 0 }, { revision: 2 },
    { observation: { ...validObservation, txid: "bad" } },
    { observation: { ...validObservation, tipHash: "bad" } },
    { observation: { ...validObservation, tipHeight: true } },
    { observation: { ...validObservation, minedHeight: 201 } },
    { observation: { ...validObservation, minedHeight: -1 } },
    { observation: { ...validObservation, rootHeight: 201 } },
    { observation: { ...validObservation, rootHeight: 50.5 } },
    { observation: { ...validObservation, anchorHeight: 201 } },
    { observation: { ...validObservation, anchorHeight: "194" } },
    { observation: { ...validObservation, phase: "mined" } },
    { observation: { ...validObservation, depth: 149 } },
    { observation: { ...validObservation, covered: false } },
    { observation: { ...validObservation, tipHash: "c".repeat(64) } },
    { observation: { ...validObservation, txid: "c".repeat(64) } },
  ];
  for (const change of invalid) {
    response = { ...validReceipt, ...change };
    await assert.rejects(Effect.runPromise(registry.reportCommitment(batch, 0, facts)), /commitment|invalid|differs/);
  }

  const f = commitmentFixture(t); f.node.tip = 200;
  await use(f, store => Effect.gen(function* () {
    yield* f.prepare(store); const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, listener.url), k = kernel(f.root, proxy.url);
      const chain: CommitmentChainPorts = {
        coreTip: () => Effect.succeed({ height: 200, hash: facts.tipHash }), spacedTip: () => Effect.succeed({ hash: facts.tipHash }),
        transactionPosition: () => Effect.succeed({ height: 50, depth: 150 }), commitmentRoot: () => Effect.succeed({ root: armed.root, height: 50 }),
        newestRootAnchor: () => Effect.succeed(194),
      };
      seed(k, facts.txid);
      proxy.control.commitmentResponse = JSON.stringify({ ...validReceipt, observation: { ...validObservation, phase: "broadcast" } });
      await assert.rejects(using(subject(k, chain), controller => controller.watch("b1")), /inconsistent commitment phase/);
      const intent = observationIntents(k).at(-1), report = proxy.control.commitmentPayloads.at(-1) as Record<string, unknown>;
      assert.ok(intent); assert.equal(intent.expected_revision, report.expectedRevision); assert.deepEqual(intent.observation, report.observation);
      const row = local(k.database); assert.equal(row.state, "broadcast"); assert.equal(row.mined_height, null);
      assert.equal((await using(subject(k, chain), controller => controller.alerts())).length, 0);
    });
  }));
});

test("L1: below-final or absent commitment withdraws readiness, alerts and forbids cancellation and publication", async (t) => {
  for (const height of [61, null] as const) {
    await sale(t, async w => {
      await w.prepare();
      await w.confirm("issue");
      await w.confirm("certify");
      await w.step("publish-only");
      assert.equal(publications(w), 1);

      w.facts.height = w.facts.rootHeight = height;
      const watched = await w.cli(["watch", "b1"]);
      assert.equal(watched.state, height === null ? "broadcast" : "mined");
      assert((watched.alerts as { kind: string }[]).some(a => a.kind === "finality_lost"));

      for (const token of w.tokens) {
        assert.equal((await Effect.runPromise(w.store.order(token))).status, "issuing");
        await assert.rejects(Effect.runPromise(w.store.cancel(token)), /issuing/);
      }
      const pub = await w.confirm("publish");
      assert.equal(publications(w), 1);
      assert((pub.results as { called: boolean }[]).every(r => r.called === false));
      await assert.rejects(w.cli(["fulfill", "b1", "o1", "--confirm", "o1"]), /not acknowledged, final and covered/);
    });
  }
});

test("L2: regained finality and fresh certificate verification resume publication and delivery", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    await w.confirm("issue");
    await w.confirm("certify");
    w.facts.height = w.facts.rootHeight = 61;
    assert.equal((await w.cli(["watch", "b1"])).state, "mined");

    w.facts.height = w.facts.rootHeight = 50;
    const cert = await w.confirm("certify");
    assert.equal(cert.state, "final");
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "ready");
    await w.confirm("publish");
    for (const oid of ["o1", "o2"]) {
      assert.equal((await w.cli(["fulfill", "b1", oid, "--confirm", oid])).delivery.confirmed, true);
    }
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "fulfilled");
    assert.equal(sends(w), 1);
  });
});

test("L3: delivery confirmation refuses an enrolled but unpublished member", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    await w.confirm("issue");
    await w.confirm("certify");
    await w.step("enroll");
    const out = await w.cli(["fulfill", "b1", "o1", "--confirm", "o1"]);
    assert.equal(out.delivery.confirmed, false);
    assert.match(String(out.delivery.why), /not published/);
    assert.equal(publications(w), 0);
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "ready");
  });
});

test("L4: fulfilled delivery and reserve survive settled supersession with a durable operator incident", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    await w.confirm("issue");
    await w.confirm("certify");
    await w.confirm("publish");
    for (const oid of ["o1", "o2"]) {
      assert.equal((await w.cli(["fulfill", "b1", oid, "--confirm", oid])).delivery.confirmed, true);
    }
    w.facts.height = w.facts.rootHeight = null;
    const out = await w.step("supersede");
    assert.equal(out.batch.state, "superseded");
    const order = await Effect.runPromise(w.store.order(w.tokens[0]!));
    assert.equal(order.status, "fulfilled");
    assert.equal(order.recovery_incident?.open, true);
    assert.equal(order.refunded_sats, 0);
    assert.equal((await Effect.runPromise(w.store.inspectionOrder("o1"))).price_reserve, 10_000);
    const opStatus = await Effect.runPromise(w.store.operatorStatus());
    assert(opStatus.alerts.some(a => a.order === "o1" && a.kind === "recovery_incident"));
  });
});

test("L5: stale fulfilled certificate stays unavailable until reverified and incident resolution changes no money or status", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    await w.confirm("issue");
    await w.confirm("certify");
    await w.confirm("publish");
    for (const oid of ["o1", "o2"]) {
      assert.equal((await w.cli(["fulfill", "b1", oid, "--confirm", oid])).delivery.confirmed, true);
    }
    w.facts.height = w.facts.rootHeight = null;
    await w.step("supersede");
    const before = await Effect.runPromise(w.store.order(w.tokens[0]!));
    assert.equal(before.certificate_available, false);
    await assert.rejects(Effect.runPromise(w.store.certificate(w.tokens[0]!)), /unavailable/);
    assert.equal(before.recovery_incident?.open, true);

    const opStatus = await Effect.runPromise(w.store.operatorStatus());
    const openIncident = opStatus.recovery_incidents.find(i => i.oid === "o1" && i.resolution === null);
    assert(openIncident);
    await Effect.runPromise(w.store.registry.deliveries.resolve({
      incident: openIncident.id,
      resolution: "operator reviewed preserved delivery",
    }));
    const after = await Effect.runPromise(w.store.order(w.tokens[0]!));
    assert.equal(after.recovery_incident?.open, false);
    for (const key of ["status", "refunded_sats", "reserved_refund_sats", "refund_exposure_sats"] as const) {
      assert.equal(after[key], before[key]);
    }
    assert.equal((await Effect.runPromise(w.store.inspectionOrder("o1"))).price_reserve, 10_000);
    assert.equal(after.certificate_available, false);
  });
});

test("L7: evicted commitment rebroadcasts only identical journaled bytes after live journal confirmation", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    await w.confirm("issue");
    await w.confirm("certify");
    const issuedBatch = w.batch();
    assert(issuedBatch.raw);

    w.facts.height = w.facts.rootHeight = null;
    assert.equal((await w.cli(["watch", "b1"])).state, "broadcast");

    const downMarker = join(w.config.controller.journalDirectory, "controller.down");
    writeFileSync(downMarker, "");
    await assert.rejects(w.step("rebroadcast"), /journal unavailable|acknowledged/);
    const rawLog = join(w.f.root, "raw-sends.log");
    assert.equal(existsSync(rawLog), false);

    rmSync(downMarker);
    const rebroadcasted = await w.step("rebroadcast");
    assert.equal(rebroadcasted.txid, issuedBatch.txid);
    assert.deepEqual(readFileSync(rawLog, "utf8").trim().split("\n"), [issuedBatch.raw]);
    assert.equal(sends(w), 1);

    w.facts.height = w.facts.rootHeight = 50;
    const certified = await w.confirm("certify");
    assert.equal(certified.state, "final");
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "ready");
  });
});

test("L8: an evicted uncertain send without captured bytes pauses recovery once and keeps cancellation locked", async (t) => {
  await sale(t, async w => {
    await w.prepare();
    w.native.control.loseAfter = "/spaces/%40space/broadcast";
    assert.equal((await w.confirm("issue")).state, "broadcast_uncertain");
    assert.equal(w.batch().txid, null);

    await assert.rejects(w.step("rebroadcast"), /no journaled commitment bytes/);
    assert.equal(w.batch().recovery_paused, 1);
    const alertsFirst = await w.step("alerts") as { kind: string }[];
    assert.equal(alertsFirst.filter(a => a.kind === "recovery_paused").length, 1);

    await assert.rejects(w.step("rebroadcast"), /no journaled commitment bytes/);
    const alertsSecond = await w.step("alerts") as { kind: string }[];
    assert.equal(alertsSecond.filter(a => a.kind === "recovery_paused").length, 1);
    assert.equal(sends(w), 1);
    assert.equal(existsSync(join(w.f.root, "raw-sends.log")), false);
    await assert.rejects(Effect.runPromise(w.store.cancel(w.tokens[0]!)), /issuing/);
  });
});
