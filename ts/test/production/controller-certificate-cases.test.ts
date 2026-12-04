import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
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
import type { CertificatePorts, CertificateVerifierResult, CommitmentChainPorts, CommitmentObservationFacts, ControllerPorts } from "../../src/controller/ports.ts";
import { ControllerError } from "../../src/controller/errors.ts";
import { BatchDatabase } from "../../src/controller/database.ts";
import { kernelHttpPorts } from "../../src/controller/kernel-adapters.ts";
import { startLiveAdapter } from "../../regtest/live-adapter.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import { runnerRaw } from "./controller-runner-fixture.ts";

type Fixture = ReturnType<typeof certificateFixture>;
interface World {
  readonly f: Fixture; readonly store: SalesStore; readonly tokens: string[];
  readonly proxy: Awaited<ReturnType<typeof faultProxy>>; readonly kernel: Kernel;
  readonly ports: ControllerPorts;
  readonly setFacts: (facts: CommitmentObservationFacts) => void;
  readonly messages: Record<string, Buffer>; readonly verifierCalls: { message: Buffer; anchors: unknown }[];
  readonly verifierOverride: { current: CertificateVerifierResult | null };
  readonly certificateRoot: { current: { root: string; height: number } | null };
  readonly chainReads: { core: number }; readonly changeDuringVerify: { current: boolean };
}
function frames(k: Kernel) {
  return readFileSync(join(k.directory, "controller.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}
function certificateEvents(k: Kernel) {
  return frames(k).filter(frame => frame.kind === "certificate_verification");
}
function certificateFailures(k: Kernel) {
  const db = new BatchDatabase(k.database), rows = db.alerts().filter(row => row.kind === "certificate_failed"); db.close(); return rows;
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
      const initial: CommitmentObservationFacts = { txid: "a".repeat(64), tipHeight: 210, tipHash: f.chain.hash,
        minedHeight: 50, rootHeight: 50, anchorHeight: 210 };
      let facts = structuredClone(initial);
      const chainReads = { core: 0 }, chain: CommitmentChainPorts = {
        coreTip: () => Effect.sync(() => { chainReads.core++; return { height: facts.tipHeight, hash: facts.tipHash }; }),
        spacedTip: () => Effect.sync(() => ({ hash: facts.tipHash })),
        transactionPosition: () => Effect.sync(() => ({ height: facts.minedHeight!, depth: facts.tipHeight - facts.minedHeight! })),
        commitmentRoot: () => Effect.sync(() => ({ root: armed.root, height: facts.rootHeight! })),
        newestRootAnchor: () => Effect.sync(() => facts.anchorHeight),
      };
      const messages = { "n0@space": Buffer.from("mock verified certificate n0"), "n1@space": Buffer.from("mock verified certificate n1") };
      const recipients = { "n0@space": script, "n1@space": "5120" + "2".padStart(64, "0") };
      const verifierCalls: World["verifierCalls"] = [], verifierOverride = { current: null as CertificateVerifierResult | null };
      const certificateRoot = { current: null as { root: string; height: number } | null };
      const changeDuringVerify = { current: false }, anchors = [{ block: { height: 210 } }];
      const certificates: CertificatePorts = {
        anchors: () => Effect.succeed(structuredClone(anchors)),
        message: handle => Effect.gen(function* () {
          const message = messages[handle as keyof typeof messages];
          if (!message) return yield* Effect.fail(new ControllerError({ code: "invalid", message: `unknown certificate handle ${handle}` }));
          return new Uint8Array(message);
        }),
        verify: (message, suppliedAnchors) => Effect.sync(() => {
          verifierCalls.push({ message: Buffer.from(message), anchors: structuredClone(suppliedAnchors) });
          if (changeDuringVerify.current) {
            changeDuringVerify.current = false;
            facts = { ...facts, tipHeight: 211, tipHash: "c".repeat(64), anchorHeight: 211 };
          }
          if (verifierOverride.current) return verifierOverride.current;
          const raw = Buffer.from(message), entry = Object.entries(messages).find(([, bytes]) => bytes.equals(raw));
          if (!entry) return { exitCode: 1, verified: false, zones: [] };
          const [handle] = entry;
          return { exitCode: 0, verified: true, zones: [
            { handle, script_pubkey: recipients[handle as keyof typeof recipients], sovereignty: "sovereign" },
            { handle: "@space", commitment_root: certificateRoot.current?.root ?? armed.root,
              commitment_height: certificateRoot.current?.height ?? 50 },
          ] };
        }),
      };
      const ports: ControllerPorts = { ...k.ports, capture: () => Effect.succeed(null), commitment: chain, certificates };
      seed(k, initial.txid);
      await run({
        f, store, tokens, proxy, kernel: k, ports, setFacts: next => { facts = next; }, messages,
        verifierCalls, verifierOverride, certificateRoot, chainReads, changeDuringVerify,
      });
    });
  }));
}

