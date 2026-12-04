import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import type { SalesStore } from "../../src/application/store.ts";
import { use, script } from "./application-fixture.ts";
import { certificateFixture } from "./certificate-fixture.ts";
import { armed } from "./commitment-fixture.ts";
import { credential, faultProxy } from "./entry-http-common.ts";
import { checkpoint, kernel, local, put, using, type Kernel } from "./controller-port-fixture.ts";
import type { CertificatePorts, CommitmentChainPorts, CommitmentObservationFacts, ControllerPorts } from "../../src/controller/ports.ts";
import { ControllerError } from "../../src/controller/errors.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";

type Fixture = ReturnType<typeof certificateFixture>;
interface World {
  readonly f: Fixture; readonly store: SalesStore; readonly tokens: string[];
  readonly proxy: Awaited<ReturnType<typeof faultProxy>>; readonly kernel: Kernel; readonly ports: ControllerPorts;
  readonly relayCalls: string[]; readonly publicationCalls: { space: string; labels: string[] }[];
  readonly publicationStatusCalls: string[]; readonly publicationStatuses: Record<string, string | null>;
  readonly publicationStatusFailures: Set<string>;
}
function frames(k: Kernel) {
  return readFileSync(join(k.directory, "controller.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}
function publicationRow(k: Kernel, oid: string) {
  for (const frame of frames(k).filter(frame => frame.kind === "publication").reverse()) {
    const row = (frame.handles as Record<string, unknown>[]).find(value => value.oid === oid);
    if (row) return row;
  }
  return undefined;
}
function seedPublication(k: Kernel) {
  k.journal.appendEvent("publication", { bid: "b1", handles: [
    { oid: "o1", handle: "n0@space", state: "published", publish_status: "final" },
    { oid: "o2", handle: "n1@space", state: "outstanding", publish_status: null },
  ] });
}
function seedOutstandingPublication(k: Kernel) {
  k.journal.appendEvent("publication", { bid: "b1", handles: [
    { oid: "o1", handle: "n0@space", state: "outstanding", publish_status: null },
    { oid: "o2", handle: "n1@space", state: "outstanding", publish_status: null },
  ] });
}
function seed(k: Kernel, txid: string) {
  const row = { ...local(k.database), state: "broadcast" as const, entry_key: armed.entry, txid,
    delegate_in: armed.delegate, intent: 1, attempted: 1, mined_height: null };
  put(k.database, row); k.journal.append(row); return row;
}
async function world(t: TestContext, run: (w: World) => Promise<void>) {
  const f = certificateFixture(t);
  await use(f, store => Effect.gen(function* () {
    const tokens = yield* f.prepare(store);
    const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, listener.url), k = kernel(f.root, proxy.url);
      const facts: CommitmentObservationFacts = { txid: "a".repeat(64), tipHeight: 210, tipHash: f.chain.hash,
        minedHeight: 50, rootHeight: 50, anchorHeight: 210 };
      const chain: CommitmentChainPorts = {
        coreTip: () => Effect.succeed({ height: facts.tipHeight, hash: facts.tipHash }),
        spacedTip: () => Effect.succeed({ hash: facts.tipHash }),
        transactionPosition: () => Effect.succeed({ height: facts.minedHeight!, depth: facts.tipHeight - facts.minedHeight! }),
        commitmentRoot: () => Effect.succeed({ root: armed.root, height: facts.rootHeight! }),
        newestRootAnchor: () => Effect.succeed(facts.anchorHeight),
      };
      const messages = { "n0@space": Buffer.from("fulfillment certificate n0"), "n1@space": Buffer.from("fulfillment certificate n1") };
      const recipients = { "n0@space": script, "n1@space": "5120" + "2".padStart(64, "0") };
      const certificates: CertificatePorts = {
        anchors: () => Effect.succeed([{ block: { height: 210 } }]),
        message: handle => Effect.gen(function* () {
          const message = messages[handle as keyof typeof messages];
          if (!message) return yield* Effect.fail(new ControllerError({ code: "invalid", message: "unknown certificate handle" }));
          return new Uint8Array(message);
        }),
        verify: message => Effect.sync(() => {
          const raw = Buffer.from(message), entry = Object.entries(messages).find(([, bytes]) => bytes.equals(raw));
          if (!entry) return { exitCode: 1, verified: false, zones: [] };
          const [handle] = entry;
          return { exitCode: 0, verified: true, zones: [
            { handle, script_pubkey: recipients[handle as keyof typeof recipients], sovereignty: "sovereign" },
            { handle: "@space", commitment_root: armed.root, commitment_height: 50 },
          ] };
        }),
      };
      const relayCalls: string[] = [], publicationCalls: { space: string; labels: string[] }[] = [], publicationStatusCalls: string[] = [], publicationStatusFailures = new Set<string>();
      const publicationStatuses: Record<string, string | null> = { n0: "final", n1: "final" };
      const ports: ControllerPorts = { ...k.ports, capture: () => Effect.succeed(null), commitment: chain, certificates,
        fulfillment: { lookup: handle => Effect.sync(() => {
          relayCalls.push(handle);
          return { exitCode: 0, verified: true, proofHash: "e".repeat(64), zones: [
            { handle, script_pubkey: recipients[handle as keyof typeof recipients], sovereignty: "sovereign" },
            { handle: "@space", commitment_root: armed.root, commitment_height: 50 },
          ] };
        }) },
        publication: {
          publish: (space, labels) => Effect.sync(() => { publicationCalls.push({ space, labels: [...labels] }); }),
          status: (_space, label) => Effect.gen(function* () { publicationStatusCalls.push(label); if (publicationStatusFailures.has(label)) return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "simulated publication status outage" })); return { publish_status: publicationStatuses[label] ?? null }; }),
        } };
      seed(k, facts.txid);
      await run({ f, store, tokens, proxy, kernel: k, ports, relayCalls, publicationCalls, publicationStatusCalls, publicationStatuses, publicationStatusFailures });
    });
  }));
}

