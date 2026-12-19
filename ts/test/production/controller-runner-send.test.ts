import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { Effect, Fiber } from "effect";
import { serveOperator } from "../../src/application/operator-http.ts";
import { use } from "./application-fixture.ts";
import { entry, paidPair } from "./entry-fixture.ts";
import { credential, faultProxy } from "./entry-http-common.ts";
import { issue, prepared, resume, runner, runnerProver, runnerRaw, seedCheckpoint, seedUnattempted, writeRunnerConfig } from "./controller-runner-fixture.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { BatchDatabase } from "../../src/controller/database.ts";
import { runAttendedController, type AttendedRunnerConfig } from "../../src/controller-runner.ts";
import type { ControllerPorts } from "../../src/controller/ports.ts";
import { ControllerError } from "../../src/controller/errors.ts";
import type { ProverProvider } from "../../src/controller/prover.ts";

const proverJob = "11111111-2222-4333-8444-555555555555", proverCommitment = "c".repeat(64);
async function recordingProver(t: test.TestContext, loseReply: boolean, loseReceipt = false) {
  let submissions = 0, lookups = 0, receiptPulls = 0, missing = false, complete = false, receiptRemoved = false;
  const inputs: Buffer[] = [], receiptBody = Buffer.from("fixture receipt bytes");
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      if (request.method === "POST" && request.url === "/prove") {
        submissions++; inputs.push(Buffer.concat(chunks));
        if (loseReply) { response.socket?.destroy(); return; }
        response.writeHead(202, { "Content-Type": "application/json" }); response.end(JSON.stringify({ job_id: proverJob })); return;
      }
      if (request.method === "GET" && request.url === `/jobs/${proverJob}`) {
        lookups++;
        if (missing || receiptRemoved) { response.writeHead(404); response.end(); return; }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ job_id: proverJob, job_type: "step", status: complete ? "complete" : "processing", error: null })); return;
      }
      if (request.method === "GET" && request.url === `/jobs/${proverJob}/receipt`) {
        receiptPulls++;
        if (missing || receiptRemoved) { response.writeHead(404); response.end(); return; }
        if (!complete) { response.writeHead(400, { "Content-Type": "application/json" }); response.end(JSON.stringify({ error: "Job not complete" })); return; }
        receiptRemoved = true;
        if (loseReceipt) { response.socket?.destroy(); return; }
        response.writeHead(200, { "Content-Type": "application/octet-stream" }); response.end(receiptBody); return;
      }
      response.writeHead(404); response.end();
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  let closed = false;
  const close = () => new Promise<void>(done => {
    if (closed) return done();
    closed = true; server.close(() => done()); server.closeAllConnections();
  });
  t.after(close);
  const address = server.address(); assert(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}`, get submissions() { return submissions; }, get lookups() { return lookups; },
    get receiptPulls() { return receiptPulls; }, inputs, receiptBody,
    complete: () => { complete = true; }, lose: () => { missing = true; }, close };
}
function runnerProofEvents(root: string) {
  const path = join(root, "controller-journal", "runner.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { seq: number; kind: string; job_id?: string; digest?: string; data?: string; chunks?: string[] }) : [];
}
function proofEventKinds(root: string) {
  return runnerProofEvents(root).filter(event => event.kind.startsWith("prover_")).map(event => event.kind);
}
function retainPreparation(root: string, unresolved: boolean) {
  const directory = join(root, "controller-journal"); mkdirSync(directory, { recursive: true });
  const journal = new FileControllerJournal(directory, "runner"), identity = {
    version: 1 as const, bid: "b9", space: "@other", members: ["o9"], digest: "d".repeat(64),
  };
  journal.appendEvent("preparation_pending", { ...identity, phase: "owned" });
  if (unresolved) journal.appendEvent("preparation_effect", { ...identity, operation: "sync", labels: [], phase: "intent", acknowledged: null });
}
function proverFixture(root: string, config: string, endpoint: string) {
  writeFileSync(config, JSON.stringify({ version: 1, space: "space", minimumFeeRateSatVb: 2, maximumFeeRateSatVb: 4,
    prover: { endpoint, billing: { priceSats: 0, fixture: true } } }), { mode: 0o600 });
  const input = join(root, "proof-input.bin"); writeFileSync(input, "fixture proof input", { mode: 0o600 });
  return { input, prove: ["prove", proverCommitment, "step", input, "--confirm", proverCommitment],
    status: ["prover-status", proverCommitment, "step"], receipt: ["prover-receipt", proverCommitment, "step", "--confirm", proverCommitment] };
}
function journalFactoryCalls(root: string) {
  const path = join(root, "journal-factory-calls");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length : 0;
}


function directPorts(provider: ProverProvider): ControllerPorts {
  const unavailable = () => Effect.fail(new ControllerError({ code: "unavailable", message: "unused test port" }));
  return {
    registry: { boundEntries: true, failing: unavailable, lookup: unavailable, enter: unavailable, arm: unavailable, close: unavailable, order: unavailable },
    delegate: () => Effect.succeed("d".repeat(64) + ":0"), height: () => Effect.succeed(10),
    broadcast: unavailable, capture: () => Effect.succeed(null), prover: provider,
  };
}
function directRunner(root: string) {
  const journalDirectory = join(root, "controller-journal"), input = join(root, "proof-input.bin");
  writeFileSync(input, "fixture proof input", { mode: 0o600 });
  const config: AttendedRunnerConfig = { version: 1, space: "space", minimumFeeRateSatVb: 2, maximumFeeRateSatVb: 4,
    prover: { endpoint: "http://127.0.0.1:9/", billing: { priceSats: 0, fixture: true } } };
  return { input, config,
    prove: { operation: "prove", commitment: proverCommitment, kind: "step", inputFile: input } as const,
    receipt: { operation: "prover-receipt", commitment: proverCommitment, kind: "step" } as const,
    controller: { database: join(root, "controller.db"), makeJournal: () => new FileControllerJournal(journalDirectory, "runner"),
      proverLockPath: join(journalDirectory, "prover.lock") } };
}
test("TypeScript attended runner cancellation during receipt lookup prevents a later claim or pull", async (t) => {
  const { f } = prepared(t), direct = directRunner(f.root); seedCheckpoint(f.root);
  let lookupGate = () => {}, lookupStarted = () => {}, holdLookup = false;
  const provider: ProverProvider = {
    submit: async () => proverJob,
    job: async () => {
      lookupStarted(); if (holdLookup) await new Promise<void>(done => { lookupGate = done; });
      return { job_id: proverJob, job_type: "step", status: "complete", error: null };
    },
    receipt: async () => null,
  };
  await Effect.runPromise(runAttendedController(direct.prove, direct.config, direct.controller, directPorts(provider)));
  let sawLookup!: () => void; const started = new Promise<void>(done => { sawLookup = done; }); lookupStarted = sawLookup; holdLookup = true;
  let receiptPulls = 0; provider.receipt = async () => { receiptPulls++; return Buffer.from("unexpected"); };
  const fiber = Effect.runFork(runAttendedController(direct.receipt, direct.config, direct.controller, directPorts(provider)));
  await started; await Effect.runPromise(Fiber.interrupt(fiber));
  const secondOwner = new BatchDatabase(join(f.root, "controller.db")); t.after(() => secondOwner.close());
  const journalPath = join(f.root, "controller-journal", "runner.jsonl"), before = readFileSync(journalPath, "utf8");
  lookupGate(); await new Promise(done => setTimeout(done, 50));
  assert.equal(receiptPulls, 0); assert.equal(readFileSync(journalPath, "utf8"), before);
  assert.deepEqual(proofEventKinds(f.root), ["prover_operation", "prover_dispatch", "prover_acceptance"]);
});
test("TypeScript attended runner cancellation after prover dispatch leaves one provider call and durable uncertainty", async (t) => {
  const { f } = prepared(t), direct = directRunner(f.root); seedCheckpoint(f.root);
  let releaseSubmit = () => {}, submissions = 0, sawSubmit!: () => void;
  const submitStarted = new Promise<void>(done => { sawSubmit = done; });
  const provider: ProverProvider = {
    submit: async () => { submissions++; sawSubmit(); await new Promise<void>(done => { releaseSubmit = done; }); return proverJob; },
    job: async () => null,
    receipt: async () => null,
  };
  const fiber = Effect.runFork(runAttendedController(direct.prove, direct.config, direct.controller, directPorts(provider)));
  await submitStarted; await Effect.runPromise(Fiber.interrupt(fiber));
  const secondOwner = new BatchDatabase(join(f.root, "controller.db"));
  const journalPath = join(f.root, "controller-journal", "runner.jsonl"), before = readFileSync(journalPath, "utf8");
  releaseSubmit(); await new Promise(done => setTimeout(done, 50));
  assert.equal(submissions, 1); assert.equal(readFileSync(journalPath, "utf8"), before);
  assert.deepEqual(proofEventKinds(f.root), ["prover_operation", "prover_dispatch"]);
  secondOwner.close();
  const retry = await Effect.runPromise(runAttendedController(direct.prove, direct.config, direct.controller, directPorts(provider))) as { uncertain: boolean; jobId: string | null };
  assert.equal(retry.uncertain, true); assert.equal(retry.jobId, null); assert.equal(submissions, 1);
});


test("O192: TypeScript attended runner cancellation after receipt consumption preserves one pull and uncertainty", async (t) => {
  const { f } = prepared(t), direct = directRunner(f.root); seedCheckpoint(f.root);
  let releaseReceipt = () => {}, receiptPulls = 0, sawReceipt!: () => void;
  const receiptStarted = new Promise<void>(done => { sawReceipt = done; }), body = Buffer.from("consumed fixture receipt");
  const provider: ProverProvider = {
    submit: async () => proverJob,
    job: async () => ({ job_id: proverJob, job_type: "step", status: "complete", error: null }),
    receipt: async () => { receiptPulls++; sawReceipt(); await new Promise<void>(done => { releaseReceipt = done; }); return body; },
  };
  await Effect.runPromise(runAttendedController(direct.prove, direct.config, direct.controller, directPorts(provider)));
  const fiber = Effect.runFork(runAttendedController(direct.receipt, direct.config, direct.controller, directPorts(provider)));
  await receiptStarted; await Effect.runPromise(Fiber.interrupt(fiber));
  const secondOwner = new BatchDatabase(join(f.root, "controller.db")); t.after(() => secondOwner.close());
  const journalPath = join(f.root, "controller-journal", "runner.jsonl"), before = readFileSync(journalPath, "utf8");
  releaseReceipt(); await new Promise(done => setTimeout(done, 50));
  assert.equal(receiptPulls, 1); assert.equal(readFileSync(journalPath, "utf8"), before);
  assert.deepEqual(proofEventKinds(f.root), ["prover_operation", "prover_dispatch", "prover_acceptance", "prover_receipt_claim"]);
  secondOwner.close();
  const reopened = await Effect.runPromise(runAttendedController(direct.receipt, direct.config, direct.controller, directPorts(provider))) as { receiptUncertain: boolean; ready: boolean };
  assert.equal(reopened.receiptUncertain, true); assert.equal(reopened.ready, false); assert.equal(receiptPulls, 1);
});

test("TypeScript runner restart preserves zero broadcasts after a lost arm confirmation", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t);
  await use(f, store => Effect.gen(function* () {
    yield* paidPair(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, listener.url); proxy.control.afterPath = "/operator/issuance-entries/arm";
      const first = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, issue);
      assert.equal(first.state, "broadcast_uncertain", first.error ?? undefined); assert.equal(first.attempted, 1); assert.equal(first.sends, 0);
      assert.match(first.error ?? "", /unavailable|uncertain|permission/i); assert.equal(proxy.control.arms, 1);
      const reopened = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, resume);
      assert.equal(reopened.state, "broadcast_uncertain"); assert.equal(reopened.sends, 0);
      assert.equal(proxy.control.arms, 1); assert.match(reopened.error ?? "", /unattempted|already attempted|uncertain/i);
    });
  }));
});

test("TypeScript runner restart preserves one broadcast after the broadcast reply is lost", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t);
  await use(f, store => Effect.gen(function* () {
    yield* paidPair(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const first = await runner(f.root, "lose-broadcast-answer", listener.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, issue);
      assert.equal(first.state, "broadcast_uncertain", first.error ?? undefined); assert.equal(first.attempted, 1); assert.equal(first.sends, 1);
      assert.equal(first.error, null);
      const reopened = await runner(f.root, "normal", listener.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, resume);
      assert.equal(reopened.state, "broadcast_uncertain"); assert.equal(reopened.sends, 1);
      assert.match(reopened.error ?? "", /unattempted|already attempted|uncertain/i);
    });
  }));
});

test("TypeScript runner rejects unknown intent, fee and confirmation before opening the controller", async (t) => {
  const invalid = [
    ["watch", "b1"], ["issue", "b1", "--fee-rate", "3"], ["issue", "b1", "--fee-rate", "3", "--confirm", "b2"],
    ["issue", "b1", "--fee-rate", "1", "--confirm", "b1"], ["issue", "b1", "--fee-rate", "5", "--confirm", "b1"],
    ["issue", "b1", "--fee-rate", "3", "--confirm", "b1", "extra"],
    ["resume", "b1", "--fee-rate", "3", "--confirm", "b1"], ["resume", "b1", "--confirm", "b2"],
  ];
  for (const command of invalid) {
    const { f, token, emptyPath, runnerConfig } = prepared(t);
    const result = await runnerRaw(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory,
      emptyPath, runnerConfig, command);
    assert.notEqual(result.code, 0, JSON.stringify(command));
    assert.match(result.stderr, /unknown|fee rate|not confirmed/i);
    assert.equal(existsSync(join(f.root, "controller.db")), false, JSON.stringify(command));
    assert.equal(existsSync(join(f.root, "controller-journal")), false, JSON.stringify(command));
  }
});


test("TypeScript runner rechecks current fee bounds before resume sends", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t); seedUnattempted(f.root);
  await use(f, store => Effect.gen(function* () {
    yield* paidPair(store, f); yield* store.registry.entries.enter(entry);
    const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, listener.url); writeRunnerConfig(runnerConfig, 2);
      const refused = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, resume);
      assert.equal(refused.state, "issuing"); assert.equal(refused.attempted, 0); assert.equal(refused.sends, 0);
      assert.match(refused.error ?? "", /persisted issuance fee rate.*integer|persisted issuance fee rate.*outside/); assert.equal(proxy.control.arms, 0); assert.equal(proxy.control.lookups, 0);
      writeRunnerConfig(runnerConfig, 4);
      const resumed = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, resume);
      assert.equal(resumed.state, "broadcast"); assert.equal(resumed.attempted, 1); assert.equal(resumed.sends, 1);
      assert.equal(proxy.control.arms, 1);
    });
  }));
});

test("TypeScript runner refuses a fractional persisted fee before arm or send", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t); seedUnattempted(f.root, { fee_rate: 2.5 });
  await use(f, store => Effect.gen(function* () {
    yield* paidPair(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, listener.url);
      const refused = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, resume);
      assert.equal(refused.state, "issuing"); assert.equal(refused.attempted, 0); assert.equal(refused.sends, 0);
      assert.match(refused.error ?? "", /persisted issuance fee rate is not an integer/);
      assert.equal(proxy.control.arms, 0); assert.equal(proxy.control.lookups, 0);
    });
  }));
});


test("TypeScript runner resume refuses another configured space before asking the store", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t); seedUnattempted(f.root, { space: "@other" });
  await use(f, store => Effect.gen(function* () {
    yield* paidPair(store, f); const listener = yield* serveOperator(store, Effect.succeed(credential));
    yield* Effect.promise(async () => {
      const proxy = await faultProxy(t, listener.url);
      const refused = await runner(f.root, "normal", proxy.url, token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, resume);
      assert.equal(refused.state, "issuing"); assert.equal(refused.attempted, 0); assert.equal(refused.sends, 0);
      assert.match(refused.error ?? "", /not configured space/); assert.equal(proxy.control.arms, 0); assert.equal(proxy.control.lookups, 0);
    });
  }));
});



test("TypeScript attended prover commands create the journal only after database ownership", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t), server = await recordingProver(t, false);
  const command = proverFixture(f.root, runnerConfig, server.url); seedCheckpoint(f.root);
  const factoryLog = join(f.root, "journal-factory-calls"), owner = new BatchDatabase(join(f.root, "controller.db"));
  let ownerClosed = false;
  t.after(() => { if (!ownerClosed) owner.close(); });
  for (const argv of [command.prove, command.status, command.receipt]) {
    rmSync(factoryLog, { force: true });
    const busy = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, argv);
    assert.equal(busy.prover, null); assert.match(busy.error ?? "", /controller busy/);
    assert.equal(journalFactoryCalls(f.root), 0); assert.equal(server.submissions, 0); assert.equal(server.lookups, 0);
  }
  owner.close(); ownerClosed = true;
  for (const argv of [command.status, command.receipt, command.prove]) {
    rmSync(factoryLog, { force: true });
    const opened = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, argv);
    assert.equal(opened.error, null); assert.equal(journalFactoryCalls(f.root), 1);
  }
  assert.equal(server.submissions, 1); assert.equal(server.lookups, 0);
});

test("TypeScript attended runner rejects unconfirmed prover input before opening the controller", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t);
  const command = proverFixture(f.root, runnerConfig, "http://127.0.0.1:1");
  const invalid = [
    ["prove", proverCommitment, "step", command.input],
    ["prove", proverCommitment, "step", command.input, "--confirm", "0".repeat(64)],
    ["prove", proverCommitment, "fold", command.input, "--confirm", proverCommitment, "extra"],
    ["prover-status", proverCommitment, "step", command.input],
    ["prover-status", proverCommitment, "proof"],
    ["prover-receipt", proverCommitment, "step"],
    ["prover-receipt", proverCommitment, "step", "--confirm", "0".repeat(64)],
    ["prover-receipt", proverCommitment, "proof", "--confirm", proverCommitment],
  ];
  for (const argv of invalid) {
    const result = await runnerRaw(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory,
      emptyPath, runnerConfig, argv);
    assert.notEqual(result.code, 0, JSON.stringify(argv)); assert.match(result.stderr, /unknown|not confirmed/i);
    assert.equal(existsSync(join(f.root, "controller.db")), false, JSON.stringify(argv));
    assert.equal(existsSync(join(f.root, "controller-journal")), false, JSON.stringify(argv));
  }
});

async function proveBehindPreparationFence(t: test.TestContext, unresolved: boolean) {
  const { f, token, emptyPath, runnerConfig } = prepared(t), server = await recordingProver(t, false);
  const command = proverFixture(f.root, runnerConfig, server.url); seedCheckpoint(f.root); retainPreparation(f.root, unresolved);
  const journalPath = join(f.root, "controller-journal", "runner.jsonl"), before = readFileSync(journalPath, "utf8");
  const refused = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.prove);
  assert.equal(refused.prover, null); assert.match(refused.error ?? "", /preparation effect or global pending owner requires reconciliation/);
  assert.equal(server.submissions, 0); assert.equal(server.lookups, 0); assert.deepEqual(proofEventKinds(f.root), []);
  assert.equal(readFileSync(journalPath, "utf8"), before);
}
test("TypeScript attended runner fences prove behind a retained preparation owner", async (t) => {
  await proveBehindPreparationFence(t, false);
});
test("O192: TypeScript attended runner fences prove behind an unresolved preparation effect", async (t) => {
  await proveBehindPreparationFence(t, true);
});

test("TypeScript attended runner preserves a known prover job when status lookup is unavailable", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t), server = await recordingProver(t, false);
  const command = proverFixture(f.root, runnerConfig, server.url); seedCheckpoint(f.root);
  const first = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.prove);
  assert.equal(first.error, null); assert.equal(first.prover?.jobId, proverJob); assert.equal(server.submissions, 1);
  rmSync(command.input); await server.close();
  const status = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.status);
  assert.equal(status.error, null); assert.ok(status.prover?.operation); assert.ok(status.prover?.dispatch);
  assert.equal(status.prover?.jobId, proverJob); assert.equal(status.prover?.uncertain, false);
  assert.equal(status.prover?.known, true); assert.equal(status.prover?.missing, false); assert.equal(status.prover?.lookupUnavailable, true);
  assert.equal(server.submissions, 1); assert.equal(server.lookups, 0); assert.equal(proofEventKinds(f.root).length, 3);
});

test("TypeScript attended runner exposes a lost prover acceptance without resubmitting across restart", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t), server = await recordingProver(t, true);
  const command = proverFixture(f.root, runnerConfig, server.url); seedCheckpoint(f.root);
  const first = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.prove);
  assert.equal(first.error, null); assert.equal(first.prover?.uncertain, true); assert.equal(first.prover?.jobId, null); assert.equal(server.submissions, 1);
  assert.equal(server.inputs[0]?.toString(), "fixture proof input");
  assert.deepEqual(proofEventKinds(f.root), ["prover_operation", "prover_dispatch", "prover_uncertain"]);
  const status = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.status);
  assert.equal(status.error, null); assert.equal(status.prover?.uncertain, true); assert.equal(status.prover?.jobId, null); assert.equal(server.submissions, 1); assert.equal(server.lookups, 0);
  const retry = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.prove);
  assert.equal(retry.error, null); assert.equal(retry.prover?.uncertain, true); assert.equal(retry.prover?.jobId, null); assert.equal(server.submissions, 1); assert.equal(server.lookups, 0);
});

test("TypeScript attended runner exposes a pre-dispatch prover crash with zero provider calls", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t), server = await recordingProver(t, false);
  const command = proverFixture(f.root, runnerConfig, server.url); seedCheckpoint(f.root);
  const stopped = await runnerRaw(f.root, "stop-before-prove", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.prove);
  assert.equal(stopped.code, 7); assert.equal(server.submissions, 0);
  assert.deepEqual(proofEventKinds(f.root), ["prover_operation", "prover_dispatch"]);
  const status = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.status);
  assert.equal(status.error, null); assert.equal(status.prover?.uncertain, true); assert.equal(status.prover?.jobId, null); assert.equal(server.submissions, 0); assert.equal(server.lookups, 0);
  const retry = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.prove);
  assert.equal(retry.error, null); assert.equal(retry.prover?.uncertain, true); assert.equal(retry.prover?.jobId, null); assert.equal(server.submissions, 0); assert.equal(server.lookups, 0);
});

test("TypeScript attended runner preserves a known prover job across restart and a 404 without replacement", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t), server = await recordingProver(t, false);
  const command = proverFixture(f.root, runnerConfig, server.url); seedCheckpoint(f.root);
  const first = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.prove);
  assert.equal(first.error, null); assert.equal(first.prover?.uncertain, false); assert.equal(first.prover?.jobId, proverJob); assert.equal(server.submissions, 1);
  const acceptedEvents = runnerProofEvents(f.root).filter(event => event.kind.startsWith("prover_"));
  assert.deepEqual(acceptedEvents.map(event => event.kind), ["prover_operation", "prover_dispatch", "prover_acceptance"]); assert.equal(acceptedEvents[2]?.job_id, proverJob);
  server.lose(); rmSync(command.input);
  const missing = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.status);
  assert.equal(missing.error, null); assert.equal(missing.prover?.jobId, proverJob); assert.equal(missing.prover?.known, true); assert.equal(missing.prover?.missing, true);
  assert.equal(server.lookups, 1); assert.equal(server.submissions, 1);
  writeFileSync(command.input, "fixture proof input", { mode: 0o600 });
  const retry = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.prove);
  assert.equal(retry.error, null); assert.equal(retry.prover?.jobId, proverJob); assert.equal(retry.prover?.uncertain, false);
  assert.equal(server.submissions, 1); assert.equal(server.lookups, 1); assert.equal(proofEventKinds(f.root).length, 3);
});

test("TypeScript attended runner recovers exact prover receipt bytes across restart", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t), server = await recordingProver(t, false);
  const command = proverFixture(f.root, runnerConfig, server.url); seedCheckpoint(f.root);
  const submitted = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.prove);
  assert.equal(submitted.error, null); assert.equal(submitted.prover?.jobId, proverJob); server.complete();
  const first = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.receipt);
  const digest = createHash("sha256").update(server.receiptBody).digest("hex");
  assert.equal(first.error, null); assert.equal(first.prover?.ready, true); assert.equal(first.prover?.jobStatus, "complete");
  assert.equal(first.prover?.jobId, proverJob); assert.equal(first.prover?.receiptUncertain, false);
  assert.deepEqual(first.prover?.receipt, { jobId: proverJob, digest, bytes: server.receiptBody.length });
  assert.equal(server.submissions, 1); assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1);
  assert.deepEqual(proofEventKinds(f.root), ["prover_operation", "prover_dispatch", "prover_acceptance", "prover_receipt_claim", "prover_receipt_chunk", "prover_receipt"]);
  const receipt = runnerProofEvents(f.root).find(event => event.kind === "prover_receipt"), piece = runnerProofEvents(f.root).find(event => event.kind === "prover_receipt_chunk");
  assert.equal(receipt?.job_id, proverJob); assert.equal(receipt?.digest, digest); assert.deepEqual(receipt?.chunks, [piece?.digest]);
  assert.equal(Buffer.from(piece?.data ?? "", "base64").toString(), server.receiptBody.toString());
  const reopened = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.receipt);
  assert.equal(reopened.error, null); assert.equal(reopened.prover?.ready, true); assert.equal(reopened.prover?.receipt?.digest, digest);
  assert.equal(server.submissions, 1); assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1);
  const missing = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.status);
  assert.equal(missing.error, null); assert.equal(missing.prover?.missing, true); assert.equal(missing.prover?.jobId, proverJob);
  assert.equal(missing.prover?.receipt?.digest, digest); assert.equal(server.lookups, 2); assert.equal(server.receiptPulls, 1); assert.equal(server.submissions, 1);
});

test("TypeScript attended runner exposes a lost prover receipt reply without another pull", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t), server = await recordingProver(t, false, true);
  const command = proverFixture(f.root, runnerConfig, server.url); seedCheckpoint(f.root);
  const submitted = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.prove);
  assert.equal(submitted.error, null); assert.equal(submitted.prover?.jobId, proverJob); server.complete();
  const first = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.receipt);
  assert.equal(first.error, null); assert.equal(first.prover?.ready, false); assert.equal(first.prover?.jobId, proverJob);
  assert.equal(first.prover?.receipt, null); assert.equal(first.prover?.receiptUncertain, true);
  assert.match(first.prover?.receiptReason ?? "", /lost|ambiguous|uncertain/);
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1);
  assert.deepEqual(proofEventKinds(f.root), ["prover_operation", "prover_dispatch", "prover_acceptance", "prover_receipt_claim", "prover_receipt_uncertain"]);
  const retry = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.receipt);
  assert.equal(retry.error, null); assert.equal(retry.prover?.ready, false); assert.equal(retry.prover?.receiptUncertain, true);
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1); assert.equal(server.submissions, 1); assert.equal(proofEventKinds(f.root).length, 5);
});

test("TypeScript attended runner exposes a pre-retrieval prover crash with zero receipt pulls", async (t) => {
  const { f, token, emptyPath, runnerConfig } = prepared(t), server = await recordingProver(t, false);
  const command = proverFixture(f.root, runnerConfig, server.url); seedCheckpoint(f.root);
  const submitted = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.prove);
  assert.equal(submitted.error, null); assert.equal(submitted.prover?.jobId, proverJob); server.complete();
  const stopped = await runnerRaw(f.root, "stop-before-receipt", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.receipt);
  assert.equal(stopped.code, 8); assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 0);
  assert.deepEqual(proofEventKinds(f.root), ["prover_operation", "prover_dispatch", "prover_acceptance", "prover_receipt_claim"]);
  const status = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.status);
  assert.equal(status.error, null); assert.equal(status.prover?.jobId, proverJob); assert.equal(status.prover?.receiptUncertain, true);
  assert.equal(server.lookups, 2); assert.equal(server.receiptPulls, 0);
  const retry = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.receipt);
  assert.equal(retry.error, null); assert.equal(retry.prover?.ready, false); assert.equal(retry.prover?.receiptUncertain, true); assert.equal(retry.prover?.receipt, null);
  assert.equal(server.lookups, 2); assert.equal(server.receiptPulls, 0); assert.equal(server.submissions, 1); assert.equal(proofEventKinds(f.root).length, 4);
});

async function receiptBehindPreparationFence(t: test.TestContext, unresolved: boolean) {
  const { f, token, emptyPath, runnerConfig } = prepared(t), server = await recordingProver(t, false);
  const command = proverFixture(f.root, runnerConfig, server.url); seedCheckpoint(f.root); retainPreparation(f.root, unresolved);
  const journalPath = join(f.root, "controller-journal", "runner.jsonl"), before = readFileSync(journalPath, "utf8");
  const refused = await runnerProver(f.root, "normal", "http://127.0.0.1:1", token, f.config.database, f.config.journalDirectory, emptyPath, runnerConfig, command.receipt);
  assert.equal(refused.prover, null); assert.match(refused.error ?? "", /preparation effect or global pending owner requires reconciliation/);
  assert.equal(server.submissions, 0); assert.equal(server.lookups, 0); assert.equal(server.receiptPulls, 0); assert.deepEqual(proofEventKinds(f.root), []);
  assert.equal(readFileSync(journalPath, "utf8"), before);
}
test("TypeScript attended runner fences prover receipt retrieval behind a retained preparation owner", async (t) => {
  await receiptBehindPreparationFence(t, false);
});
test("O192: TypeScript attended runner fences prover receipt retrieval behind an unresolved preparation effect", async (t) => {
  await receiptBehindPreparationFence(t, true);
});
