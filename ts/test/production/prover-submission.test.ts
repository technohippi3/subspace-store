import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { fixture } from "./application-fixture.ts";
import { FileControllerJournal, RemoteControllerJournal } from "../../src/controller/journal.ts";
import { inspectProver, pollProver, retrieveProverReceipt, submitProof } from "../../src/controller/prover.ts";
import { attendedRunnerConfig } from "../../src/controller-runner.ts";

const exec = promisify(execFile), jobId = "11111111-2222-4333-8444-555555555555", jobId2 = "22222222-3333-4444-8555-666666666666";
test("O195: digest-addressed provider accepts only the recorded input digest under an explicit contract", async (t) => {
  const input = Buffer.from("fixture proving request"), digest = createHash("sha256").update(input).digest("hex");
  const legacy = { endpoint: "http://127.0.0.1:5000", billing: { priceSats: 0 } };
  const adapter = { ...legacy, jobIdFormat: "input-sha256" as const };
  const config = { version: 1, minimumFeeRateSatVb: 1, maximumFeeRateSatVb: 2, space: "space", prover: adapter };
  assert.deepEqual(attendedRunnerConfig(config).prover, adapter);
  assert.throws(() => attendedRunnerConfig({ ...config, prover: { ...adapter, jobIdFormat: "arbitrary" } }));
  for (const response of [digest, jobId, "f".repeat(64), null, "legacy"]) {
    const { root } = fixture(t), lock = join(root, "dispatch.lock");
    const open = () => new FileControllerJournal(root, "prover");
    const key = { space: "@space", commitment: "b".repeat(64), kind: "step" as const, inputDigest: digest };
    const identity = { ...key, ...(response === "legacy" ? legacy : adapter) };
    let calls = 0;
    const service = {
      async submit(bytes: Buffer) {
        calls++; assert.deepEqual(bytes, input);
        if (!response) throw Error("lost reply");
        return response === "legacy" ? digest : response;
      },
      async job(id: string) { return { job_id: id, job_type: "step", status: "complete" }; },
      async receipt() { return Buffer.from("fixture"); },
    };
    await submitProof(open(), service, identity, input, lock);
    const state = await submitProof(open(), service, identity, input, lock);
    assert.equal(calls, 1);
    assert.equal(state.jobId, response === digest ? digest : null);
    assert.equal(state.uncertain, response !== digest);
    assert.throws(() => inspectProver(open(), { ...key, ...(response === "legacy" ? adapter : legacy) }), /changed prover input/);
    if (response === digest) {
      assert.equal((await pollProver(open(), service, identity)).known, true);
      assert.equal((await retrieveProverReceipt(open(), service, identity, lock)).state.receipt?.jobId, digest);
    }
  }
});
function child(root: string, mode: string, origin: string, kind = "step") {
  return exec(process.execPath, ["test/production/prover-submission-process.ts", mode, root, origin, kind], { timeout: 30_000 });
}
async function provider(t: test.TestContext, loseReply: boolean, hold = false, malformed = false, expectedPosts = 1, loseReceipt = false, holdReceipt = false, receiptSize = 0, streamOversize = false) {
  let submissions = 0, lookups = 0, receiptPulls = 0, missing = false, complete = false, receiptRemoved = false, wake = () => {}, wakeReceipt = () => {}, release = () => {};
  const receiptBody = receiptSize ? Buffer.alloc(receiptSize, 7) : Buffer.from("fixture receipt bytes"), jobs = new Set([jobId, jobId2]);
  const seen = new Promise<void>(done => { wake = done; }), receiptSeen = new Promise<void>(done => { wakeReceipt = done; }), gate = new Promise<void>(done => { release = done; });
  const server = createServer((request, response) => {
    request.on("end", () => void (async () => {
      if (request.method === "POST" && request.url === "/prove") {
        const submission = ++submissions, assigned = [jobId, jobId2][submission - 1] ?? jobId;
        if (submissions === expectedPosts) wake();
        if (loseReply) { response.socket?.destroy(); return; }
        if (hold) await gate;
        response.writeHead(202, { "Content-Type": "application/json" }); response.end(JSON.stringify({ job_id: malformed ? "not-a-job" : assigned })); return;
      }
      const statusMatch = request.method === "GET" ? /^\/jobs\/([^/]+)$/.exec(request.url ?? "") : null;
      if (statusMatch) {
        lookups++;
        if (missing || receiptRemoved || !jobs.has(statusMatch[1]!)) { response.writeHead(404); response.end(); return; }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ job_id: statusMatch[1], job_type: statusMatch[1] === jobId2 ? "fold" : "step",
          status: complete ? "complete" : "processing", error: null })); return;
      }
      const receiptMatch = request.method === "GET" ? /^\/jobs\/([^/]+)\/receipt$/.exec(request.url ?? "") : null;
      if (receiptMatch) {
        receiptPulls++; if (receiptPulls === 1) wakeReceipt();
        if (missing || receiptRemoved || !jobs.has(receiptMatch[1]!)) { response.writeHead(404); response.end(); return; }
        if (!complete) { response.writeHead(400, { "Content-Type": "application/json" }); response.end(JSON.stringify({ error: "Job not complete" })); return; }
        if (holdReceipt) await gate;
        receiptRemoved = true;
        if (loseReceipt) { response.socket?.destroy(); return; }
        response.writeHead(200, { "Content-Type": "application/octet-stream" });
        if (streamOversize) { for (let sent = 0; sent <= 32 * 1024 * 1024; sent += 65536) response.write(Buffer.alloc(Math.min(65536, 32 * 1024 * 1024 + 1 - sent), 9)); }
        response.end(streamOversize ? undefined : receiptBody); return;
      }
      response.writeHead(404); response.end();
    })());
    request.resume();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
  const address = server.address(); assert(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}`, seen, receiptSeen, release: () => release(), receiptBody,
    get submissions() { return submissions; }, get lookups() { return lookups; }, get receiptPulls() { return receiptPulls; },
    complete: () => { complete = true; }, lose: () => { missing = true; } };
}
function rows(root: string) {
  return readFileSync(join(root, "prover-journal", "prover.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function writeLegacy(root: string, endpoint: string, accepted: boolean, format: "full" | "local" = "full", withDispatch = true) {
  const inputDigest = createHash("sha256").update("fixture proof input").digest("hex"), identity = {
    space: "@space", commitment: "b".repeat(64), kind: "step", inputDigest, endpoint, billing: { priceSats: 0, fixture: true },
  }, local = { commitment: identity.commitment, kind: identity.kind, space: identity.space };
  const operation = createHash("sha256").update(canonical(format === "local" ? local : identity)).digest("hex");
  const directory = join(root, "prover-journal"); mkdirSync(directory, { recursive: true });
  const journal = new FileControllerJournal(directory, "prover");
  journal.appendEvent("prover_operation", { version: 1, operation, identity });
  if (withDispatch) journal.appendEvent("prover_dispatch", { version: 1, operation, dispatch: "d".repeat(64),
    ...(format === "local" ? { claimant: "c".repeat(32) } : {}) });
  if (accepted) journal.appendEvent("prover_acceptance", { version: 1, operation, job_id: jobId });
  return { identity, operation };
}
async function assertEmptyFold(root: string, endpoint: string) {
  const unrelated = JSON.parse((await child(root, "inspect", endpoint, "fold")).stdout) as { operation: string | null; uncertain: boolean; jobId: string | null };
  assert.equal(unrelated.operation, null); assert.equal(unrelated.uncertain, false); assert.equal(unrelated.jobId, null);
}

test("O190: TypeScript prover submission ownership survives a lost acceptance and a later known-job 404", async (t) => {
  {
    const f = fixture(t), server = await provider(t, true);
    const first = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string | null };
    assert.equal(first.uncertain, true); assert.equal(first.jobId, null); assert.equal(server.submissions, 1);
    const events = rows(f.root), kinds = events.map(row => row.kind);
    assert(kinds.indexOf("prover_operation") < kinds.indexOf("prover_dispatch"));
    assert(kinds.indexOf("prover_dispatch") < kinds.indexOf("prover_uncertain"));
    const operation = events.find(row => row.kind === "prover_operation"), dispatch = events.find(row => row.kind === "prover_dispatch");
    assert.match(operation.operation, /^[0-9a-f]{64}$/); assert.equal(operation.identity.endpoint, server.url);
    assert.equal(operation.identity.kind, "step"); assert.match(dispatch.dispatch, /^[0-9a-f]{64}$/); assert.equal(dispatch.operation, operation.operation);
    const reopened = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string | null; reason: string };
    assert.equal(reopened.uncertain, true); assert.equal(reopened.jobId, null); assert.match(reopened.reason, /lost|uncertain/);
    assert.equal(server.submissions, 1);
  }
  {
    const f = fixture(t), server = await provider(t, false);
    const accepted = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string };
    assert.equal(accepted.uncertain, false); assert.equal(accepted.jobId, jobId); assert.equal(server.submissions, 1);
    server.lose();
    const missing = JSON.parse((await child(f.root, "poll", server.url)).stdout) as { missing: boolean; state: { jobId: string } };
    assert.equal(missing.missing, true); assert.equal(missing.state.jobId, jobId); assert.equal(server.lookups, 1);
    const retry = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { jobId: string; uncertain: boolean };
    assert.equal(retry.jobId, jobId); assert.equal(retry.uncertain, false);
    assert.equal(server.submissions, 1); assert.equal(server.lookups, 1);
  }
});

test("O190: TypeScript prover dispatch claim is exclusive across processes", async (t) => {
  const f = fixture(t), server = await provider(t, false, true);
  const first = child(f.root, "submit", server.url);
  const timeout = new Promise<void>((_, reject) => {
    const timer = setTimeout(() => reject(Error("timed out waiting for prover submission")), 5_000); timer.unref();
  });
  await Promise.race([server.seen, first, timeout]);
  const second = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string | null };
  assert.equal(second.uncertain, true); assert.equal(second.jobId, null); assert.equal(server.submissions, 1);
  server.release();
  const winner = JSON.parse((await first).stdout) as { uncertain: boolean; jobId: string };
  assert.equal(winner.uncertain, false); assert.equal(winner.jobId, jobId); assert.equal(server.submissions, 1);
  const events = rows(f.root);
  assert.equal(events.filter(row => row.kind === "prover_dispatch").length, 1);
  assert.equal(events.filter(row => row.kind === "prover_acceptance").length, 1);
  const reopened = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { uncertain: boolean; jobId: string };
  assert.equal(reopened.uncertain, false); assert.equal(reopened.jobId, jobId); assert.equal(server.submissions, 1);
});

test("TypeScript prover acceptance acknowledgment failure preserves a durable job identity", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  await assert.rejects(child(f.root, "lose-acceptance-ack", server.url));
  assert.equal(server.submissions, 1);
  let events = rows(f.root);
  assert.equal(events.filter(row => row.kind === "prover_acceptance").length, 1);
  assert.equal(events.some(row => row.kind === "prover_uncertain"), false);
  const acceptance = events.find(row => row.kind === "prover_acceptance")!;
  const journal = new FileControllerJournal(join(f.root, "prover-journal"), "prover");
  journal.appendEvent("prover_uncertain", { version: 1, operation: acceptance.operation, reason: "legacy uncertain reply record" });
  const reopened = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { uncertain: boolean; jobId: string; reason: string | null };
  assert.equal(reopened.uncertain, false); assert.equal(reopened.jobId, jobId); assert.equal(reopened.reason, null);
  const retry = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string };
  assert.equal(retry.uncertain, false); assert.equal(retry.jobId, jobId); assert.equal(server.submissions, 1);
  events = rows(f.root);
  assert.equal(events.filter(row => row.kind === "prover_acceptance").length, 1);
});

test("TypeScript prover upgrade recovers an accepted legacy job without resubmission", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  writeLegacy(f.root, server.url, true);
  const reopened = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string };
  assert.equal(reopened.uncertain, false); assert.equal(reopened.jobId, jobId); assert.equal(server.submissions, 0);
  const inspected = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { uncertain: boolean; jobId: string };
  assert.equal(inspected.uncertain, false); assert.equal(inspected.jobId, jobId);
  assert.equal(rows(f.root).length, 3); assert.equal(server.submissions, 0);
});

test("TypeScript prover upgrade preserves an unanswered legacy dispatch without resubmission", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  writeLegacy(f.root, server.url, false);
  const reopened = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string | null; reason: string | null };
  assert.equal(reopened.uncertain, true); assert.equal(reopened.jobId, null); assert.match(reopened.reason ?? "", /uncertain/); assert.equal(server.submissions, 0);
  const inspected = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { uncertain: boolean; jobId: string | null };
  assert.equal(inspected.uncertain, true); assert.equal(inspected.jobId, null);
  assert.equal(rows(f.root).length, 2); assert.equal(server.submissions, 0);
});

test("TypeScript prover upgrade recovers an accepted handoff-16 job without resubmission", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  writeLegacy(f.root, server.url, true, "local");
  const reopened = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string };
  assert.equal(reopened.uncertain, false); assert.equal(reopened.jobId, jobId); assert.equal(server.submissions, 0);
  const inspected = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { uncertain: boolean; jobId: string };
  assert.equal(inspected.uncertain, false); assert.equal(inspected.jobId, jobId);
  await assertEmptyFold(f.root, server.url);
  assert.equal(rows(f.root).length, 3); assert.equal(server.submissions, 0);
});

test("TypeScript prover upgrade preserves an unanswered handoff-16 dispatch without resubmission", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  writeLegacy(f.root, server.url, false, "local");
  const reopened = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string | null; reason: string | null };
  assert.equal(reopened.uncertain, true); assert.equal(reopened.jobId, null); assert.match(reopened.reason ?? "", /uncertain/); assert.equal(server.submissions, 0);
  const inspected = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { uncertain: boolean; jobId: string | null };
  assert.equal(inspected.uncertain, true); assert.equal(inspected.jobId, null);
  await assertEmptyFold(f.root, server.url);
  assert.equal(rows(f.root).length, 2); assert.equal(server.submissions, 0);
});

test("TypeScript prover resumes a handoff-16 operation before dispatch with its recorded identifier", async (t) => {
  const f = fixture(t), server = await provider(t, false), seed = writeLegacy(f.root, server.url, false, "local", false);
  assert.equal(rows(f.root).length, 1);
  const first = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string; operation: string };
  assert.equal(first.uncertain, false); assert.equal(first.jobId, jobId); assert.equal(first.operation, seed.operation); assert.equal(server.submissions, 1);
  const events = rows(f.root);
  assert.equal(events.length, 3);
  for (const row of events.filter(row => ["prover_dispatch", "prover_acceptance"].includes(row.kind))) assert.equal(row.operation, seed.operation);
  const reopened = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { uncertain: boolean; jobId: string; operation: string };
  assert.equal(reopened.uncertain, false); assert.equal(reopened.jobId, jobId); assert.equal(reopened.operation, seed.operation);
  const retry = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string };
  assert.equal(retry.uncertain, false); assert.equal(retry.jobId, jobId); assert.equal(server.submissions, 1); assert.equal(rows(f.root).length, 3);
});

test("TypeScript prover conflicting historical digests for one local operation refuse", async (t) => {
  const f = fixture(t), server = await provider(t, false), seed = writeLegacy(f.root, server.url, true, "local");
  const journal = new FileControllerJournal(join(f.root, "prover-journal"), "prover");
  journal.appendEvent("prover_operation", { version: 1, operation: createHash("sha256").update(canonical(seed.identity)).digest("hex"), identity: seed.identity });
  await assert.rejects(child(f.root, "inspect", server.url), /conflicting prover submission history/);
  assert.equal(server.submissions, 0);
});

test("TypeScript prover serializes outcome records for different operations across processes", async (t) => {
  const f = fixture(t), server = await provider(t, false, true, false, 2);
  const first = child(f.root, "race-submit", server.url, "step"), second = child(f.root, "race-submit", server.url, "fold");
  const timeout = new Promise<void>((_, reject) => {
    const timer = setTimeout(() => reject(Error("timed out waiting for both prover submissions")), 5_000); timer.unref();
  });
  await Promise.race([server.seen, first, second, timeout]);
  server.release();
  const outcomes = await Promise.all([first, second]);
  assert.equal(outcomes.length, 2); assert.equal(server.submissions, 2);
  const step = JSON.parse((await child(f.root, "inspect", server.url, "step")).stdout) as { uncertain: boolean; jobId: string };
  const fold = JSON.parse((await child(f.root, "inspect", server.url, "fold")).stdout) as { uncertain: boolean; jobId: string };
  assert.equal(step.uncertain, false); assert.equal(fold.uncertain, false);
  assert.deepEqual([step.jobId, fold.jobId].sort(), [jobId, jobId2].sort());
  const events = rows(f.root);
  assert.equal(events.filter(row => row.kind === "prover_dispatch").length, 2);
  assert.equal(events.filter(row => row.kind === "prover_acceptance").length, 2);
  assert.deepEqual(events.map(row => row.seq), events.map(row => row.seq).sort((a, b) => a - b));
  assert.equal(new Set(events.map(row => row.seq)).size, events.length);
});

test("TypeScript prover changed input under one local operation refuses before another provider call", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  await assert.rejects(child(f.root, "stop-before-prove", server.url), { code: 7 });
  assert.equal(server.submissions, 0);
  await assert.rejects(child(f.root, "changed-input", server.url), /changed prover input under one operation/);
  assert.equal(server.submissions, 0);
  const reopened = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { uncertain: boolean; jobId: string | null };
  assert.equal(reopened.uncertain, true); assert.equal(reopened.jobId, null); assert.equal(server.submissions, 0);
});

test("TypeScript prover malformed acceptance becomes non-retrying uncertainty", async (t) => {
  const f = fixture(t), server = await provider(t, false, false, true);
  const first = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string | null; reason: string | null };
  assert.equal(first.uncertain, true); assert.equal(first.jobId, null); assert.match(first.reason ?? "", /uncertain|lost/); assert.equal(server.submissions, 1);
  assert.equal(rows(f.root).some(row => row.kind === "prover_uncertain"), true);
  const retry = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string | null };
  assert.equal(retry.uncertain, true); assert.equal(retry.jobId, null); assert.equal(server.submissions, 1);
});

test("TypeScript prover crash after dispatch before submission leaves visible uncertainty and zero provider calls", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  await assert.rejects(child(f.root, "stop-before-prove", server.url), { code: 7 });
  assert.equal(server.submissions, 0);
  const events = rows(f.root), kinds = events.map(row => row.kind);
  assert(kinds.includes("prover_dispatch")); assert(!kinds.includes("prover_acceptance"));
  const inspected = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { uncertain: boolean; reason: string | null };
  assert.equal(inspected.uncertain, true); assert.match(inspected.reason ?? "", /uncertain/);
  const retry = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { uncertain: boolean; jobId: string | null };
  assert.equal(retry.uncertain, true); assert.equal(retry.jobId, null); assert.equal(server.submissions, 0);
});

test("O191: TypeScript prover receipt recovery preserves exact bytes across restart without another pull", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  const accepted = JSON.parse((await child(f.root, "submit", server.url)).stdout) as { jobId: string };
  assert.equal(accepted.jobId, jobId); server.complete();
  const first = JSON.parse((await child(f.root, "receipt", server.url)).stdout) as {
    ready: boolean; known: boolean; missing: boolean; jobStatus: string;
    state: { jobId: string; receipt: { jobId: string; digest: string; bytes: number } | null; receiptUncertain: boolean };
  };
  const digest = createHash("sha256").update(server.receiptBody).digest("hex");
  assert.equal(first.ready, true); assert.equal(first.known, true); assert.equal(first.missing, false); assert.equal(first.jobStatus, "complete");
  assert.equal(first.state.jobId, jobId); assert.equal(first.state.receiptUncertain, false);
  assert.deepEqual(first.state.receipt, { jobId, digest, bytes: server.receiptBody.length });
  assert.equal(server.submissions, 1); assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1);
  const events = rows(f.root);
  assert.deepEqual(events.map(row => row.kind), ["prover_operation", "prover_dispatch", "prover_acceptance", "prover_receipt_claim", "prover_receipt_chunk", "prover_receipt"]);
  const receipt = events.find(row => row.kind === "prover_receipt"), piece = events.find(row => row.kind === "prover_receipt_chunk");
  assert.equal(receipt.job_id, jobId); assert.equal(receipt.digest, digest); assert.deepEqual(receipt.chunks, [piece.digest]);
  assert.equal(Buffer.from(piece.data, "base64").toString(), server.receiptBody.toString());
  const reopened = JSON.parse((await child(f.root, "receipt", server.url)).stdout) as { ready: boolean; state: { receipt: { digest: string } | null } };
  assert.equal(reopened.ready, true); assert.equal(reopened.state.receipt?.digest, digest);
  const inspected = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { receipt: { digest: string; bytes: number } | null; receiptUncertain: boolean };
  assert.equal(inspected.receipt?.digest, digest); assert.equal(inspected.receipt?.bytes, server.receiptBody.length); assert.equal(inspected.receiptUncertain, false);
  assert.equal(server.submissions, 1); assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1);
});

test("TypeScript prover receipt retrieval waits for completion without claiming early", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  JSON.parse((await child(f.root, "submit", server.url)).stdout) as { jobId: string };
  const early = JSON.parse((await child(f.root, "receipt", server.url)).stdout) as {
    ready: boolean; jobStatus: string; state: { receiptClaim: string | null; receipt: unknown | null; receiptUncertain: boolean };
  };
  assert.equal(early.ready, false); assert.equal(early.jobStatus, "processing");
  assert.equal(early.state.receiptClaim, null); assert.equal(early.state.receipt, null); assert.equal(early.state.receiptUncertain, false);
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 0); assert.equal(rows(f.root).length, 3);
  server.complete();
  const recovered = JSON.parse((await child(f.root, "receipt", server.url)).stdout) as { ready: boolean; state: { receipt: { bytes: number } | null } };
  assert.equal(recovered.ready, true); assert.equal(recovered.state.receipt?.bytes, server.receiptBody.length);
  assert.equal(server.lookups, 2); assert.equal(server.receiptPulls, 1);
});

test("TypeScript prover receipt retrieval preserves a known job on a pre-claim 404", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  JSON.parse((await child(f.root, "submit", server.url)).stdout) as { jobId: string };
  server.lose();
  const missing = JSON.parse((await child(f.root, "receipt", server.url)).stdout) as {
    ready: boolean; known: boolean; missing: boolean; state: { jobId: string; receiptClaim: string | null; receiptUncertain: boolean };
  };
  assert.equal(missing.ready, false); assert.equal(missing.known, true); assert.equal(missing.missing, true);
  assert.equal(missing.state.jobId, jobId); assert.equal(missing.state.receiptClaim, null); assert.equal(missing.state.receiptUncertain, false);
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 0); assert.equal(server.submissions, 1); assert.equal(rows(f.root).length, 3);
});

test("O191: TypeScript prover lost receipt reply becomes non-retrying uncertainty across restart", async (t) => {
  const f = fixture(t), server = await provider(t, false, false, false, 1, true);
  JSON.parse((await child(f.root, "submit", server.url)).stdout) as { jobId: string };
  server.complete();
  const first = JSON.parse((await child(f.root, "receipt", server.url)).stdout) as {
    ready: boolean; state: { jobId: string; receipt: unknown | null; receiptUncertain: boolean; receiptReason: string | null };
  };
  assert.equal(first.ready, false); assert.equal(first.state.jobId, jobId); assert.equal(first.state.receipt, null);
  assert.equal(first.state.receiptUncertain, true); assert.match(first.state.receiptReason ?? "", /lost|ambiguous|uncertain/);
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1);
  assert.deepEqual(rows(f.root).map(row => row.kind), ["prover_operation", "prover_dispatch", "prover_acceptance", "prover_receipt_claim", "prover_receipt_uncertain"]);
  const retry = JSON.parse((await child(f.root, "receipt", server.url)).stdout) as { ready: boolean; state: { receiptUncertain: boolean } };
  assert.equal(retry.ready, false); assert.equal(retry.state.receiptUncertain, true);
  const inspected = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { jobId: string; receiptUncertain: boolean };
  assert.equal(inspected.jobId, jobId); assert.equal(inspected.receiptUncertain, true);
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1); assert.equal(server.submissions, 1);
});

test("TypeScript prover crash after receipt claim before retrieval leaves visible uncertainty and zero pulls", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  JSON.parse((await child(f.root, "submit", server.url)).stdout) as { jobId: string };
  server.complete();
  await assert.rejects(child(f.root, "stop-before-receipt", server.url), { code: 8 });
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 0);
  assert.deepEqual(rows(f.root).map(row => row.kind), ["prover_operation", "prover_dispatch", "prover_acceptance", "prover_receipt_claim"]);
  const inspected = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { receiptUncertain: boolean; receiptReason: string | null };
  assert.equal(inspected.receiptUncertain, true); assert.match(inspected.receiptReason ?? "", /uncertain/);
  const retry = JSON.parse((await child(f.root, "receipt", server.url)).stdout) as { ready: boolean; state: { receiptUncertain: boolean; receipt: unknown | null } };
  assert.equal(retry.ready, false); assert.equal(retry.state.receiptUncertain, true); assert.equal(retry.state.receipt, null);
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 0); assert.equal(server.submissions, 1);
});

test("TypeScript prover receipt claim is exclusive across processes", async (t) => {
  const f = fixture(t), server = await provider(t, false, false, false, 1, false, true);
  JSON.parse((await child(f.root, "submit", server.url)).stdout) as { jobId: string };
  server.complete();
  const first = child(f.root, "receipt", server.url);
  const timeout = new Promise<void>((_, reject) => {
    const timer = setTimeout(() => reject(Error("timed out waiting for prover receipt retrieval")), 5_000); timer.unref();
  });
  await Promise.race([server.receiptSeen, first, timeout]);
  const second = JSON.parse((await child(f.root, "receipt", server.url)).stdout) as { ready: boolean; state: { receiptUncertain: boolean; receipt: unknown | null } };
  assert.equal(second.ready, false); assert.equal(second.state.receiptUncertain, true); assert.equal(second.state.receipt, null);
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1);
  server.release();
  const winner = JSON.parse((await first).stdout) as { ready: boolean; state: { receipt: { digest: string } | null } };
  assert.equal(winner.ready, true); assert.equal(winner.state.receipt?.digest, createHash("sha256").update(server.receiptBody).digest("hex"));
  const events = rows(f.root);
  assert.equal(events.filter(row => row.kind === "prover_receipt_claim").length, 1);
  assert.equal(events.filter(row => row.kind === "prover_receipt").length, 1);
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1); assert.equal(server.submissions, 1);
});

test("TypeScript prover receipt acknowledgment failure preserves durable exact bytes", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  JSON.parse((await child(f.root, "submit", server.url)).stdout) as { jobId: string };
  server.complete();
  await assert.rejects(child(f.root, "lose-receipt-ack", server.url));
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1);
  const events = rows(f.root);
  assert.equal(events.filter(row => row.kind === "prover_receipt").length, 1);
  assert.equal(events.some(row => row.kind === "prover_receipt_uncertain"), false);
  const digest = createHash("sha256").update(server.receiptBody).digest("hex");
  const reopened = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { jobId: string; receipt: { digest: string; bytes: number } | null; receiptUncertain: boolean };
  assert.equal(reopened.jobId, jobId); assert.equal(reopened.receipt?.digest, digest); assert.equal(reopened.receipt?.bytes, server.receiptBody.length);
  assert.equal(reopened.receiptUncertain, false);
  const retry = JSON.parse((await child(f.root, "receipt", server.url)).stdout) as { ready: boolean; state: { receipt: { digest: string } | null } };
  assert.equal(retry.ready, true); assert.equal(retry.state.receipt?.digest, digest);
  assert.equal(server.lookups, 1); assert.equal(server.receiptPulls, 1); assert.equal(server.submissions, 1);
});

async function remoteReceiptCase(t: test.TestContext, size: number) {
  const f = fixture(t), server = await provider(t, false, false, false, 1, false, false, size);
  JSON.parse((await child(f.root, "remote-submit", server.url)).stdout) as { jobId: string };
  server.complete();
  const first = JSON.parse((await child(f.root, "remote-receipt", server.url)).stdout) as { ready: boolean; state: { receipt: { bytes: number; digest: string } | null } };
  const digest = createHash("sha256").update(server.receiptBody).digest("hex");
  assert.equal(first.ready, true); assert.deepEqual(first.state.receipt, { jobId, digest, bytes: size });
  const recovered = JSON.parse((await child(f.root, "remote-receipt-digest", server.url)).stdout) as { digest: string; bytes: number };
  assert.equal(recovered.digest, digest); assert.equal(recovered.bytes, size);
  const dir = join(f.root, "prover-journal", "remote-objects");
  const records = readdirSync(dir).filter(n => n.endsWith(".json"));
  assert(records.reduce((n, name) => n + readFileSync(join(dir, name)).length, 0) < 24 * 1024);
  assert.equal(records.length, 6);
  const retry = JSON.parse((await child(f.root, "remote-receipt", server.url)).stdout) as { ready: boolean };
  assert.equal(retry.ready, true); assert.equal(server.receiptPulls, 1); assert.equal(server.submissions, 1);
  const blob = readdirSync(dir).find(n => n.endsWith(".blob"))!;
  writeFileSync(join(dir, blob), Buffer.from("corrupt"));
  await assert.rejects(child(f.root, "remote-receipt", server.url), /invalid prover receipt/);
  assert.equal(server.receiptPulls, 1);
}
test("O194: TypeScript prover receipt chunks survive the off-host object boundary", async (t) => {
  await remoteReceiptCase(t, 768 * 1024);
});
test("O194: TypeScript prover receipt chunks recover the advertised maximum", async (t) => {
  await remoteReceiptCase(t, 32 * 1024 * 1024);
});
test("O194: TypeScript prover interrupted chunked receipt recovery remains incomplete without another pull", async (t) => {
  const f = fixture(t), server = await provider(t, false, false, false, 1, false, false, 768 * 1024);
  JSON.parse((await child(f.root, "remote-submit", server.url)).stdout) as { jobId: string };
  server.complete();
  await assert.rejects(child(f.root, "remote-stop-before-completion", server.url), { code: 14 });
  assert.equal(server.receiptPulls, 1);
  const inspected = JSON.parse((await child(f.root, "remote-receipt-digest", server.url)).stdout) as {
    digest: string | null; bytes: number; state: { receipt: unknown | null; receiptUncertain: boolean; receiptIncomplete: boolean; receiptReason: string | null } };
  assert.equal(inspected.digest, null); assert.equal(inspected.bytes, 0); assert.equal(inspected.state.receipt, null);
  assert.equal(inspected.state.receiptUncertain, true); assert.equal(inspected.state.receiptIncomplete, true);
  assert.match(inspected.state.receiptReason ?? "", /incomplete prover receipt recovery/);
  const retry = JSON.parse((await child(f.root, "remote-receipt", server.url)).stdout) as { ready: boolean; state: { receiptIncomplete: boolean } };
  assert.equal(retry.ready, false); assert.equal(retry.state.receiptIncomplete, true);
  assert.equal(server.receiptPulls, 1); assert.equal(server.submissions, 1);
});
test("TypeScript prover receipt adapter stops a streaming response at the byte bound", async (t) => {
  const f = fixture(t), server = await provider(t, false, false, false, 1, false, false, 0, true);
  JSON.parse((await child(f.root, "submit", server.url)).stdout) as { jobId: string };
  server.complete();
  const result = JSON.parse((await child(f.root, "receipt", server.url)).stdout) as {
    ready: boolean; state: { receipt: unknown | null; receiptUncertain: boolean; receiptReason: string | null } };
  assert.equal(result.ready, false); assert.equal(result.state.receipt, null); assert.equal(result.state.receiptUncertain, true);
  assert.match(result.state.receiptReason ?? "", /lost|ambiguous/);
  assert.equal(server.receiptPulls, 1); assert.equal(server.submissions, 1);
});

test("TypeScript prover preserves an existing inline receipt on reopen", async (t) => {
  const f = fixture(t), server = await provider(t, false), seed = writeLegacy(f.root, server.url, true);
  const bytes = Buffer.from("legacy inline receipt"), digest = createHash("sha256").update(bytes).digest("hex"), claimant = "c".repeat(32);
  const journal = new FileControllerJournal(join(f.root, "prover-journal"), "prover");
  journal.appendEvent("prover_receipt_claim", { version: 1, operation: seed.operation, job_id: jobId, claimant,
    claim: createHash("sha256").update(`${seed.operation}:${jobId}:${claimant}:receipt`).digest("hex") });
  journal.appendEvent("prover_receipt", { version: 1, operation: seed.operation, job_id: jobId, digest, data: bytes.toString("base64") });
  const inspected = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { jobId: string; receipt: { digest: string; bytes: number } | null; receiptUncertain: boolean };
  assert.equal(inspected.jobId, jobId); assert.deepEqual(inspected.receipt, { jobId, digest, bytes: bytes.length }); assert.equal(inspected.receiptUncertain, false);
  assert.equal(server.receiptPulls, 0); assert.equal(server.submissions, 0);
});

function retryBackend() {
  const objects = new Map<number, { sequence: number; sha256: string; data: string }>();
  let failReadAtHead: number | null = null, loseAckAt: number | null = null;
  const command = {
    request<T>(request: Record<string, unknown>): T {
      if (request.op === "journal-append") {
        const sequence = Number(request.sequence), data = String(request.data), raw = Buffer.from(data, "base64");
        if (raw.toString("base64") !== data || createHash("sha256").update(raw).digest("hex") !== request.sha256) throw Error("invalid-request");
        const existing = objects.get(sequence);
        if (existing) {
          if (existing.data === data && existing.sha256 === request.sha256) return { sequence, sha256: existing.sha256 } as T;
          throw Error("immutable-conflict");
        }
        if (sequence !== objects.size + 1) throw Error("journal-gap");
        const item = { sequence, sha256: String(request.sha256), data };
        objects.set(sequence, item);
        if (loseAckAt === sequence) { loseAckAt = null; throw Error("simulated lost journal acknowledgment"); }
        return { sequence, sha256: item.sha256 } as T;
      }
      if (request.op === "journal-read") {
        if (failReadAtHead === objects.size) { failReadAtHead = null; throw Error("simulated journal readback failure"); }
        const after = Number(request.after), entries = [...objects.values()].slice(after, after + Number(request.limit));
        return { head: objects.size, entries } as T;
      }
      throw Error("invalid-request");
    },
  };
  return { command, objects,
    failReadAt(head: number) { failReadAtHead = head; }, loseAck(sequence: number) { loseAckAt = sequence; } };
}
function retryValues(journal: RemoteControllerJournal) {
  return journal.entries().filter(event => event.kind === "test_event").map(event => event.value);
}
test("TypeScript remote controller journal retries an append whose final readback failed without duplication", () => {
  const backend = retryBackend(), journal = new RemoteControllerJournal(backend.command);
  backend.failReadAt(1);
  assert.throws(() => journal.appendEvent("test_event", { version: 1, value: 0 }), /readback failure/);
  assert.equal(backend.objects.size, 1);
  journal.appendEvent("test_event", { version: 1, value: 0 });
  assert.deepEqual(retryValues(journal), [0]);
  const reopened = new RemoteControllerJournal(backend.command);
  assert.deepEqual(retryValues(reopened), [0]);
  assert.equal(backend.objects.size, 1);
});
test("TypeScript remote controller journal retries only the missing suffix of a batch", () => {
  const backend = retryBackend(), journal = new RemoteControllerJournal(backend.command), events = [0, 1, 2].map(value =>
    ({ kind: "test_event", data: { version: 1, value } }));
  backend.loseAck(2);
  assert.throws(() => journal.appendEvents(events), /lost journal acknowledgment/);
  assert.equal(backend.objects.size, 2);
  journal.appendEvents(events);
  assert.deepEqual(retryValues(journal), [0, 1, 2]);
  const reopened = new RemoteControllerJournal(backend.command);
  assert.deepEqual(retryValues(reopened), [0, 1, 2]);
  assert.deepEqual([...backend.objects.keys()], [1, 2, 3]);
});

test("TypeScript prover receipt capacity refusal precedes the destructive pull and preserves history", async (t) => {
  const f = fixture(t), server = await provider(t, false);
  JSON.parse((await child(f.root, "submit", server.url)).stdout) as { jobId: string };
  server.complete();
  const beforeEvents = rows(f.root), beforeRaw = readFileSync(join(f.root, "prover-journal", "prover.jsonl"), "utf8");
  await assert.rejects(child(f.root, "limited-receipt", server.url));
  assert.equal(server.receiptPulls, 0); assert.equal(server.submissions, 1);
  assert.deepEqual(rows(f.root), beforeEvents); assert.equal(readFileSync(join(f.root, "prover-journal", "prover.jsonl"), "utf8"), beforeRaw);
  const reopened = JSON.parse((await child(f.root, "inspect", server.url)).stdout) as { jobId: string; receipt: unknown | null };
  assert.equal(reopened.jobId, jobId); assert.equal(reopened.receipt, null);
});
test("TypeScript file controller journal enforces byte and entry limits before mutation", (t) => {
  const f = fixture(t), byteDirectory = join(f.root, "limited-controller-journal"); mkdirSync(byteDirectory, { recursive: true });
  const byteJournal = new FileControllerJournal(byteDirectory, "controller", 1024, 3);
  byteJournal.appendEvent("test_event", { version: 1, value: 0 });
  byteJournal.appendEvent("test_event", { version: 1, value: 1 });
  const bytePath = join(byteDirectory, "controller.jsonl"), beforeBytes = readFileSync(bytePath, "utf8");
  const large = { kind: "test_event", data: { version: 1, value: "x".repeat(1024) } }, small = { kind: "test_event", data: { version: 1, value: 2 } };
  assert.equal(byteJournal.canAppendEvents([large]), false);
  assert.equal(byteJournal.canAppendEvents([small]), true);
  assert.throws(() => byteJournal.appendEvents([large]), /exceeds replay bounds/);
  assert.equal(readFileSync(bytePath, "utf8"), beforeBytes);
  assert.deepEqual(new FileControllerJournal(byteDirectory, "controller", 1024, 3).entries().map(event => event.value), [0, 1]);

  const entryDirectory = join(f.root, "entry-limited-controller-journal"); mkdirSync(entryDirectory, { recursive: true });
  const entryJournal = new FileControllerJournal(entryDirectory, "controller", 1024, 2);
  entryJournal.appendEvent("test_event", { version: 1, value: 0 });
  entryJournal.appendEvent("test_event", { version: 1, value: 1 });
  const entryPath = join(entryDirectory, "controller.jsonl"), beforeEntries = readFileSync(entryPath, "utf8");
  assert.equal(entryJournal.canAppendEvents([small]), false);
  assert.throws(() => entryJournal.appendEvent("test_event", { version: 1, value: 2 }), /exceeds replay bounds/);
  assert.equal(readFileSync(entryPath, "utf8"), beforeEntries);
  assert.deepEqual(new FileControllerJournal(entryDirectory, "controller", 1024, 2).entries().map(event => event.value), [0, 1]);
});
test("TypeScript remote controller journal enforces byte and entry limits before mutation", () => {
  const byteBackend = retryBackend(), byteJournal = new RemoteControllerJournal(byteBackend.command, 1024, 3);
  byteJournal.appendEvent("test_event", { version: 1, value: 0 });
  byteJournal.appendEvent("test_event", { version: 1, value: 1 });
  const large = { kind: "test_event", data: { version: 1, value: "x".repeat(1024) } }, small = { kind: "test_event", data: { version: 1, value: 2 } };
  assert.equal(byteJournal.canAppendEvents([large]), false);
  assert.equal(byteJournal.canAppendEvents([small]), true);
  assert.throws(() => byteJournal.appendEvents([large]), /exceeds replay bounds/);
  assert.equal(byteBackend.objects.size, 2);
  assert.deepEqual(new RemoteControllerJournal(byteBackend.command, 1024, 3).entries().map(event => event.value), [0, 1]);

  const entryBackend = retryBackend(), entryJournal = new RemoteControllerJournal(entryBackend.command, 1024, 2);
  entryJournal.appendEvent("test_event", { version: 1, value: 0 });
  entryJournal.appendEvent("test_event", { version: 1, value: 1 });
  assert.equal(entryJournal.canAppendEvents([small]), false);
  assert.throws(() => entryJournal.appendEvent("test_event", { version: 1, value: 2 }), /exceeds replay bounds/);
  assert.equal(entryBackend.objects.size, 2);
  assert.deepEqual(new RemoteControllerJournal(entryBackend.command, 1024, 2).entries().map(event => event.value), [0, 1]);
});
test("TypeScript remote controller journal refuses a mismatched durable batch prefix", () => {
  const backend = retryBackend(), journal = new RemoteControllerJournal(backend.command), events = [0, 1].map(value =>
    ({ kind: "test_event", data: { version: 1, value } }));
  backend.loseAck(2);
  assert.throws(() => journal.appendEvents(events), /lost journal acknowledgment/);
  const replacement = JSON.stringify({ seq: 1, kind: "test_event", version: 1, value: 9 }), raw = Buffer.from(replacement);
  backend.objects.set(1, { sequence: 1, sha256: createHash("sha256").update(raw).digest("hex"), data: raw.toString("base64") });
  assert.throws(() => journal.appendEvents(events), /readback differs/);
  assert.equal(backend.objects.size, 2);
  const reopened = new RemoteControllerJournal(backend.command);
  assert.deepEqual(retryValues(reopened), [9, 1]);
});

test("TypeScript prover expired ownership precedes submission journal inspection and mutation", async (t) => {
  const f = fixture(t), server = await provider(t, false), directory = join(f.root, "prover-journal");
  const input = Buffer.from("fixture proof input"), identity = { space: "@space", commitment: "b".repeat(64), kind: "step" as const,
    inputDigest: createHash("sha256").update(input).digest("hex"), endpoint: server.url, billing: { priceSats: 0, fixture: true } };
  mkdirSync(directory, { recursive: true });
  const port = { async submit(bytes: Buffer) { const response = await fetch(new URL("/prove", server.url), { method: "POST", body: bytes });
      const value = await response.json() as { job_id: string }; return value.job_id; }, async job() { return null; }, async receipt() { return null; } };
  const journal = new FileControllerJournal(directory, "prover"), lock = join(directory, "prover.lock"), path = join(directory, "prover.jsonl");
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  await assert.rejects(submitProof(journal, port, identity, input, lock, { active: () => false }), /ownership ended/);
  assert.equal(existsSync(path) ? readFileSync(path, "utf8") : "", before); assert.equal(server.submissions, 0);
  const result = await submitProof(journal, port, identity, input, lock, { active: () => true });
  assert.equal(result.jobId, jobId); assert.equal(server.submissions, 1);
});

test("prover rejects mismatched status evidence before reporting it or collecting a receipt", async t => {
  const f = fixture(t), seed = writeLegacy(f.root, "http://127.0.0.1:1", true);
  const identity = { ...seed.identity, kind: "step" as const };
  const journal = new FileControllerJournal(join(f.root, "prover-journal"), "prover");
  let pulls = 0;
  for (const change of [{ job_id: jobId2 }, { job_type: "fold" }, { status: "unknown" }, { error: 1 }]) {
    const port = {
      async submit() { throw Error("unexpected submission"); },
      async job() { return { job_id: jobId, job_type: "step", status: "complete", ...change }; },
      async receipt() { pulls++; return null; },
    };
    await assert.rejects(pollProver(journal, port, identity), /invalid prover job status/);
    await assert.rejects(retrieveProverReceipt(journal, port, identity, join(f.root, "lock")), /invalid prover job status/);
  }
  assert.equal(pulls, 0);
  assert.equal(journal.entries().length, 3);
});

test("prover requires its own durable dispatch and receipt claims before irreversible calls", async t => {
  const f = fixture(t), seed = writeLegacy(f.root, "http://127.0.0.1:1", false, "full", false);
  const identity = { ...seed.identity, kind: "step" as const };
  const dir = join(f.root, "prover-journal"), lock = join(f.root, "lock");
  let submits = 0, pulls = 0;
  const port = {
    async submit() { submits++; return jobId; },
    async job() { return { job_id: jobId, job_type: "step", status: "complete" }; },
    async receipt() { pulls++; return Buffer.from("opaque fixture receipt"); },
  };
  const journal = new FileControllerJournal(dir, "prover");
  // Simulate a journal that acknowledges a claim but loses it before readback.
  journal.appendEvent = () => {};
  const input = Buffer.from("fixture proof input");
  await assert.rejects(submitProof(journal, port, identity, input, lock), /dispatch claim was not confirmed/);
  assert.equal(submits, 0);
  const reopened = new FileControllerJournal(dir, "prover");
  await submitProof(reopened, port, identity, input, lock);
  await assert.rejects(retrieveProverReceipt(journal, port, identity, lock), /receipt claim was not confirmed/);
  assert.equal(pulls, 0);
  const append = reopened.appendEvents.bind(reopened);
  reopened.appendEvents = events => {
    if (!events.some(event => event.kind === "prover_receipt")) append(events);
  };
  await assert.rejects(retrieveProverReceipt(reopened, port, identity, lock), /receipt was not confirmed/);
  const after = await retrieveProverReceipt(new FileControllerJournal(dir, "prover"), port, identity, lock);
  assert.equal(after.ready, false);
  assert.equal(after.state.receiptUncertain, true);
  assert.equal(submits, 1);
  assert.equal(pulls, 1);
});

test("O191: a completed lookup cannot authorize the pull of a different restored job", async (t) => {
  const f = fixture(t), seed = writeLegacy(f.root, "http://127.0.0.1:1", true);
  const journal = new FileControllerJournal(join(f.root, "prover-journal"), "prover");
  const original = journal.entries();
  let pulls = 0;
  const port = {
    async submit() { throw Error("unexpected submission"); },
    async job(id: string) {
      assert.equal(id, jobId);
      journal.entries = () => original.map(row => row.kind === "prover_acceptance" ? { ...row, job_id: jobId2 } : row);
      return { job_id: id, job_type: "step", status: "complete" };
    },
    async receipt() { pulls++; return null; },
  };
  await assert.rejects(retrieveProverReceipt(journal, port, { ...seed.identity, kind: "step" }, join(f.root, "lock")),
    /prover job changed during status lookup/);
  assert.equal(journal.entries().length, 3);
  assert.equal(pulls, 0);
});

test("O220: controller appends use one authenticated preflight and one complete readback and retry exact lost replies", () => {
  const backend = retryBackend();
  const events: string[] = [];
  let damage = false;
  const journal = new RemoteControllerJournal({
    request<T>(request: Record<string,unknown>): T {
      events.push(String(request.op));
      const reply = backend.command.request<T>(request);
      if (damage && request.op === "journal-append") {
        const old = backend.objects.get(1)!;
        const raw = Buffer.from(old.data, "base64");
        const changed = Buffer.from(raw.toString().replace("unchanged", "different"));
        assert(!raw.equals(changed));
        backend.objects.set(1, {sequence:1, data:changed.toString("base64"),
          sha256:createHash("sha256").update(changed).digest("hex")});
      }
      return reply;
    },
  });
  const read = "journal-read", append = "journal-append";
  journal.appendEvents(["unchanged","second"].map(value => ({kind:"test_event",data:{value}})));
  assert.deepEqual(events.splice(0), [read,append,append,read]);
  backend.loseAck(3);
  assert.throws(() => journal.appendEvent("test_event",{value:"third"}),/lost journal acknowledgment/);
  assert.deepEqual(events.splice(0), [read,append]);
  assert.deepEqual(retryValues(journal),["unchanged","second","third"]);
  assert.deepEqual(events.splice(0),[read,read]);
  backend.failReadAt(3);
  assert.throws(() => journal.appendEvent("test_event",{value:"fourth"}),/readback failure/);
  assert.deepEqual(events.splice(0),[read]);
  assert.equal(backend.objects.size,3);
  damage = true;
  assert.throws(() => journal.appendEvent("test_event",{value:"fourth"}),/prefix|digest|frame|checksum/);
  assert.deepEqual(events.splice(0), [read,append,read]);
  assert.throws(() => journal.entries(), /prefix|digest|frame|checksum/);
  assert.deepEqual(events, [read]);
});