test("A40: TypeScript unpublished and published members bound delivery intent before fulfillment", async (t) => {
  await world(t, async w => {
    await using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1"));
    for (const token of w.tokens) assert.equal((await Effect.runPromise(w.store.order(token))).status, "ready");
    seedPublication(w.kernel);

    const pathsBefore = w.proxy.control.paths.length, relayBefore = w.relayCalls.length;
    const unpublished = await using({ ...w.kernel, ports: w.ports }, controller => controller.confirmFulfillment("b1", "o2"));
    assert.deepEqual(unpublished, { confirmed: false, why: "not published" });
    const unpublishedPaths = w.proxy.control.paths.slice(pathsBefore);
    assert.equal(w.relayCalls.length, relayBefore);
    assert.equal(unpublishedPaths.filter(path => path.includes("/operator/deliveries/lookup")).length, 0);
    assert.equal(unpublishedPaths.filter(path => path.includes("/operator/fulfillments")).length, 0);

    let inspected = 0;
    w.proxy.control.beforeFulfillment = payload => {
      inspected++;
      const journal = frames(w.kernel), body = payload as Record<string, unknown>, intent = journal.filter(frame => frame.kind === "verified_delivery").at(-1),
        publication = journal.filter(frame => frame.kind === "publication").at(-1);
      assert.ok(intent); assert.ok(publication); assert.ok(Number(publication.seq) < Number(intent.seq));
      const published = (publication.handles as Record<string, unknown>[]).find(row => row.oid === body.oid);
      assert.equal(published?.state, "published"); assert.equal(published?.publish_status, "final");
      assert.equal(intent.bid, "b1"); assert.equal(intent.oid, body.oid);
      assert.equal(intent.entry_key, body.entry); assert.equal(intent.revision, body.revision);
      assert.equal(intent.certificate_hash, body.certificateHash); assert.equal(intent.root, body.relayRoot);
      assert.equal(intent.height, body.relayHeight); assert.equal(intent.proof_hash, body.proofHash);
      assert.equal(body.root, armed.root); assert.deepEqual(body.oids, armed.oids); assert.equal(body.delegate, armed.delegate);
    };
    const delivered = await using({ ...w.kernel, ports: w.ports }, controller => controller.confirmFulfillment("b1", "o1"));
    assert.equal(delivered.confirmed, true); assert.equal(delivered.fulfillment?.acknowledged, true);
    assert.equal(inspected, 1); assert.deepEqual(w.relayCalls, ["n0@space"]);
    assert.equal(w.proxy.control.paths.filter(path => path === "POST /operator/deliveries/lookup").length, 1);
    assert.equal(w.proxy.control.paths.filter(path => path === "POST /operator/fulfillments").length, 1);
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "fulfilled");
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[1]!))).status, "ready");
  });
});

