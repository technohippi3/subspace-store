import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { spawnSync } from "node:child_process";
import type { ControllerEvent, ControllerJournal, ReceiptBlobs } from "./journal.ts";
import { json as validateJson, type Json } from "../storage/codec.ts";
import { refuse } from "./errors.ts";

export interface ProofIdentity {
  readonly space: string; readonly commitment: string; readonly kind: "step" | "fold";
  readonly inputDigest: string; readonly endpoint: string; readonly billing: Json;
  readonly jobIdFormat?: "input-sha256";
}
export interface ProverProvider {
  submit(input: Buffer, identity: ProofIdentity): Promise<string>;
  job(jobId: string, identity: ProofIdentity): Promise<unknown | null>;
  /** Pull the destructive provider receipt. Null is only a provider 404. */
  receipt(jobId: string, identity: ProofIdentity): Promise<Buffer | null>;
}
export interface ProverOwnership { readonly active: () => boolean }
export interface ProverReceiptSummary {
  readonly jobId: string; readonly digest: string; readonly bytes: number;
}
export interface ProverState {
  readonly operation: string | null; readonly dispatch: string | null; readonly jobId: string | null;
  readonly uncertain: boolean; readonly reason: string | null;
  readonly receiptClaim: string | null; readonly receipt: ProverReceiptSummary | null;
  readonly receiptUncertain: boolean; readonly receiptReason: string | null;
  readonly receiptIncomplete: boolean;
}
export interface ProverReceiptResult {
  readonly state: ProverState; readonly known: boolean; readonly missing: boolean; readonly ready: boolean;
  readonly jobStatus: string | null; readonly lookupUnavailable?: boolean;
}
export const maximumReceiptBytes = 32 * 1024 * 1024;
export const receiptChunkBytes = 512 * 1024;
const maximumReceiptChunks = Math.ceil(maximumReceiptBytes / receiptChunkBytes);
const proverOutcomeKinds = ["prover_dispatch", "prover_acceptance", "prover_uncertain",
  "prover_receipt_claim", "prover_receipt_chunk", "prover_receipt_blobs", "prover_receipt", "prover_receipt_uncertain"];
