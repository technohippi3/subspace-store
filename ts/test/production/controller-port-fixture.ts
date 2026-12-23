import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect, type Scope } from "effect";
import { BatchDatabase } from "../../src/controller/database.ts";
import { BoundController, type ControllerConfig } from "../../src/controller/issuance.ts";
import { FileControllerJournal } from "../../src/controller/journal.ts";
import { ControllerError } from "../../src/controller/errors.ts";
import { HttpRegistry } from "../../src/controller/registry-client.ts";
import type { Batch } from "../../src/controller/records.ts";
import type { BroadcastAnswer, ControllerPorts } from "../../src/controller/ports.ts";
import type { PreparationPorts } from "../../src/controller/preparation-ports.ts";
import type { Json } from "../../src/storage/codec.ts";
import { credential } from "./entry-http-common.ts";

export const delegate = "d".repeat(64) + ":0";
export const txid = "f".repeat(64);
export function checkpoint(fields: Partial<Batch> = {}): Batch {
  return { bid: "b1", space: "@space", members: ["o1", "o2"], digest: "mock-checkpoint-digest", state: "checkpointed",
    prior_root: null, root: "a".repeat(64), delegate_in: null, fee_rate: null, txid: null, mined_height: null,
    intent: 0, attempted: 0, supersedes: null, answer: null, raw: null, recovery_paused: 0,
    ancestors: null, entry_key: null, release_failed: null, ...fields };
}
export function put(database: string, value: Batch): void {
  const db = new DatabaseSync(database);
  const row = { ...value, members: JSON.stringify(value.members) }, keys = Object.keys(row) as (keyof typeof row)[];
  try {
    db.prepare(`insert or replace into batches(${keys.join(",")}) values(${keys.map(() => "?").join(",")})`).run(...keys.map(key => row[key]));
  } finally { db.close(); }
}
export function local(database: string): Batch {
  const db = new DatabaseSync(database, { readOnly: true });
  try { const row = db.prepare("select * from batches where bid='b1'").get()!;
    return { ...row, members: JSON.parse(String(row.members)) } as unknown as Batch;
  } finally { db.close(); }
}
export class FaultJournal extends FileControllerJournal {
  down = false;
  afterAppend: ((value: Batch) => void) | undefined;
  override entries() {
    if (this.down) throw new ControllerError({ code: "unavailable", message: "simulated controller journal outage" });
    return super.entries();
  }
  appendDown = false;
  commitmentObservationDown = false;
  certificateVerificationDown = false;
  verifiedDeliveryDown = false;
  publicationDown = false;
  override append(value: Batch): void {
    if (this.appendDown) throw new ControllerError({ code: "unavailable", message: "simulated controller journal append outage" });
    super.append(value); this.afterAppend?.(value);
  }
  override appendEvent(kind: string, data: Readonly<Record<string, Json>>): void {
    if (kind === "commitment_observation" && this.commitmentObservationDown)
      throw new ControllerError({ code: "unavailable", message: "simulated commitment observation journal outage" });
    if (kind === "certificate_verification" && this.certificateVerificationDown)
      throw new ControllerError({ code: "unavailable", message: "simulated certificate verification journal outage" });
    if (kind === "verified_delivery" && this.verifiedDeliveryDown)
      throw new ControllerError({ code: "unavailable", message: "simulated verified delivery journal outage" });
    if (kind === "publication" && this.publicationDown)
      throw new ControllerError({ code: "unavailable", message: "simulated publication journal outage" });
    super.appendEvent(kind, data);
  }
}
export function staticPreparation(): PreparationPorts {
  const commitmentRoot = "a".repeat(64), scripts = { n0: "5120" + "1".padStart(64, "0"), n1: "5120" + "2".padStart(64, "0") } as Record<string, string>;
  const handle = (name: string) => ({ name, script_pubkey: scripts[name] ?? scripts.n0, status: "committed", commitment_root: commitmentRoot,
    commitment_idx: 0, publish_status: null, parked: false });
  const page = (filter: "staged" | "committed", n = 1) => {
    const handles = filter === "committed" && n === 1 ? [handle("n0"), handle("n1")] : [];
    return { handles, total: filter === "committed" ? 2 : 0, page: n, per_page: 100, total_pages: filter === "committed" ? 1 : 0 };
  };
  const unused = (message: string) => () => Effect.fail(new ControllerError({ code: "unavailable", message }));
  return { registry: { inspect: unused("unused preparation inspection"), converted: unused("unused preparation conversion"), batchable: unused("unused preparation batching"), pending: unused("unused preparation pending") },
    native: { pipeline: () => Effect.succeed({ has_pending: true, staged_count: 0, commitment_idx: 0, root: commitmentRoot, txid: null,
      pending_proofs: 0, proof_index: 0, proving_job_active: false, proof_total: null,
      steps: { local: "complete", proving: "skipped", broadcast: "pending", confirmed: "pending", finalized: "pending", published: "pending" } }),
      page: (_space, n, filter) => Effect.succeed(page(filter, n)), handle: (_space, label) => Effect.succeed(label in scripts ? handle(label) : null),
      sync: unused("unused preparation sync"), park: unused("unused preparation parking"), commit: unused("unused preparation commit") },
    chainRoot: () => Effect.succeed(null) };
}
export function kernel(root: string, origin = "http://127.0.0.1:1") {
  const database = join(root, "controller.db"), directory = join(root, "controller-journal"); mkdirSync(directory);
  new BatchDatabase(database).close(); put(database, checkpoint());
  const journal = new FaultJournal(directory); journal.append(checkpoint());
  const calls = { broadcasts: 0, captures: 0, answer: { status: 200, body: JSON.stringify({ txid }) } as BroadcastAnswer,
    captureError: false, broadcastError: false, beforeArm: undefined as (() => void) | undefined, afterArm: undefined as (() => void) | undefined, readbacks: 0, commitmentLost: false, mempool: null as null | { txid: string; location: "mempool" | "mempool_spend_without_root" }, wallet: [] as { txid: string; blockHeight: number | null; rootSeen: boolean; events: null }[] };
  const registry = new HttpRegistry(origin, Effect.succeed(credential));
  const commitmentRoot = "a".repeat(64), scripts = { n0: "5120" + "1".padStart(64, "0"), n1: "5120" + "2".padStart(64, "0") } as Record<string, string>;
  const handle = (name: string) => ({ name, script_pubkey: scripts[name] ?? scripts.n0, status: "committed", commitment_root: commitmentRoot,
    commitment_idx: 0, publish_status: null, parked: false });
  const page = (filter: "staged" | "committed") => {
    const handles = filter === "committed" ? [handle("n0"), handle("n1")] : [];
    return { handles, total: handles.length, page: 1, per_page: 100, total_pages: Math.ceil(handles.length / 100) };
  };
  const preparation: PreparationPorts = {
    registry: {
      inspect: () => Effect.fail(new ControllerError({ code: "unavailable", message: "preparation inspection unused in issuance fixture" })),
      converted: () => Effect.fail(new ControllerError({ code: "unavailable", message: "preparation conversion unused in issuance fixture" })),
      batchable: () => Effect.fail(new ControllerError({ code: "unavailable", message: "preparation batching unused in issuance fixture" })),
      pending: () => Effect.fail(new ControllerError({ code: "unavailable", message: "preparation pending unused in issuance fixture" })),
    },
    native: {
      pipeline: () => Effect.succeed({ has_pending: true, staged_count: 0, commitment_idx: 0, root: calls.commitmentLost ? "c".repeat(64) : commitmentRoot, txid: null,
        pending_proofs: 0, proof_index: 0, proving_job_active: false, proof_total: null,
        steps: { local: "complete", proving: "skipped", broadcast: "pending", confirmed: "pending", finalized: "pending", published: "pending" } }),
      page: (_space, n, filter) => Effect.succeed(n === 1 ? page(filter) : { handles: [], total: filter === "committed" ? 2 : 0, page: n, per_page: 100, total_pages: filter === "committed" ? 1 : 0 }),
      handle: (_space, label) => Effect.succeed(label in scripts ? handle(label) : null),
      sync: () => Effect.fail(new ControllerError({ code: "unavailable", message: "preparation sync unused in issuance fixture" })),
      park: () => Effect.fail(new ControllerError({ code: "unavailable", message: "preparation parking unused in issuance fixture" })),
      commit: () => Effect.fail(new ControllerError({ code: "unavailable", message: "preparation commit unused in issuance fixture" })),
    },
    chainRoot: () => Effect.succeed(null),
  };
  const ports: ControllerPorts = {
    registry: { boundEntries: true, failing: (b, issuing) => registry.failing(b, issuing), lookup: b => registry.lookup(b), enter: b => registry.enter(b),
      close: b => registry.close(b), order: (b, id) => registry.order(b, id), journalOk: (b, id) => registry.journalOk(b, id), certificateEvidence: b => registry.certificateEvidence(b),
      commitmentStatus: b => registry.commitmentStatus(b), reportCommitment: (b, revision, observation) => registry.reportCommitment(b, revision, observation),
      acceptCertificate: (b, revision, oid, root, height, message) => registry.acceptCertificate(b, revision, oid, root, height, message),
      deliveryStatus: (b, oid) => registry.deliveryStatus(b, oid),
      fulfillOrder: (b, revision, oid, certificateHash, relayRoot, relayHeight, proofHash) =>
        registry.fulfillOrder(b, revision, oid, certificateHash, relayRoot, relayHeight, proofHash),
      arm: b => Effect.gen(function* () { calls.beforeArm?.(); const answer = yield* registry.arm(b); calls.afterArm?.(); return answer; }) },
    height: () => Effect.succeed(10), delegate: () => Effect.succeed(delegate), broadcast: () => Effect.gen(function* () {
      calls.broadcasts++; if (calls.broadcastError) return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "simulated lost broadcast response" }));
      return calls.answer;
    }), capture: () => Effect.gen(function* () { calls.captures++; if (calls.captureError) return yield* Effect.fail(new ControllerError({ code: "unavailable", message: "simulated capture failure" })); return { txid, raw: "010203", ancestors: [["e".repeat(64), "040506"]] }; }),
    preparation,
    readback: {
      onchainCommitment: () => Effect.succeed(null), liveDelegate: () => Effect.succeed(null),
      mempoolSpendWithRoot: () => Effect.sync(() => calls.mempool), walletSpendWithRoot: () => Effect.sync(() => calls.wallet),
      commitStatus: () => Effect.sync(() => { calls.readbacks++; return null; }),
    },
  };
  const config: ControllerConfig = { database, makeJournal: () => journal };
  return { database, directory, journal, config, ports, calls };
}
export type Kernel = ReturnType<typeof kernel>;
export function using<A, E>(f: Kernel, work: (controller: BoundController) => Effect.Effect<A, E, Scope.Scope>) {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const controller = yield* BoundController.open(f.config, f.ports); return yield* work(controller);
  })));
}
export function sends(root: string): number {
  try { return readFileSync(join(root, "controller-sends.jsonl"), "utf8").trim().split("\n").filter(Boolean).length; }
  catch { return 0; }
}