test("A41: TypeScript fulfillment journal outage and unacknowledged store acceptance recover without local completion", async (t) => {
  await world(t, async w => {
    await using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1"));
    seedPublication(w.kernel);
    w.kernel.journal.verifiedDeliveryDown = true;
    await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.confirmFulfillment("b1", "o1")),
      /verified delivery journal/);
    w.kernel.journal.verifiedDeliveryDown = false;
    assert.equal(w.proxy.control.fulfillments, 0);
    assert.equal(publicationRow(w.kernel, "o1")?.state, "published");
  });

  await world(t, async w => {
    await using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1"));
    seedPublication(w.kernel);
    w.f.journal.appendFailure = value => value.changes.some(change => change.kind === "fulfillment" && change.key === "o1");
    await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.confirmFulfillment("b1", "o1")),
      /fulfillment not acknowledged/);
    w.f.journal.appendFailure = undefined;
    assert.equal(w.proxy.control.fulfillments, 1);

    const interrupted = await Effect.runPromise(w.store.inspectionOrder("o1"));
    assert.equal(interrupted.status, "fulfilled"); assert.equal(interrupted.journaled_status, "ready"); assert.ok(interrupted.fulfillment);
    assert.equal(publicationRow(w.kernel, "o1")?.state, "published");

    const reports = w.proxy.control.commitments, lookups = w.proxy.control.deliveryLookups,
      relays = w.relayCalls.length, callbacks = w.proxy.control.fulfillments;
    const retried = await using({ ...w.kernel, ports: w.ports,
      config: { database: w.kernel.database, makeJournal: () => new FileControllerJournal(w.kernel.directory) } },
      controller => controller.confirmFulfillment("b1", "o1"));
    assert.equal(retried.confirmed, true); assert.equal(retried.fulfillment?.acknowledged, true);
    assert.equal(w.proxy.control.commitments, reports + 1);
    assert.equal(w.proxy.control.deliveryLookups, lookups + 1);
    assert.equal(w.relayCalls.length, relays + 1);
    assert.equal(w.proxy.control.fulfillments, callbacks + 1);

    const recovered = await Effect.runPromise(w.store.inspectionOrder("o1"));
    assert.deepEqual(recovered.fulfillment, interrupted.fulfillment);
    assert.equal(recovered.journaled_status, "fulfilled");
    assert.equal(publicationRow(w.kernel, "o1")?.state, "delivered");
    assert.equal((await Effect.runPromise(w.store.order(w.tokens[0]!))).status, "fulfilled");
  });
});

