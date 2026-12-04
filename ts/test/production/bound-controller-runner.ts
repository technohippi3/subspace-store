/** TypeScript attended-controller test process with a recording native stand-in.
 * It owns only temporary test identities and never invokes Python. */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { attendedRunnerConfig, parseAttendedControllerCommand, runAttendedController } from "../../src/controller-runner.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { ControllerError } from "../../src/controller/errors.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import type { ControllerPorts } from "../../src/controller/ports.ts";
import { BatchDatabase } from "../../src/controller/database.ts";
import { checkpoint, local, put, staticPreparation } from "./controller-port-fixture.ts";
import { strictJson } from "../../src/controller/json.ts";
import { boundedResponseBody } from "../../src/controller/http.ts";
import { maximumReceiptBytes } from "../../src/controller/prover.ts";
import { RecordingNative } from "./controller-rebuild-fixture.ts";

const [mode, url, tokenFile, database, , testRoot, runnerConfigFile, ...commandArguments] = process.argv.slice(2);
if (!mode || !url || !tokenFile || !database || !testRoot || !runnerConfigFile) throw Error("usage: bound-controller-runner.ts mode url token-file database journal-directory root runner-config command...");
const runnerConfig = attendedRunnerConfig(strictJson(readFileSync(runnerConfigFile, "utf8")));
const command = parseAttendedControllerCommand(commandArguments, runnerConfig);
const root = testRoot, journalDirectory = join(root, "controller-journal"), sends = join(root, "mock-subs-sends.jsonl");
mkdirSync(journalDirectory, { recursive: true });
const makeTestJournal = () => new FileControllerJournal(journalDirectory, "runner");
const controllerDatabase = join(root, "controller.db"), proverCommand = command.operation === "prove" || command.operation === "prover-status" || command.operation === "prover-receipt";
let setupBusy = false;
try { new BatchDatabase(controllerDatabase).close(); }
catch (cause) {
  if (!(cause instanceof ControllerError) || cause.code !== "unavailable" || !cause.message.includes("controller busy")) throw cause;
  setupBusy = true;
}
let initialized = true;
if (!setupBusy) {
  try { local(controllerDatabase); } catch { initialized = false; }
  if (!initialized) {
    put(controllerDatabase, checkpoint());
    const seedJournal = makeTestJournal();
    if (!seedJournal.entries().some(event => event.kind === "batch")) seedJournal.append(checkpoint());
  }
}
const certificateMessages = new Map([
  ["n0@space", Buffer.from("attended runner certificate n0")],
  ["n1@space", Buffer.from("attended runner certificate n1")],
]);
const invalidCertificates = new Set(existsSync(join(root, "invalid-certificate-handles")) ? readFileSync(join(root, "invalid-certificate-handles"), "utf8").trim().split("\n").filter(Boolean) : []);
const wrongRecipientCertificates = new Set(existsSync(join(root, "wrong-recipient-certificate-handles")) ? readFileSync(join(root, "wrong-recipient-certificate-handles"), "utf8").trim().split("\n").filter(Boolean) : []);
const certificateRecipients = new Map([
  ["n0@space", "5120" + "1".padStart(64, "0")],
  ["n1@space", "5120" + "2".padStart(64, "0")],
]);
const token = readFileSync(tokenFile, "utf8");