test("A36: TypeScript verified bytes and current observation are journaled before the callback", async (t) => {
  await world(t, async w => {
    const encoded = new Map<string, Buffer>();
    w.proxy.control.beforeCertificate = payload => {
      const body = payload as Record<string, unknown>, intent = certificateEvents(w.kernel).at(-1);
      assert.ok(intent); assert.equal(intent.oid, body.oid); assert.equal(intent.entry_key, body.entry);
      assert.equal(intent.revision, body.revision); assert.equal(intent.root, body.certificateRoot);
      assert.equal(intent.height, body.certificateHeight);
      const bytes = Buffer.from(String(body.message_b64), "base64");
      encoded.set(String(body.oid), bytes);
      assert.equal(intent.digest, createHash("sha256").update(bytes).digest("hex"));
      assert.equal(intent.length, bytes.length); assert(!("message" in intent)); assert(!("message_b64" in intent));
      assert.equal(bytes.toString("base64"), body.message_b64);
    };
    const result = await using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1"));
    assert.deepEqual(result, {
      o1: { handle: "n0@space", ok: true, stored: true },
      o2: { handle: "n1@space", ok: true, stored: true },
    });
    assert.equal(w.proxy.control.certificates, 2); assert.equal(w.verifierCalls.length, 2);
    assert.equal(w.chainReads.core, 6);
    assert.deepEqual(w.verifierCalls.map(call => call.message), [w.messages["n0@space"]!, w.messages["n1@space"]!]);
    assert.deepEqual(encoded.get("o1")!, w.messages["n0@space"]!); assert.deepEqual(encoded.get("o2")!, w.messages["n1@space"]!);
    for (const token of w.tokens) {
      const order = await Effect.runPromise(w.store.order(token));
      assert.equal(order.status, "ready"); assert.equal(order.certificate_available, true);
    }
    assert.equal(await using({ ...w.kernel, ports: w.ports }, controller => controller.certificateStatus("b1")), "verified");
    w.f.journal.down = true;
    assert.equal(await using({ ...w.kernel, ports: w.ports }, controller => controller.certificateStatus("b1")), "observation_unconfirmed");
    w.f.journal.down = false;
    const journalChecks = w.proxy.control.journalChecks;
    w.proxy.control.journalResponse = JSON.stringify({ acknowledged: false, status: "ready", certificateValid: true, certificateRevision: 2, commitmentRevision: 2, certificateAcknowledged: false });
    assert.equal(await using({ ...w.kernel, ports: w.ports }, controller => controller.certificateStatus("b1")), "awaiting_certificate_verification");
    assert(w.proxy.control.journalChecks > journalChecks);
    w.proxy.control.journalResponse = null;
    w.proxy.control.beforePath = "/operator/orders/o1/journal";
    await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.certificateStatus("b1")), /failed|terminated|unavailable/);
    assert.equal(await using({ ...w.kernel, ports: w.ports }, controller => controller.certificateStatus("b1")), "verified");
    const events = certificateEvents(w.kernel); assert.equal(events.length, 2);
    assert.deepEqual(events.map(event => [event.oid, event.revision, event.root, event.height]), [
      ["o1", 2, armed.root, 50], ["o2", 2, armed.root, 50],
    ]);
    const journalText = readFileSync(join(w.kernel.directory, "controller.jsonl"), "utf8");
    assert(!journalText.includes(w.messages["n0@space"]!.toString("base64")));
    assert(!journalText.includes(w.messages["n1@space"]!.toString("base64")));

    const memberZone = { handle: "n0@space", script_pubkey: script, sovereignty: "sovereign" };
    const spaceZone = { handle: "@space", commitment_root: armed.root, commitment_height: 50 };
    const good: CertificateVerifierResult = { exitCode: 0, verified: true, zones: [memberZone, spaceZone] };
    const invalid: CertificateVerifierResult[] = [
      { ...good, exitCode: 1 }, { ...good, verified: 1 },
      { ...good, zones: [{ ...memberZone, handle: "n9@space" }, spaceZone] },
      { ...good, zones: [{ ...memberZone, script_pubkey: "5120" + "3".padStart(64, "0") }, spaceZone] },
      { ...good, zones: [{ ...memberZone, sovereignty: "dependent" }, spaceZone] },
      { ...good, zones: [memberZone, { ...spaceZone, commitment_root: "c".repeat(64) }] },
      { ...good, zones: [memberZone, { ...spaceZone, commitment_height: 51 }] },
    ];
    for (const answer of invalid) {
      w.verifierOverride.current = answer;
      await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1")),
        /certificate verification failed|later certificate roots/);
      assert.equal(w.proxy.control.certificates, 2); assert.equal(certificateEvents(w.kernel).length, 2);
    }
    const dependentMember = { ...memberZone, sovereignty: "dependent" }, laterSpace = { ...spaceZone, commitment_height: 51 };
    const ambiguous = [
      [memberZone, dependentMember, spaceZone], [dependentMember, memberZone, spaceZone],
      [memberZone, spaceZone, laterSpace], [memberZone, laterSpace, spaceZone],
    ];
    for (const zones of ambiguous) {
      w.verifierOverride.current = { exitCode: 0, verified: true, zones };
      await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1")),
        /certificate verification failed/);
      assert.equal(w.proxy.control.certificates, 2); assert.equal(certificateEvents(w.kernel).length, 2);
    }
    w.verifierOverride.current = null;
  });
});