function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key]!)}`).join(",")}}`;
  return JSON.stringify(value);
}
function sha256(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function requireOwnership(ownership?: ProverOwnership): void {
  if (ownership && !ownership.active()) refuse("controller ownership ended before the prover outcome settled", "unavailable");
}
function withClaimLock<T>(path: string, work: () => T): T {
  const fd = openSync(path, "a+", 0o600);
  try {
    const result = spawnSync("/usr/bin/flock", ["--exclusive", "3"], { stdio: ["ignore", "pipe", "pipe", fd], timeout: 5_000 });
    if (result.error || result.status !== 0) throw Error("cannot acquire prover dispatch ownership");
    return work();
  } finally { closeSync(fd); }
}
const hex = (value: unknown, length = 64) => typeof value === "string" && new RegExp(`^[0-9a-f]{${length}}$`).test(value);
function jobIdentity(value: unknown, identity: ProofIdentity) {
  if (identity.jobIdFormat === "input-sha256") return value === identity.inputDigest;
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
}
export function proofIdentity(value: unknown): ProofIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("invalid proof operation identity", "invalid");
  const row = value as Record<string, unknown>;
  const fields = Object.keys(row).sort().join();
  if (fields !== "billing,commitment,endpoint,inputDigest,kind,space" &&
      !(fields === "billing,commitment,endpoint,inputDigest,jobIdFormat,kind,space" && row.jobIdFormat === "input-sha256"))
    refuse("invalid proof operation identity", "invalid");
  if (typeof row.space !== "string" || !/^@[a-z0-9][a-z0-9-]{0,62}$/.test(row.space) || !hex(row.commitment) ||
      row.kind !== "step" && row.kind !== "fold" || !hex(row.inputDigest) || typeof row.endpoint !== "string" ||
      row.endpoint.length > 4096) refuse("invalid proof operation identity", "invalid");
  try {
    const endpoint = new URL(String(row.endpoint));
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
        endpoint.pathname !== "/" || endpoint.search || endpoint.hash) throw Error();
  } catch { refuse("invalid prover provider endpoint", "invalid"); }
  try { validateJson(row.billing); } catch { refuse("invalid proof billing context", "invalid"); }
  if (canonical(row.billing as Json).length > 4096) refuse("invalid proof billing context", "invalid");
  return row as unknown as ProofIdentity;
}
export function proofOperation(identity: ProofIdentity): string {
  return sha256(canonical(identity as unknown as Json));
}
function proofLocalOperation(identity: ProofIdentity): string {
  const local = { commitment: identity.commitment, kind: identity.kind, space: identity.space };
  return sha256(canonical(local as Json));
}
function exactEvent(event: ControllerEvent, fields: string | readonly string[]): void {
  const expected = (Array.isArray(fields) ? fields : [fields]).map(value => value.split(",").sort().join());
  if (!expected.includes(Object.keys(event).sort().join()) || event.version !== 1)
    refuse("invalid prover submission history", "invalid");
}
function data(event: ControllerEvent): Record<string, Json> { return event as unknown as Record<string, Json>; }
function receiptBytes(value: unknown, maximum = maximumReceiptBytes): Buffer {
  if (typeof value !== "string" || !value.length || value.length % 4 || value.length > Math.ceil(maximum / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
    refuse("invalid prover receipt history", "invalid");
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.length > maximum || bytes.toString("base64") !== value)
    refuse("invalid prover receipt history", "invalid");
  return bytes;
}
function emptyProverState(): ProverState {
  return { operation: null, dispatch: null, jobId: null, uncertain: false, reason: null,
    receiptClaim: null, receipt: null, receiptUncertain: false, receiptReason: null, receiptIncomplete: false };
}
export function proverState(entries: readonly ControllerEvent[], identity: ProofIdentity, blobs?: ReceiptBlobs): ProverState {
  return readState(entries, identity, blobs);
}
function readState(entries: readonly ControllerEvent[], identity: ProofIdentity, blobs?: ReceiptBlobs, recovered?: Buffer[]): ProverState {
  const local = proofLocalOperation(identity), operations: ControllerEvent[] = [];
  for (const row of entries.filter(event => event.kind === "prover_operation")) {
    exactEvent(row, "identity,kind,operation,seq,version");
    const recorded = proofIdentity(row.identity);
    if (row.operation !== proofOperation(recorded) && row.operation !== proofLocalOperation(recorded))
      refuse("invalid prover operation history", "invalid");
    if (proofLocalOperation(recorded) === local) operations.push(row);
  }
  const candidates = [proofOperation(identity), proofLocalOperation(identity)];
  if (!operations.length && entries.some(event => proverOutcomeKinds.includes(event.kind) &&
      candidates.includes(String(data(event).operation)))) refuse("conflicting prover submission history", "invalid");
  const recordedOperation = operations.length ? String(data(operations[0]!).operation) : null;
  if (recordedOperation && entries.some(event => proverOutcomeKinds.includes(event.kind) &&
      candidates.includes(String(data(event).operation)) && data(event).operation !== recordedOperation))
    refuse("conflicting prover submission history", "invalid");
  const operation = recordedOperation ?? proofOperation(identity), matches = (kind: string) => entries.filter(event => event.kind === kind && data(event).operation === operation);
  const dispatches = matches("prover_dispatch"), acceptances = matches("prover_acceptance"), uncertain = matches("prover_uncertain");
  const claims = matches("prover_receipt_claim"), chunks = matches("prover_receipt_chunk"), receipts = matches("prover_receipt"), receiptUncertain = matches("prover_receipt_uncertain");
  if (operations.length > 1 || dispatches.length > 1 || acceptances.length > 1 || uncertain.length > 1 ||
      claims.length > 1 || receipts.length > 1 || receiptUncertain.length > 1 ||
      !operations.length && (dispatches.length || acceptances.length || uncertain.length || claims.length || chunks.length || receipts.length || receiptUncertain.length) ||
      dispatches.length < acceptances.length || dispatches.length < uncertain.length ||
      !claims.length && (chunks.length || receipts.length || receiptUncertain.length) || receipts.length && receiptUncertain.length ||
      chunks.length && receiptUncertain.length)
    refuse("conflicting prover submission history", "invalid");
  for (const row of operations)
    if (canonical(proofIdentity(row.identity) as unknown as Json) !== canonical(identity as unknown as Json)) refuse("changed prover input under one operation", "invalid");
  for (const row of dispatches) {
    exactEvent(row, ["claimant,dispatch,kind,operation,seq,version", "dispatch,kind,operation,seq,version"]);
    if (Object.hasOwn(row, "claimant") && !hex(row.claimant, 32) || !hex(row.dispatch)) refuse("invalid prover dispatch history", "invalid");
  }
  for (const row of uncertain) {
    exactEvent(row, "kind,operation,reason,seq,version");
    if (typeof row.reason !== "string" || !row.reason.length || row.reason.length > 2000)
      refuse("invalid prover uncertainty history", "invalid");
  }
  for (const row of acceptances) {
    exactEvent(row, "job_id,kind,operation,seq,version");
    if (!jobIdentity(row.job_id, identity)) refuse("invalid prover job identity", "invalid");
  }
  const acceptance = acceptances.length ? String(data(acceptances[0]!).job_id) : null;
  if ((claims.length || chunks.length || receipts.length || receiptUncertain.length) && !acceptance)
    refuse("conflicting prover submission history", "invalid");
  for (const row of claims) {
    exactEvent(row, "claim,claimant,job_id,kind,operation,seq,version");
    if (!hex(row.claim) || !hex(row.claimant, 32) || row.job_id !== acceptance ||
        row.claim !== sha256(`${operation}:${acceptance}:${row.claimant}:receipt`))
      refuse("invalid prover receipt claim history", "invalid");
  }
  const receiptChunks: { index: number; digest: string; bytes: Buffer; seq: number }[] = [];
  const manifests = matches("prover_receipt_blobs");
  if (manifests.length > 1 || manifests.length && (!acceptance || !claims.length || chunks.length || receiptUncertain.length))
    refuse("conflicting prover receipt storage", "invalid");
  const manifest = manifests[0];
  if (manifest) {
    exactEvent(manifest, "blobs,job_id,kind,operation,seq,version");
    if (manifest.job_id !== acceptance || manifest.seq <= claims[0]!.seq ||
        !Array.isArray(manifest.blobs) || !manifest.blobs.length || manifest.blobs.length > maximumReceiptChunks ||
        manifest.blobs.some(value => !hex(value))) refuse("invalid prover receipt blob history", "invalid");
    if (receipts.length && (!Array.isArray(receipts[0]!.chunks) || receipts[0]!.chunks.length !== manifest.blobs.length ||
        receipts[0]!.seq <= manifest.seq)) refuse("invalid prover receipt blob completion", "invalid");
    if (receipts.length) {
      if (!blobs) refuse("prover receipt blob storage unavailable", "unavailable");
      for (const [index, hash] of manifest.blobs.entries()) {
        const piece = blobs.get(operation, index, String(hash));
        if (!piece.length || piece.length > receiptChunkBytes) refuse("invalid prover receipt blob size", "invalid");
        receiptChunks.push({ index, digest: sha256(piece), bytes: piece, seq: manifest.seq });
      }
    }
  }
  let priorIndex = -1;
  for (const row of chunks) {
    exactEvent(row, "data,digest,index,job_id,kind,operation,seq,version");
    if (typeof row.index !== "number" || !Number.isSafeInteger(row.index) || row.index < 0 || row.index >= maximumReceiptChunks || row.index <= priorIndex ||
        row.job_id !== acceptance || receiptChunks.some(chunk => chunk.index === row.index))
      refuse("invalid prover receipt chunk history", "invalid");
    const bytes = receiptBytes(row.data, receiptChunkBytes);
    if (!hex(row.digest) || row.digest !== sha256(bytes)) refuse("invalid prover receipt chunk history", "invalid");
    priorIndex = Number(row.index);
    receiptChunks.push({ index: Number(row.index), digest: String(row.digest), bytes, seq: Number(row.seq) });
  }
  if (receiptChunks.some((chunk, index) => chunk.index !== index)) refuse("incomplete prover receipt chunk history", "invalid");
  let receipt: ProverReceiptSummary | null = null;
  for (const row of receipts) {
    exactEvent(row, ["data,digest,job_id,kind,operation,seq,version", "bytes,chunks,digest,job_id,kind,operation,seq,version"]);
    if (!hex(row.digest) || row.job_id !== acceptance) refuse("invalid prover receipt history", "invalid");
    if (typeof row.data === "string") {
      const bytes = receiptBytes(row.data);
      if (row.digest !== sha256(bytes)) refuse("invalid prover receipt history", "invalid");
      recovered?.push(bytes);
      receipt = { jobId: String(row.job_id), digest: String(row.digest), bytes: bytes.length };
      continue;
    }
    if (typeof row.bytes !== "number" || !Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > maximumReceiptBytes ||
        !Array.isArray(row.chunks) || row.chunks.length !== Math.ceil(Number(row.bytes) / receiptChunkBytes) ||
        row.chunks.length > maximumReceiptChunks || row.chunks.some(chunk => !hex(chunk)))
      refuse("invalid prover receipt completion history", "invalid");
    const expected = row.chunks.map(String);
    if (receiptChunks.length !== expected.length || receiptChunks.some((chunk, index) =>
        chunk.index !== index || chunk.digest !== expected[index] || chunk.seq > Number(row.seq)))
      refuse("invalid prover receipt completion history", "invalid");
    const hash = createHash("sha256"); let total = 0;
    for (const [index, chunk] of receiptChunks.entries()) {
      const remaining = Number(row.bytes) - total;
      if (chunk.bytes.length !== Math.min(receiptChunkBytes, remaining)) refuse("invalid prover receipt completion history", "invalid");
      hash.update(chunk.bytes); total += chunk.bytes.length; recovered?.push(chunk.bytes);
      if (index + 1 === receiptChunks.length && total !== Number(row.bytes)) refuse("invalid prover receipt completion history", "invalid");
    }
    if (total !== Number(row.bytes) || row.digest !== hash.digest("hex")) refuse("invalid prover receipt completion history", "invalid");
    receipt = { jobId: String(row.job_id), digest: String(row.digest), bytes: total };
  }
  for (const row of receiptUncertain) {
    exactEvent(row, "job_id,kind,operation,reason,seq,version");
    if (row.job_id !== acceptance || typeof row.reason !== "string" || !row.reason.length || row.reason.length > 2000)
      refuse("invalid prover receipt uncertainty history", "invalid");
  }
  if (!operations.length) return emptyProverState();
  const dispatch = dispatches.length ? String(data(dispatches[0]!).dispatch) : null;
  const unresolved = !!dispatch && !acceptance, explicit = uncertain.length ? String(data(uncertain[0]!).reason) : null;
  const claim = claims.length ? String(data(claims[0]!).claim) : null;
  const unresolvedReceipt = !!claim && !receipt, explicitReceipt = receiptUncertain.length ? String(data(receiptUncertain[0]!).reason) : null;
  const incompleteReceipt = !receipt && (receiptChunks.length > 0 || !!manifest);
  return { operation, dispatch, jobId: acceptance, uncertain: !acceptance && (unresolved || !!explicit),
    reason: acceptance ? null : explicit ?? (unresolved ? "prover submission outcome uncertain" : null),
    receiptClaim: claim, receipt,
    receiptUncertain: !receipt && (unresolvedReceipt || !!explicitReceipt),
    receiptReason: receipt ? null : incompleteReceipt ? "incomplete prover receipt recovery" :
      explicitReceipt ?? (unresolvedReceipt ? "prover receipt retrieval outcome uncertain" : null),
    receiptIncomplete: incompleteReceipt };
}
export function inspectProver(journal: ControllerJournal, identity: ProofIdentity): ProverState {
  return proverState(journal.entries(), proofIdentity(identity), journal.receiptBlobs);
}

/** Read the metadata and bytes from the same authenticated blob retrieval. */
export function recoveredProof(entries: readonly ControllerEvent[], identityValue: ProofIdentity, blobs?: ReceiptBlobs) {
  const parts: Buffer[] = [];
  const state = readState(entries, proofIdentity(identityValue), blobs, parts);
  return { state, bytes: state.receipt ? Buffer.concat(parts) : null };
}

export function recoveredProverReceipt(entries: readonly ControllerEvent[], identityValue: ProofIdentity, blobs?: ReceiptBlobs): Buffer | null {
  return recoveredProof(entries, identityValue, blobs).bytes;
}

export function recordedProofIdentity(entries: readonly ControllerEvent[], selector: Pick<ProofIdentity, "space" | "commitment" | "kind">): ProofIdentity | null {
  const local = proofLocalOperation(selector as ProofIdentity), matches: ProofIdentity[] = [];
  for (const row of entries.filter(event => event.kind === "prover_operation")) {
    exactEvent(row, "identity,kind,operation,seq,version");
    const recorded = proofIdentity(row.identity);
    if (row.operation !== proofOperation(recorded) && row.operation !== proofLocalOperation(recorded))
      refuse("invalid prover operation history", "invalid");
    if (proofLocalOperation(recorded) === local) matches.push(recorded);
  }
  if (matches.length > 1) refuse("conflicting prover submission history", "invalid");
  return matches[0] ?? null;
}
export async function submitProof(journal: ControllerJournal, provider: ProverProvider, identityValue: ProofIdentity, input: Buffer,
    lockPath: string, ownership?: ProverOwnership): Promise<ProverState> {
  const identity = proofIdentity(identityValue), operation = proofOperation(identity), claimant = randomUUID().replaceAll("-", "");
  if (sha256(input) !== identity.inputDigest) refuse("prover input digest differs", "invalid");
  requireOwnership(ownership);
  const state = withClaimLock(lockPath, () => {
    let current = inspectProver(journal, identity);
    if (current.jobId || current.uncertain || current.dispatch) return { current, acquired: false };
    const recorded = current.operation ?? operation;
    if (!current.operation) journal.appendEvent("prover_operation", { version: 1, operation, identity: identity as unknown as Json });
    const dispatch = sha256(`${recorded}:${claimant}:dispatch`);
    journal.appendEvent("prover_dispatch", { version: 1, operation: recorded, claimant, dispatch });
    current = inspectProver(journal, identity);
    if (current.operation !== recorded || current.dispatch !== dispatch || current.jobId)
      refuse("prover dispatch claim was not confirmed", "unavailable");
    return { current, acquired: true };
  });
  if (!state.acquired) return state.current;
  const recorded = state.current.operation;
  if (!recorded) refuse("missing prover operation history", "invalid");
  let jobId: string;
  requireOwnership(ownership);
  try {
    jobId = await provider.submit(input, identity);
    if (!jobIdentity(jobId, identity)) throw Error("invalid prover job identity");
  }
  catch {
    requireOwnership(ownership);
    try { withClaimLock(lockPath, () => journal.appendEvent("prover_uncertain", { version: 1, operation: recorded, reason: "lost or ambiguous prover submission reply" })); }
    catch { /* The unanswered dispatch claim is itself durable uncertainty. */ }
    return inspectProver(journal, identity);
  }
  requireOwnership(ownership);
  withClaimLock(lockPath, () => journal.appendEvent("prover_acceptance", { version: 1, operation: recorded, job_id: jobId }));
  return inspectProver(journal, identity);
}
export async function pollProver(journal: ControllerJournal, provider: ProverProvider, identity: ProofIdentity, ownership?: ProverOwnership) {
  const state = inspectProver(journal, identity);
  if (!state.jobId) return { state, known: false as const, missing: false as const };
  let value: unknown | null;
  requireOwnership(ownership);
  try { value = await provider.job(state.jobId, proofIdentity(identity)); }
  catch { return { state, known: true as const, missing: false as const, lookupUnavailable: true as const }; }
  requireOwnership(ownership);
  if (value === null) return { state, known: true as const, missing: true as const };
  validatedJobStatus(value, state.jobId, identity);
  return { state, known: true as const, missing: false as const, value };
}
function validatedJobStatus(value: unknown, jobId: string, identity: ProofIdentity): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("invalid prover job status", "invalid");
  const row = value as Record<string, unknown>;
  if (row.job_id !== jobId || row.job_type !== identity.kind || typeof row.status !== "string" ||
      !["pending", "processing", "complete", "failed", "cancelled"].includes(row.status) ||
      Object.hasOwn(row, "error") && row.error !== null && typeof row.error !== "string")
    refuse("invalid prover job status", "invalid");
  return row.status;
}
function receiptCapacityEvents(operation: string, jobId: string, claimant: string, remote: boolean): { kind: string; data: Record<string, Json> }[] {
  const zero = "0".repeat(64), maximumData = "A".repeat(Math.ceil(receiptChunkBytes / 3) * 4);
  const events: { kind: string; data: Record<string, Json> }[] = [{ kind: "prover_receipt_claim", data: { version: 1, operation, job_id: jobId, claimant,
    claim: sha256(`${operation}:${jobId}:${claimant}:receipt`) } }];
  if (remote) events.push({ kind: "prover_receipt_blobs", data: { version: 1, operation, job_id: jobId,
    blobs: Array.from({ length: maximumReceiptChunks }, () => zero) } });
  else for (let index = 0; index < maximumReceiptChunks; index++)
    events.push({ kind: "prover_receipt_chunk", data: { version: 1, operation, job_id: jobId,
      index, digest: zero, data: maximumData } });
  events.push({ kind: "prover_receipt", data: { version: 1, operation, job_id: jobId,
    bytes: maximumReceiptBytes, chunks: Array.from({ length: maximumReceiptChunks }, () => zero), digest: zero } });
  return events;
}
function receiptResult(state: ProverState, ready: boolean, jobStatus: string | null,
    extra: Partial<Pick<ProverReceiptResult, "lookupUnavailable" | "missing">> = {}): ProverReceiptResult {
  return { state, known: !!state.jobId, missing: extra.missing ?? false, ready, jobStatus,
    ...(extra.lookupUnavailable ? { lookupUnavailable: true as const } : {}) };
}
export async function retrieveProverReceipt(journal: ControllerJournal, provider: ProverProvider, identityValue: ProofIdentity,
    lockPath: string, ownership?: ProverOwnership): Promise<ProverReceiptResult> {
  const identity = proofIdentity(identityValue), initial = inspectProver(journal, identity);
  if (!initial.jobId) return receiptResult(initial, false, null);
  if (initial.receipt) return receiptResult(initial, true, null);
  if (initial.receiptClaim || initial.receiptUncertain) return receiptResult(initial, false, null);
  let value: unknown | null;
  requireOwnership(ownership);
  try { value = await provider.job(initial.jobId, identity); }
  catch { return receiptResult(initial, false, null, { lookupUnavailable: true }); }
  requireOwnership(ownership);
  if (value === null) return receiptResult(initial, false, null, { missing: true });
  const status = validatedJobStatus(value, initial.jobId, identity);
  if (status !== "complete") return receiptResult(initial, false, status);
  const claimant = randomUUID().replaceAll("-", "");
  const claim = withClaimLock(lockPath, () => {
    requireOwnership(ownership);
    let current = inspectProver(journal, identity);
    if (current.operation !== initial.operation || current.dispatch !== initial.dispatch || current.jobId !== initial.jobId)
      refuse("prover job changed during status lookup", "unavailable");
    if (!current.jobId || current.receipt || current.receiptClaim || current.receiptUncertain) return { current, acquired: false };
    const recorded = current.operation;
    if (!recorded) refuse("missing prover operation history", "invalid");
    if (!journal.canAppendEvents(receiptCapacityEvents(recorded, current.jobId, claimant, !!journal.receiptBlobs)))
      refuse("insufficient controller journal capacity for prover receipt", "unavailable");
    const expected = sha256(`${recorded}:${current.jobId}:${claimant}:receipt`);
    journal.appendEvent("prover_receipt_claim", { version: 1, operation: recorded, job_id: current.jobId, claimant, claim: expected });
    current = inspectProver(journal, identity);
    if (current.receiptClaim !== expected || current.jobId !== initial.jobId || current.receipt)
      refuse("prover receipt claim was not confirmed", "unavailable");
    return { current, acquired: true };
  });
  if (!claim.acquired) return receiptResult(claim.current, !!claim.current.receipt, status);
  const current = claim.current, recorded = current.operation, jobId = current.jobId;
  if (!recorded || !jobId) refuse("missing prover receipt claim history", "invalid");
  let bytes: Buffer;
  requireOwnership(ownership);
  try {
    const pulled = await provider.receipt(jobId, identity);
    if (!pulled || !Buffer.isBuffer(pulled) || !pulled.length || pulled.length > maximumReceiptBytes)
      throw Error("lost or ambiguous prover receipt reply");
    bytes = pulled;
  } catch {
    requireOwnership(ownership);
    try {
      withClaimLock(lockPath, () => journal.appendEvent("prover_receipt_uncertain", { version: 1, operation: recorded, job_id: jobId,
        reason: "lost or ambiguous prover receipt reply" }));
    } catch { /* The unanswered retrieval claim is itself durable uncertainty. */ }
    return receiptResult(inspectProver(journal, identity), false, status);
  }
  requireOwnership(ownership);
  const events: { kind: string; data: Record<string, Json> }[] = [];
  const digests: string[] = [], blobs: string[] = [];
  for (let offset = 0, index = 0; offset < bytes.length; offset += receiptChunkBytes, index++) {
    const piece = bytes.subarray(offset, Math.min(offset + receiptChunkBytes, bytes.length)), digest = sha256(piece);
    digests.push(digest);
    if (journal.receiptBlobs) {
      requireOwnership(ownership);
      blobs.push(journal.receiptBlobs.put(recorded, index, piece));
    } else events.push({ kind: "prover_receipt_chunk", data: { version: 1, operation: recorded, job_id: jobId,
      index, digest, data: piece.toString("base64") } });
  }
  if (blobs.length) events.push({ kind: "prover_receipt_blobs", data: { version: 1, operation: recorded, job_id: jobId, blobs } });
  events.push({ kind: "prover_receipt", data: { version: 1, operation: recorded, job_id: jobId,
    bytes: bytes.length, chunks: digests, digest: sha256(bytes) } });
  withClaimLock(lockPath, () => {
    requireOwnership(ownership);
    const latest = inspectProver(journal, identity);
    if (latest.receipt) return;
    if (!latest.receiptClaim || latest.receiptClaim !== current.receiptClaim) refuse("missing prover receipt claim history", "invalid");
    journal.appendEvents(events);
  });
  const saved = inspectProver(journal, identity);
  if (saved.receiptClaim !== current.receiptClaim || saved.receipt?.jobId !== jobId ||
      saved.receipt.bytes !== bytes.length || saved.receipt.digest !== sha256(bytes))
    refuse("prover receipt was not confirmed", "unavailable");
  return receiptResult(saved, true, status);
}