test("A42: TypeScript delivery client rejects malformed status and completion without fallback", async (t) => {
  const batch = checkpoint({ entry_key: armed.entry, delegate_in: armed.delegate, txid: "a".repeat(64), state: "final", mined_height: 50 });
  const certificateHash = "c".repeat(64), proofHash = "e".repeat(64), revision = 2;
  const validStatus = { oid: "o1", entry: armed.entry, revision, certificateHash, fulfilled: false, acknowledged: true };
  const validFulfillment = { oid: "o1", entry: armed.entry, fulfilled: true, acknowledged: true };
  let statusResponse: unknown = validStatus, fulfillmentResponse: unknown = validFulfillment;
  const requests: string[] = [];
  const server = createServer((request, responseWriter) => {
    requests.push(`${request.method} ${request.url}`);
    responseWriter.writeHead(200, { "Content-Type": "application/json" });
    responseWriter.end(JSON.stringify(request.url === "/operator/deliveries/lookup" ? statusResponse : fulfillmentResponse));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address(); assert(address && typeof address !== "string");
  const registry = new HttpRegistry(`http://127.0.0.1:${address.port}`, Effect.succeed(credential));

  statusResponse = validStatus;
  assert.deepEqual(await Effect.runPromise(registry.deliveryStatus(batch, "o1")), validStatus);
  assert.deepEqual(requests, ["POST /operator/deliveries/lookup"]);
  statusResponse = { ...validStatus, acknowledged: false };
  assert.equal((await Effect.runPromise(registry.deliveryStatus(batch, "o1"))).acknowledged, false);
  assert.equal(requests.length, 2); assert.equal(requests.at(-1), "POST /operator/deliveries/lookup");

  const invalidStatus = [
    { oid: "o2" }, { entry: "2".repeat(32) }, { revision: true }, { revision: -1 }, { revision: 2.5 }, { revision: 0 },
    { certificateHash: "bad" }, { certificateHash: "c".repeat(63) }, { certificateHash: 7 }, { fulfilled: 0 }, { acknowledged: "false" },
  ];
  for (const change of invalidStatus) {
    statusResponse = { ...validStatus, ...change };
    const before: number = requests.length;
    await assert.rejects(Effect.runPromise(registry.deliveryStatus(batch, "o1")), /invalid or mismatched delivery status/);
    assert.equal(requests.length, before + 1); assert.equal(requests.at(-1), "POST /operator/deliveries/lookup");
  }

  fulfillmentResponse = validFulfillment;
  assert.deepEqual(await Effect.runPromise(registry.fulfillOrder(batch, revision, "o1", certificateHash, armed.root, 50, proofHash)), validFulfillment);
  assert.equal(requests.at(-1), "POST /operator/fulfillments");
  fulfillmentResponse = { ...validFulfillment, acknowledged: false };
  assert.equal((await Effect.runPromise(registry.fulfillOrder(batch, revision, "o1", certificateHash, armed.root, 50, proofHash))).acknowledged, false);
  assert.equal(requests.at(-1), "POST /operator/fulfillments");

  const invalidFulfillment = [
    { oid: "o2" }, { entry: "2".repeat(32) }, { fulfilled: 1 }, { fulfilled: false }, { acknowledged: 0 }, { acknowledged: "true" },
  ];
  for (const change of invalidFulfillment) {
    fulfillmentResponse = { ...validFulfillment, ...change };
    const before: number = requests.length;
    await assert.rejects(Effect.runPromise(registry.fulfillOrder(batch, revision, "o1", certificateHash, armed.root, 50, proofHash)),
      /invalid or mismatched fulfillment acknowledgment/);
    assert.equal(requests.length, before + 1); assert.equal(requests.at(-1), "POST /operator/fulfillments");
  }

  const beforeInvalidInput = requests.length;
  for (const badRevision of [-1, 0, 2.5, true]) {
    await assert.rejects(Effect.runPromise(registry.fulfillOrder(batch, badRevision as number, "o1", certificateHash, armed.root, 50, proofHash)),
      /invalid fulfillment callback/);
  }
  await assert.rejects(Effect.runPromise(registry.fulfillOrder(batch, revision, "o1", "bad", armed.root, 50, proofHash)), /invalid fulfillment callback/);
  await assert.rejects(Effect.runPromise(registry.fulfillOrder(batch, revision, "o1", certificateHash, "bad", 50, proofHash)), /invalid fulfillment callback/);
  await assert.rejects(Effect.runPromise(registry.fulfillOrder(batch, revision, "o1", certificateHash, armed.root, -1, proofHash)), /invalid fulfillment callback/);
  await assert.rejects(Effect.runPromise(registry.fulfillOrder(batch, revision, "o1", certificateHash, armed.root, 50, "bad")), /invalid fulfillment callback/);
  assert.equal(requests.length, beforeInvalidInput);
  assert(requests.every(path => path === "POST /operator/deliveries/lookup" || path === "POST /operator/fulfillments"));
});

test("A43: TypeScript publication rejects invalid chunks and changed chain before external publication", async (t) => {
  await world(t, async w => {
    await using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1"));
    seedOutstandingPublication(w.kernel);
    const empty = await using({ ...w.kernel, ports: w.ports }, controller => controller.publish("b1", []));
    assert.deepEqual(empty, { called: false, why: "empty chunk" });
    for (const chunk of [["o1", "o1"], ["o3"]]) {
      await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.publish("b1", chunk)), /invalid publication members/);
    }
    w.kernel.journal.appendEvent("publication", { bid: "b1", handles: [
      { oid: "o1", handle: "n0@space", state: "outstanding", publish_status: null },
      { oid: "o2", handle: "n1@space", state: "outstanding", publish_status: null },
      { oid: "o999", handle: "n2@space", state: "outstanding", publish_status: null },
    ] });
    const baseRegistry = w.ports.registry;
    const foreignRegistry: typeof baseRegistry = {
      boundEntries: baseRegistry.boundEntries,
      failing: (batch, issuing) => baseRegistry.failing(batch, issuing),
      lookup: batch => baseRegistry.lookup(batch), enter: batch => baseRegistry.enter(batch),
      arm: batch => baseRegistry.arm(batch), close: batch => baseRegistry.close(batch),
      order: (batch, oid) => oid === "o999"
        ? Effect.succeed({ oid, name: "n2@space", recipient_spk: script, status: "ready" })
        : baseRegistry.order(batch, oid),
      commitmentStatus: batch => baseRegistry.commitmentStatus!(batch),
      deliveryStatus: (batch, oid) => oid === "o999"
        ? Effect.gen(function* () {
          const current = yield* baseRegistry.commitmentStatus!(batch);
          return { oid, entry: armed.entry, revision: current.revision, certificateHash: "c".repeat(64), fulfilled: false, acknowledged: true };
        })
        : baseRegistry.deliveryStatus!(batch, oid),
    };
    await assert.rejects(using({ ...w.kernel, ports: { ...w.ports, registry: foreignRegistry } }, controller => controller.publish("b1", ["o999"])),
      /invalid publication members/);
    assert.deepEqual(w.publicationCalls, []); assert.deepEqual(w.publicationStatusCalls, []);

    w.kernel.journal.publicationDown = true;
    await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.publish("b1", ["o1"])), /publication journal/);
    w.kernel.journal.publicationDown = false;
    assert.deepEqual(w.publicationCalls, []); assert.deepEqual(w.publicationStatusCalls, []);

    const published = await using({ ...w.kernel, ports: w.ports }, controller => controller.publish("b1", ["o1"]));
    assert.equal(published.called, true); assert.deepEqual(published.final, ["o1"]);
    assert.deepEqual(w.publicationCalls, [{ space: "@space", labels: ["n0"] }]);
    assert.deepEqual(w.publicationStatusCalls, ["n0"]);
    assert.equal(publicationRow(w.kernel, "o1")?.state, "published");
    assert.equal(publicationRow(w.kernel, "o1")?.publish_status, "final");

    w.publicationStatuses.n1 = "temp";
    const temporary = await using({ ...w.kernel, ports: w.ports }, controller => controller.publish("b1", ["o2"]));
    assert.equal(temporary.called, true); assert.deepEqual(temporary.final, []);
    assert.equal(publicationRow(w.kernel, "o2")?.state, "outstanding");
    assert.equal(publicationRow(w.kernel, "o2")?.publish_status, "temp");

    put(w.kernel.database, { ...local(w.kernel.database), state: "superseded" });
    const callsBefore = w.publicationCalls.length;
    await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.publish("b1", ["o2"])),
      /ordinary bound postsend commitment/);
    assert.equal(w.publicationCalls.length, callsBefore);
  });

  await world(t, async w => {
    await using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1"));
    seedOutstandingPublication(w.kernel);
    const base = w.ports.commitment!;
    let active = false, reads = 0;
    const changed = () => active && reads >= 3;
    const moving = {
      coreTip: () => Effect.gen(function* () {
        if (active) reads++;
        const tip = yield* base.coreTip();
        return changed() ? { height: tip.height + 1, hash: "f".repeat(64) } : tip;
      }),
      spacedTip: () => Effect.gen(function* () {
        const tip = yield* base.spacedTip();
        return { hash: changed() ? "f".repeat(64) : tip.hash };
      }),
      transactionPosition: (txid: string) => Effect.gen(function* () {
        const position = yield* base.transactionPosition(txid);
        return position && changed() ? { height: position.height, depth: position.depth + 1 } : position;
      }),
      commitmentRoot: base.commitmentRoot,
      newestRootAnchor: () => Effect.gen(function* () {
        const anchor = yield* base.newestRootAnchor();
        return anchor !== null && changed() ? anchor + 1 : anchor;
      }),
    };
    active = true;
    await assert.rejects(using({ ...w.kernel, ports: { ...w.ports, commitment: moving } }, controller => controller.publish("b1", ["o1"])),
      /chain changed during publication/);
    assert.deepEqual(w.publicationCalls, []); assert.deepEqual(w.publicationStatusCalls, []);
    assert.equal(publicationRow(w.kernel, "o1")?.state, "outstanding");
  });
});