test("A19: TypeScript certification accepts a later final covered root and waits for immature coverage", async (t) => {
  const laterRoot = "c".repeat(64), earlierRoot = "d".repeat(64);
  const portsWithRoot = (w: World, root: string, height: number | null): ControllerPorts => ({
    ...w.ports,
    commitment: {
      ...w.ports.commitment!,
      commitmentRoot: (space, queried) => {
        if (queried === root) return Effect.succeed(height === null ? null : { root, height });
        return w.ports.commitment!.commitmentRoot(space, queried);
      },
    },
  });

  await world(t, async w => {
    w.certificateRoot.current = { root: laterRoot, height: 60 };
    const result = await using({ ...w.kernel, ports: portsWithRoot(w, laterRoot, 60) }, controller => controller.verifyCertificates("b1"));
    assert.deepEqual(result, {
      o1: { handle: "n0@space", ok: true, stored: true },
      o2: { handle: "n1@space", ok: true, stored: true },
    });
    assert.equal(w.proxy.control.certificates, 2);
    assert.deepEqual(certificateEvents(w.kernel).map(event => [event.root, event.height]), [[laterRoot, 60], [laterRoot, 60]]);
  });

  for (const waitingCase of [
    { height: 61, tipHeight: 210, anchorHeight: 210, successTip: 211, successAnchor: 211 },
    { height: 60, tipHeight: 210, anchorHeight: 203, successTip: 210, successAnchor: 204 },
  ]) {
    await world(t, async w => {
      w.certificateRoot.current = { root: laterRoot, height: waitingCase.height };
      w.setFacts({ txid: "a".repeat(64), tipHeight: waitingCase.tipHeight, tipHash: w.f.chain.hash,
        minedHeight: 50, rootHeight: 50, anchorHeight: waitingCase.anchorHeight });
      const ports = portsWithRoot(w, laterRoot, waitingCase.height);
      await assert.rejects(using({ ...w.kernel, ports }, controller => controller.verifyCertificates("b1")),
        /certificate root is not final and covered/);
      assert.equal(w.proxy.control.certificates, 0); assert.equal(certificateEvents(w.kernel).length, 0); assert.equal(certificateFailures(w.kernel).length, 0);
      w.f.node.tip = waitingCase.successTip;
      w.setFacts({ txid: "a".repeat(64), tipHeight: waitingCase.successTip, tipHash: "b".repeat(64),
        minedHeight: 50, rootHeight: 50, anchorHeight: waitingCase.successAnchor });
      const result = await using({ ...w.kernel, ports }, controller => controller.verifyCertificates("b1"));
      assert.equal(result.o1?.stored, true); assert.equal(result.o2?.stored, true);
    });
  }

  await world(t, async w => {
    w.certificateRoot.current = { root: laterRoot, height: 61 };
    w.verifierOverride.current = { exitCode: 0, verified: true, zones: [
      { handle: "n0@space", script_pubkey: script, sovereignty: "dependent" },
      { handle: "@space", commitment_root: laterRoot, commitment_height: 61 },
    ] };
    await assert.rejects(using({ ...w.kernel, ports: portsWithRoot(w, laterRoot, 61) }, controller => controller.verifyCertificates("b1")),
      /certificate verification failed/);
    assert.equal(w.proxy.control.certificates, 0); assert.equal(certificateEvents(w.kernel).length, 0);
    assert.equal(certificateFailures(w.kernel).length,1);assert.equal(String(certificateFailures(w.kernel)[0]!.detail).startsWith("n0@space:"),true);
    const reopened = new BatchDatabase(w.kernel.database); assert.equal(reopened.alerts().filter(row => row.kind === "certificate_failed").length, 1); reopened.close();
  });

  await world(t, async w => {
    const invalid = [
      { root: laterRoot, height: 60, chainHeight: null },
      { root: laterRoot, height: 61, chainHeight: 60 },
      { root: earlierRoot, height: 40, chainHeight: 40 },
      { root: armed.root, height: 51, chainHeight: 50 },
    ];
    for (const row of invalid) {
      w.certificateRoot.current = { root: row.root, height: row.height };
      const ports = row.root === armed.root ? w.ports : portsWithRoot(w, row.root, row.chainHeight);
      await assert.rejects(using({ ...w.kernel, ports }, controller => controller.verifyCertificates("b1")),
        /certificate verification failed/);
      assert.equal(w.proxy.control.certificates, 0); assert.equal(certificateEvents(w.kernel).length, 0);
    }
    assert.equal(certificateFailures(w.kernel).length, 1);
    const firstDetail = String(certificateFailures(w.kernel)[0]!.detail);
    w.verifierOverride.current = { exitCode: 1, verified: false } as CertificateVerifierResult;
    await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1")), /certificate verification failed/);
    assert.equal(certificateFailures(w.kernel).length, 1);
    w.messages["n0@space"] = Buffer.from("distinct invalid certificate");
    await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1")), /certificate verification failed/);
    const failures = certificateFailures(w.kernel);
    assert.equal(failures.length, 2); assert.notEqual(failures[1]!.detail, firstDetail);
    assert.equal(w.proxy.control.certificates, 0);
  });

  await world(t, async w => {
    let verdict: unknown = { exitCode: 2, verified: false, error: "invalid certificate" };
    const server = createServer((request, responseWriter) => {
      if (request.method === "POST" && request.url === "/certificates/verify") {
        responseWriter.writeHead(200, { "Content-Type": "application/json" }); responseWriter.end(JSON.stringify(verdict)); return;
      }
      responseWriter.writeHead(404, { "Content-Type": "application/json" }); responseWriter.end("{}");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const address = server.address(); assert(address && typeof address !== "string");
    const httpCertificates = kernelHttpPorts(`http://127.0.0.1:${address.port}`).certificates!;
    const ports: ControllerPorts = { ...w.ports, certificates: { ...w.ports.certificates!, verify: httpCertificates.verify } };
    for (const malformed of [
      { exitCode: 2, verified: false, error: "invalid certificate" },
      { exitCode: 1, verified: false },
    ]) {
      verdict = malformed;
      await assert.rejects(using({ ...w.kernel, ports }, controller => controller.verifyCertificates("b1")), /invalid certificate verifier response|unavailable/);
    }
    assert.equal(certificateFailures(w.kernel).length, 0); assert.equal(w.proxy.control.certificates, 0); assert.equal(certificateEvents(w.kernel).length, 0);
    verdict = { exitCode: 1, verified: false, error: "invalid certificate" };
    const rejected = await using({ ...w.kernel, ports }, controller => controller.verifyCertificates("b1"));
    assert.deepEqual(rejected, {
      o1: { handle: "n0@space", ok: false, stored: false },
      o2: { handle: "n1@space", ok: false, stored: false },
    });
    assert.equal(certificateFailures(w.kernel).length, 2); assert.equal(w.proxy.control.certificates, 0);
  });

  await world(t, async w => {
    const adapterRoot = join(w.f.root, "live-adapter"); mkdirSync(adapterRoot, { recursive: true });
    const verifier = join(adapterRoot, "verifier");
    const writeVerifier = (stdout: string) => writeFileSync(verifier,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(stdout)}, () => process.exit(1));\n`, { mode: 0o700 });
    writeVerifier("unreadable verifier output");
    writeFileSync(join(adapterRoot, "core.cookie"), "user:pass", { mode: 0o600 });
    writeFileSync(join(adapterRoot, "spaced.cookie"), "user:pass", { mode: 0o600 });
    const adapter = await startLiveAdapter({ port: 0, workDirectory: adapterRoot, coreUrl: "http://127.0.0.1:9", coreCookiePath: join(adapterRoot, "core.cookie"),
      spacedUrl: "http://127.0.0.1:9", spacedCookiePath: join(adapterRoot, "spaced.cookie"), subsUrl: "http://127.0.0.1:9", relayUrl: "http://127.0.0.1:9",
      storeRegistryUrl: "http://127.0.0.1:9", storeRegistryToken: "token", verifierPath: verifier, operatorWallet: "operator" });
    t.after(async () => adapter.close());
    const httpCertificates = kernelHttpPorts(adapter.url).certificates!;
    const ports: ControllerPorts = { ...w.ports, certificates: { ...w.ports.certificates!, verify: httpCertificates.verify } };
    await assert.rejects(using({ ...w.kernel, ports }, controller => controller.verifyCertificates("b1")), /unavailable/);
    assert.equal(certificateFailures(w.kernel).length, 0); assert.equal(w.proxy.control.certificates, 0); assert.equal(certificateEvents(w.kernel).length, 0);

    writeVerifier(JSON.stringify({ verified: false, error: "invalid certificate" }));
    const rejected = await using({ ...w.kernel, ports }, controller => controller.verifyCertificates("b1"));
    assert.deepEqual(rejected, {
      o1: { handle: "n0@space", ok: false, stored: false },
      o2: { handle: "n1@space", ok: false, stored: false },
    });
    assert.equal(certificateFailures(w.kernel).length, 2); assert.equal(w.proxy.control.certificates, 0);
    await using({ ...w.kernel, ports }, controller => controller.verifyCertificates("b1"));
    assert.equal(certificateFailures(w.kernel).length, 2);
    w.messages["n0@space"] = Buffer.from("distinct invalid certificate through adapter");
    await using({ ...w.kernel, ports }, controller => controller.verifyCertificates("b1"));
    assert.equal(certificateFailures(w.kernel).length, 3); assert.equal(w.proxy.control.certificates, 0);
  });
});


test("TypeScript certificate status remains awaiting while any member is unverified", async (t) => {
  await world(t, async w => {
    w.proxy.control.beforeCertificate = payload => {
      if ((payload as Record<string, unknown>).oid === "o1")
        w.verifierOverride.current = { exitCode: 1, verified: false, zones: [] };
    };
    await assert.rejects(using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1")), /certificate verification failed/);
    assert.equal(w.proxy.control.certificates, 1); assert.equal(certificateEvents(w.kernel).length, 1);
    const first = await Effect.runPromise(w.store.order(w.tokens[0]!)), second = await Effect.runPromise(w.store.order(w.tokens[1]!));
    assert.equal(first.status, "ready"); assert.equal(first.certificate_available, true);
    assert.equal(second.status, "issuing"); assert.equal(second.certificate_available, false);
    assert.equal(await using({ ...w.kernel, ports: w.ports }, controller => controller.certificateStatus("b1")), "awaiting_certificate_verification");
  });
});


test("TypeScript certificate status withholds verified when finality is lost during member evidence", async (t) => {
  for (const point of ["before", "after"] as const) {
    await world(t, async w => {
      await using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1"));
      assert.equal(await using({ ...w.kernel, ports: w.ports }, controller => controller.certificateStatus("b1")), "verified");
      let invalidated = false;
      const invalidate = async (path: string) => {
        if (path !== "/operator/orders/o2/journal" || invalidated) return;
        invalidated = true;
        await Effect.runPromise(w.store.registry.commitments.observe({ ...armed, expectedRevision: 2, observation: w.f.facts(50, null, 210) }));
      };
      if (point === "before") w.proxy.control.beforeJournal = invalidate; else w.proxy.control.afterJournal = invalidate;
      const status = await using({ ...w.kernel, ports: w.ports }, controller => controller.certificateStatus("b1"));
      assert.notEqual(status, "verified"); assert.equal(invalidated, true);
      for (const token of w.tokens) {
        const order = await Effect.runPromise(w.store.order(token));
        assert.equal(order.status, "issuing"); assert.equal(order.certificate_available, false);
      }
    });
  }
});


test("TypeScript certificate status refreshes certificate checkpoint validity before verified", async (t) => {
  await world(t, async w => {
    await using({ ...w.kernel, ports: w.ports }, controller => controller.verifyCertificates("b1"));
    assert.equal(await using({ ...w.kernel, ports: w.ports }, controller => controller.certificateStatus("b1")), "verified");
    let invalidated = false;
    w.proxy.control.afterJournal = async path => {
      if (path !== "/operator/orders/o2/journal" || invalidated) return;
      invalidated = true;
      w.f.chain.hash = "c".repeat(64);
    };
    const status = await using({ ...w.kernel, ports: w.ports }, controller => controller.certificateStatus("b1"));
    assert.equal(status, "awaiting_certificate_verification"); assert.equal(invalidated, true);
    assert(w.proxy.control.paths.includes("POST /operator/certificates/lookup"));
    assert.equal((await Effect.runPromise(w.store.registry.commitments.current(armed))).revision, 2);
    for (const token of w.tokens) {
      const order = await Effect.runPromise(w.store.order(token));
      assert.equal(order.status, "issuing"); assert.equal(order.certificate_available, false);
    }
  });
});


test("A3: TypeScript attended certify delivers only the verified member and reports the invalid member in either order", async (t) => {
  for (const failure of ["rejected", "wrong-recipient"] as const) for (const invalid of ["n0@space", "n1@space"]) await world(t, async w => {
    writeFileSync(join(w.f.root, failure === "rejected" ? "invalid-certificate-handles" : "wrong-recipient-certificate-handles"), invalid + "\n", { mode: 0o600 });
    const emptyPath = join(w.f.root, "empty-path"); mkdirSync(emptyPath);
    const token = join(w.f.root, "operator-token"); writeFileSync(token, credential, { mode: 0o600 });
    const runnerConfig = join(w.f.root, "runner-config.json");
    writeFileSync(runnerConfig, JSON.stringify({ version: 1, space: "space", minimumFeeRateSatVb: 2, maximumFeeRateSatVb: 4 }), { mode: 0o600 });
    const execution = await runnerRaw(w.f.root, "certify", w.proxy.url, token, w.f.config.database, w.f.config.journalDirectory,
      emptyPath, runnerConfig, ["certify", "b1", "--confirm", "b1"]);
    assert.equal(execution.code, 0, execution.stderr);
    const result = JSON.parse(execution.stdout) as { certificate: { members: Record<string, { handle: string; verified: boolean; delivered: boolean }> } | null; sends: number; error: string | null };
    assert.equal(result.error, null); assert.equal(result.sends, 0);
    assert.deepEqual(result.certificate?.members, invalid === "n0@space" ? {
      o1: { handle: "n0@space", verified: false, delivered: false },
      o2: { handle: "n1@space", verified: true, delivered: true },
    } : {
      o1: { handle: "n0@space", verified: true, delivered: true },
      o2: { handle: "n1@space", verified: false, delivered: false },
    });
    assert.equal(w.proxy.control.certificates, 1);
    const delivery = w.proxy.control.certificatePayloads[0] as { oid?: unknown; message_b64?: unknown };
    assert.equal(delivery.oid, invalid === "n0@space" ? "o2" : "o1");
    assert.equal(Buffer.from(String(delivery.message_b64), "base64").toString(), `attended runner certificate ${invalid === "n0@space" ? "n1" : "n0"}`);
    const failures = certificateFailures(w.kernel);
    assert.equal(failures.length, 1); assert.equal(failures[0]!.bid, "b1"); assert.equal(String(failures[0]!.detail).startsWith(invalid), true);
  });
});

test("A39: TypeScript attended certify reports bound delivery without anonymous duplicate delivery", async (t) => {
  await world(t, async w => {
    const emptyPath = join(w.f.root, "empty-path"); mkdirSync(emptyPath);
    const token = join(w.f.root, "operator-token"); writeFileSync(token, credential, { mode: 0o600 });
    const runnerConfig = join(w.f.root, "runner-config.json");
    writeFileSync(runnerConfig, JSON.stringify({ version: 1, space: "space", minimumFeeRateSatVb: 2, maximumFeeRateSatVb: 4 }), { mode: 0o600 });
    const command = ["certify", "b1", "--confirm", "b1"], invoke = async () => {
      const execution = await runnerRaw(w.f.root, "certify", w.proxy.url, token, w.f.config.database, w.f.config.journalDirectory,
        emptyPath, runnerConfig, command);
      assert.equal(execution.code, 0, execution.stderr);
      return JSON.parse(execution.stdout) as { certificate: { bid: string;
        members: Record<string, { handle: string; verified: boolean; delivered: boolean }> } | null; sends: number; error: string | null };
    };
    const first = await invoke(), second = await invoke();
    for (const result of [first, second]) {
      assert.equal(result.error, null); assert.equal(result.sends, 0); assert.equal(result.certificate?.bid, "b1");
      assert.deepEqual(result.certificate.members, {
        o1: { handle: "n0@space", verified: true, delivered: true },
        o2: { handle: "n1@space", verified: true, delivered: true },
      });
    }
    assert.equal(w.proxy.control.certificates, 4);
    assert.deepEqual(w.proxy.control.paths.filter(path => /^POST \/operator\/orders\/o[1-9][0-9]*\/certificate$/.test(path)), []);
    assert.equal(w.proxy.control.paths.filter(path => path === "POST /operator/certificates").length, 4);
    for (const tokenLink of w.tokens) {
      const order = await Effect.runPromise(w.store.order(tokenLink));
      assert.equal(order.status, "ready"); assert.equal(order.certificate_available, true);
    }
  });
});


test("A38: TypeScript certificate callback receipts enforce binding digest length revision and acknowledgment shape", async (t) => {
  const batch = checkpoint({ entry_key: armed.entry, delegate_in: armed.delegate, txid: "a".repeat(64), state: "final", mined_height: 50 });
  const message = Buffer.from("mock verified certificate receipt bytes"), revision = 2, height = 50;
  const valid = { oid: "o1", entry: armed.entry, revision, certificateRoot: armed.root, certificateHeight: height,
    hash: createHash("sha256").update(message).digest("hex"), length: message.length, acknowledged: true };
  let response: unknown = valid; const paths: string[] = [];
  const server = createServer((request, responseWriter) => {
    paths.push(request.url ?? ""); responseWriter.writeHead(200, { "Content-Type": "application/json" });
    responseWriter.end(JSON.stringify(response));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address(); assert(address && typeof address !== "string");
  const registry = new HttpRegistry(`http://127.0.0.1:${address.port}`, Effect.succeed(credential));
  assert.deepEqual(await Effect.runPromise(registry.acceptCertificate(batch, revision, "o1", armed.root, height, message)), valid);
  assert.deepEqual(paths, ["/operator/certificates"]);
  const invalid = [
    { oid: "o2" }, { entry: "2".repeat(32) }, { revision: 3 }, { certificateRoot: "c".repeat(64) },
    { certificateHeight: 51 }, { hash: "b".repeat(64) }, { length: message.length + 1 }, { acknowledged: 1 },
  ];
  for (const [index, change] of invalid.entries()) {
    response = { ...valid, ...change };
    await assert.rejects(Effect.runPromise(registry.acceptCertificate(batch, revision, "o1", armed.root, height, message)),
      /invalid or mismatched certificate receipt/);
    assert.equal(paths.length, index + 2); assert.equal(paths.at(-1), "/operator/certificates");
  }
});

test("A37: TypeScript journal outage changed chain and unconfirmed callback withhold certificate delivery", async (t) => {
  await world(t, async w => {
    const ports = { ...w.kernel, ports: w.ports };
    w.kernel.journal.down = true;
    await assert.rejects(using(ports, controller => controller.verifyCertificates("b1")), /journal|unavailable/);
    w.kernel.journal.down = false;
    assert.equal(w.proxy.control.certificates, 0); assert.equal(w.verifierCalls.length, 0);

    w.kernel.journal.certificateVerificationDown = true;
    await assert.rejects(using(ports, controller => controller.verifyCertificates("b1")), /certificate verification journal/);
    w.kernel.journal.certificateVerificationDown = false;
    assert.equal(w.proxy.control.certificates, 0); assert.equal(w.verifierCalls.length, 1); assert.equal(certificateEvents(w.kernel).length, 0);

    w.changeDuringVerify.current = true;
    await assert.rejects(using(ports, controller => controller.verifyCertificates("b1")), /chain changed/);
    assert.equal(w.proxy.control.certificates, 0); assert.equal(w.verifierCalls.length, 2); assert.equal(certificateEvents(w.kernel).length, 0);

    w.setFacts({ txid: "a".repeat(64), tipHeight: 210, tipHash: w.f.chain.hash, minedHeight: 50, rootHeight: 50, anchorHeight: 210 });
    const append = w.f.journal.append.bind(w.f.journal);
    w.f.journal.append = value => { if (value.changes.some(change => change.kind === "certificate")) w.f.journal.down = true; return append(value); };
    await assert.rejects(using(ports, controller => controller.verifyCertificates("b1")), /not acknowledged/);
    assert.equal(w.proxy.control.certificates, 1); assert.equal(certificateEvents(w.kernel).length, 1);
    const order = await Effect.runPromise(w.store.order(w.tokens[0]!));
    assert.equal(order.status, "issuing"); assert.equal(order.certificate_available, false);
    w.f.journal.append = append; w.f.journal.down = false;
  });
});