const registry = new HttpRegistry(url, Effect.succeed(token)), native = new RecordingNative(root);
const ports: ControllerPorts = {
  registry: {
    boundEntries: true,
    failing: (batch, issuing) => registry.failing(batch, issuing),
    lookup: batch => registry.lookup(batch),
    enter: batch => registry.enter(batch),
    arm: batch => registry.arm(batch),
    close: batch => registry.close(batch),
    order: (batch, oid) => registry.order(batch, oid),
    journalOk: (batch, oid) => registry.journalOk(batch, oid),
    certificateEvidence: batch => registry.certificateEvidence(batch),
    commitmentStatus: batch => registry.commitmentStatus(batch),
    reportCommitment: (batch, revision, observation) => registry.reportCommitment(batch, revision, observation),
    acceptCertificate: (batch, revision, oid, certificateRoot, certificateHeight, message) =>
      registry.acceptCertificate(batch, revision, oid, certificateRoot, certificateHeight, message),
    deliveryStatus: (batch, oid) => registry.deliveryStatus(batch, oid),
    fulfillOrder: (batch, revision, oid, certificateHash, relayRoot, relayHeight, proofHash) =>
      registry.fulfillOrder(batch, revision, oid, certificateHash, relayRoot, relayHeight, proofHash),
  },
  preparation: staticPreparation(),
  delegate: () => Effect.succeed("d".repeat(64) + ":0"),
  height: () => Effect.succeed(native.state().height), release: native,
  broadcast: (space, feeRate) => Effect.gen(function* () {
    appendFileSync(sends, JSON.stringify({ path: `/spaces/${space}/broadcast`, body: { fee_rate: feeRate } }) + "\n", { mode: 0o600 });
    if (mode === "lose-broadcast-answer")
      return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "simulated lost broadcast response" }));
    return { status: 200, body: JSON.stringify({ txid: "a".repeat(64) }) };
  }),
  capture: () => Effect.succeed(null),
  commitment: {
    coreTip: () => Effect.succeed({ height: 210, hash: "b".repeat(64) }),
    spacedTip: () => Effect.succeed({ hash: "b".repeat(64) }),
    transactionPosition: () => Effect.succeed({ height: 50, depth: 160 }),
    commitmentRoot: () => Effect.succeed({ root: "a".repeat(64), height: 50 }),
    newestRootAnchor: () => Effect.succeed(210),
  },
  certificates: {
    anchors: () => Effect.succeed([{ block: { height: 210 } }]),
    message: handle => Effect.gen(function* () {
      const bytes = certificateMessages.get(handle);
      if (!bytes) return yield* Effect.fail(new ControllerError({ code: "invalid", message: "unknown certificate handle" }));
      return new Uint8Array(bytes);
    }),
    verify: message => Effect.sync(() => {
      const row = [...certificateMessages.entries()].find(([, bytes]) => Buffer.from(message).equals(bytes));
      if (!row) return { exitCode: 1, verified: false, zones: [] };
      const [handle] = row;
      if (invalidCertificates.has(handle)) return { exitCode: 1, verified: false, error: "fixture certificate rejected", zones: [] };
      return { exitCode: 0, verified: true, zones: [
        { handle, script_pubkey: wrongRecipientCertificates.has(handle) ? "5120" + "9".padStart(64, "0") : certificateRecipients.get(handle)!, sovereignty: "sovereign" },
        { handle: "@space", commitment_root: "a".repeat(64), commitment_height: 50 },
      ] };
    }),
  },
  prover: {
    async submit(bytes, identity) {
      if (mode === "stop-before-prove") process.exit(7);
      const response = await fetch(new URL("/prove", identity.endpoint), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: bytes, signal: AbortSignal.timeout(5000) });
      if (response.status !== 202) throw Error("prover submission was not accepted");
      const value = await response.json() as { job_id?: unknown };
      if (typeof value.job_id !== "string") throw Error("prover acceptance had no job id");
      return value.job_id;
    },
    async job(jobId, identity) {
      const response = await fetch(new URL(`/jobs/${jobId}`, identity.endpoint), { signal: AbortSignal.timeout(5000) });
      if (response.status === 404) return null;
      if (response.status !== 200) throw Error("job lookup unavailable");
      return response.json();
    },
    async receipt(jobId, identity) {
      if (mode === "stop-before-receipt") process.exit(8);
      const response = await fetch(new URL(`/jobs/${jobId}/receipt`, identity.endpoint), { signal: AbortSignal.timeout(5000) });
      if (response.status === 404) return null;
      if (response.status !== 200) throw Error("prover receipt lookup unavailable");
      if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/octet-stream")) throw Error("invalid prover receipt response");
      return boundedResponseBody(response, maximumReceiptBytes);
    },
  },
};
let error: string | null = null, result: unknown = null;
try {
  const factoryLog = join(root, "journal-factory-calls");
  result = await Effect.runPromise(runAttendedController(command, runnerConfig,
    { database: controllerDatabase, makeJournal: () => {
      appendFileSync(factoryLog, "call\n", { mode: 0o600 });
      return makeTestJournal();
    }, proverLockPath: join(journalDirectory, "prover.lock") }, ports));
} catch (cause) {
  error = cause instanceof Error ? cause.message : String(cause);
}
const sendCount = existsSync(sends) ? readFileSync(sends, "utf8").trim().split("\n").filter(Boolean).length : 0;
if (proverCommand) {
  console.log(JSON.stringify({ prover: error ? null : result, sends: sendCount, error }));
} else if (command.operation === "certify") {
  console.log(JSON.stringify({ certificate: error ? null : result, sends: sendCount, error }));
} else {
  if (error === null && (!result || typeof result !== "object" || !("bid" in result)))
    throw Error("attended controller succeeded without returning a batch");
  const batch = error === null ? result as ReturnType<typeof local> : local(controllerDatabase);
  console.log(JSON.stringify({ bid: batch.bid, state: batch.state, txid: batch.txid, key: batch.entry_key, attempted: batch.attempted, sends: sendCount, error }));
}