test("TypeScript publication retry selects incomplete members and preserves confirmed final status", async (t) => {
  await world(t, async w => {
    await using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1"));
    seedOutstandingPublication(w.kernel);
    w.publicationStatusFailures.add("n1");
    await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.publish("b1", ["o1", "o2"])), /publication status outage/);
    assert.deepEqual(w.publicationCalls, [{ space: "@space", labels: ["n0", "n1"] }]);
    assert.equal(publicationRow(w.kernel, "o1")?.state, "published");
    assert.equal(publicationRow(w.kernel, "o2")?.state, "outstanding");
    w.publicationStatusFailures.clear();
    const retried = await using({ ...w.kernel, ports: w.ports,
      config: { database: w.kernel.database, makeJournal: () => new FileControllerJournal(w.kernel.directory) } },
      controller => controller.publish("b1", ["o1", "o2"]));
    assert.equal(retried.called, true);
    assert.deepEqual(w.publicationCalls.at(-1), { space: "@space", labels: ["n1"] });
  });

  await world(t, async w => {
    await using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1"));
    seedOutstandingPublication(w.kernel);
    await using({ ...w.kernel, ports: w.ports }, controller => controller.publish("b1", ["o1"]));
    await using({ ...w.kernel, ports: w.ports }, controller => controller.confirmFulfillment("b1", "o1"));
    assert.equal(publicationRow(w.kernel, "o1")?.state, "delivered");
    const fulfillmentsBeforeRetry = w.proxy.control.fulfillments;
    const completedRetry = await using({ ...w.kernel, ports: w.ports,
      config: { database: w.kernel.database, makeJournal: () => new FileControllerJournal(w.kernel.directory) } },
      controller => controller.confirmFulfillment("b1", "o1"));
    assert.equal(completedRetry.confirmed, true);
    assert.equal(w.proxy.control.fulfillments, fulfillmentsBeforeRetry);
    const before = w.publicationCalls.length;
    await using({ ...w.kernel, ports: w.ports }, controller => controller.publish("b1", ["o1", "o2"]));
    assert.deepEqual(w.publicationCalls.at(-1), { space: "@space", labels: ["n1"] });
    assert.equal(publicationRow(w.kernel, "o1")?.state, "delivered");
    const complete = await using({ ...w.kernel, ports: w.ports }, controller => controller.publish("b1", ["o1", "o2"]));
    assert.equal(complete.called, false);
    assert.equal(w.publicationCalls.length, before + 1);
  });
});


test("TypeScript publication enrollment is journaled, selective and idempotent", async (t) => {
  await world(t, async w => {
    await using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1"));
    const enrolled = await using({ ...w.kernel, ports: w.ports }, controller => controller.enrollPublication("b1"));
    assert.deepEqual(enrolled.added, ["o1", "o2"]);
    assert.deepEqual(enrolled.rows.map(row => [row.oid, row.state]), [["o1", "outstanding"], ["o2", "outstanding"]]);
    assert.equal(publicationRow(w.kernel, "o1")?.handle, "n0@space");
    const repeated = await using({ ...w.kernel, ports: w.ports,
      config: { database: w.kernel.database, makeJournal: () => new FileControllerJournal(w.kernel.directory) } },
      controller => controller.enrollPublication("b1"));
    assert.deepEqual(repeated.added, []);
    assert.deepEqual(repeated.rows.map(row => row.oid), ["o1", "o2"]);
    assert.deepEqual(w.publicationCalls, []);
  });
});
