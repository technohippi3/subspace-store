import { createHash } from "node:crypto";
import { SINGLE_USE } from "../http-client.ts";
import { channel } from "node:diagnostics_channel";
import { Effect } from "effect";
import { checked, ControllerError, refuse } from "./errors.ts";
import { entryPayload, hash, outpoint, type Batch } from "./records.ts";
import type { ArmReceipt, CertificateAcceptanceReceipt, CertificateEvidence, CommitmentObservationFacts, CommitmentReceipt, DeliveryStatusReceipt, EntryReceipt, FulfillmentReceipt, Lookup, OrderBinding, OrderJournalEvidence, RegistryPort, Result, SupersessionProofInput, SupersessionReceipt } from "./ports.ts";
import { orderBinding } from "./rebuild-records.ts";
import { strictJson } from "./json.ts";
import { canonicalHandle, validP2tr } from "../recipient.ts";
import { ORDER_STATUSES, type OrderStatus } from "../order.ts";

function shape(value: unknown, fields: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join() !== fields.split(",").sort().join())
    refuse("invalid controller registry response fields", "invalid");
}
export function entryReceipt(value: unknown, b: Batch, lookup = false, arm = false): Lookup | ArmReceipt {
  if (lookup && value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).join() === "found" &&
      (value as { found: unknown }).found === false) return { found: false };
  shape(value, "found,entry,root,oids,phase,delegate,acknowledged,batchable" + (arm ? ",granted" : ""));
  if (value.found !== true || value.entry !== b.entry_key || value.root !== b.root || !Array.isArray(value.oids) ||
      value.oids.length !== b.members.length || value.oids.some((id, i) => id !== b.members[i]) ||
      typeof value.acknowledged !== "boolean" || typeof value.batchable !== "boolean" ||
      !["open", "closed", "armed"].includes(String(value.phase))) refuse("mismatched controller entry response", "invalid");
  if (value.phase === "armed" ? !outpoint(value.delegate) : value.delegate !== null)
    refuse("invalid controller entry delegate", "invalid");
  if (value.phase === "closed" && value.batchable) refuse("closed controller entry is batchable", "invalid");
  if (arm && (value.phase !== "armed" || value.delegate !== b.delegate_in || typeof value.granted !== "boolean" ||
      value.granted && !value.acknowledged)) refuse("invalid exclusive controller arm response", "invalid");
  return structuredClone(value) as unknown as EntryReceipt | ArmReceipt;
}

function safeHeight(value: unknown, tip: number, nullable: boolean): value is number | null {
  return (value === null && nullable) || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= tip);
}
function commitmentReceipt(value: unknown, binding: { entry: string; root: string; oids: readonly string[]; delegate: string },
    report?: { expectedRevision: number; observation: CommitmentObservationFacts }): CommitmentReceipt {
  shape(value, "entry,root,oids,delegate,revision,observation,acknowledged");
  const row = value as Record<string, unknown>;
  if (row.entry !== binding.entry || row.root !== binding.root || row.delegate !== binding.delegate ||
      !Array.isArray(row.oids) || row.oids.length !== binding.oids.length || row.oids.some((oid, index) => oid !== binding.oids[index]) ||
      typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 0 ||
      typeof row.acknowledged !== "boolean") refuse("invalid or mismatched commitment receipt", "invalid");
  if (row.observation === null) {
    if (row.revision !== 0 || report) refuse("missing commitment observation", "invalid");
    return structuredClone(value) as unknown as CommitmentReceipt;
  }
  shape(row.observation, "txid,tipHeight,tipHash,minedHeight,rootHeight,anchorHeight,phase,depth,covered");
  const o = row.observation as Record<string, unknown>;
  if (!hash(o.txid) || !hash(o.tipHash) || typeof o.tipHeight !== "number" || !Number.isSafeInteger(o.tipHeight) || o.tipHeight < 0 ||
      !safeHeight(o.minedHeight, o.tipHeight, true) || !safeHeight(o.rootHeight, o.tipHeight, true) || !safeHeight(o.anchorHeight, o.tipHeight, true) ||
      o.rootHeight !== null && o.rootHeight !== o.minedHeight) refuse("invalid commitment observation receipt", "invalid");
  const depth = o.minedHeight === null ? null : (o.tipHeight as number) - (o.minedHeight as number);
  const phase = depth === null ? "broadcast" : depth >= 150 && o.rootHeight === o.minedHeight ? "final" : "mined";
  const covered = phase === "final" && o.anchorHeight !== null && (o.anchorHeight as number) - (o.minedHeight as number) >= 144;
  if (o.phase !== phase || o.depth !== depth || o.covered !== covered || row.revision < 1)
    refuse("inconsistent commitment phase receipt", "invalid");
  if (report && (row.revision !== report.expectedRevision + 1 ||
      Object.entries(report.observation).some(([key, fact]) => o[key] !== fact))) refuse("commitment report acknowledgment differs", "invalid");
  return structuredClone(value) as unknown as CommitmentReceipt;
}
function commitmentBinding(b: Batch) {
  if (!outpoint(b.delegate_in)) refuse("controller commitment has no bound delegate", "invalid");
  return { ...entryPayload(b), delegate: b.delegate_in };
}

function supersessionReceipt(value: unknown, b: Batch): SupersessionReceipt {
  shape(value, "entry,proof,conflicted,acknowledged");
  const row = value as Record<string, unknown>;
  if (row.entry !== b.entry_key || typeof row.conflicted !== "boolean" || typeof row.acknowledged !== "boolean") {
    refuse("invalid or mismatched supersession receipt", "invalid");
  }
  if (row.proof !== null) {
    shape(row.proof, "version,entry,revision,txid,conflictTxid,blockHash,height,tipHeight,tipHash,active");
    const p = row.proof as Record<string, unknown>;
    if (p.version !== 1 || p.entry !== b.entry_key ||
        typeof p.revision !== "number" || !Number.isSafeInteger(p.revision) || p.revision < 1 ||
        p.txid !== b.txid || !hash(p.txid) || !hash(p.conflictTxid) || p.conflictTxid === p.txid ||
        !hash(p.blockHash) || !hash(p.tipHash) ||
        typeof p.height !== "number" || !Number.isSafeInteger(p.height) || p.height < 0 ||
        typeof p.tipHeight !== "number" || !Number.isSafeInteger(p.tipHeight) || p.tipHeight < 0 ||
        (p.tipHeight as number) - (p.height as number) + 1 < 6 || typeof p.active !== "boolean") {
      refuse("invalid supersession proof receipt", "invalid");
    }
  }
  return structuredClone(value) as unknown as SupersessionReceipt;
}
function certificateReceipt(value: unknown, b: Batch, revision: number, oid: string, certificateRoot: string,
    certificateHeight: number, message: Uint8Array): CertificateAcceptanceReceipt {
  shape(value, "oid,entry,revision,certificateRoot,certificateHeight,hash,length,acknowledged");
  const row = value as Record<string, unknown>, digest = createHash("sha256").update(message).digest("hex");
  if (row.oid !== oid || row.entry !== b.entry_key || row.revision !== revision || row.certificateRoot !== certificateRoot ||
      row.certificateHeight !== certificateHeight || row.hash !== digest || row.length !== message.length ||
      typeof row.acknowledged !== "boolean") refuse("invalid or mismatched certificate receipt", "invalid");
  return structuredClone(value) as unknown as CertificateAcceptanceReceipt;
}

/** One record per registry failure reported only as "controller registry response
 * unavailable". Publishing is inert without a subscriber. A record carries no
 * credential, origin, order identifier, query or response bytes. */
export interface RegistryUnavailable {
  readonly route: string; readonly phase: "request" | "body" | "decode"; readonly elapsedMs: number;
  readonly status: number | null; readonly error: string; readonly cause: string | null; readonly code: string | null;
}
export const registryUnavailable = channel("subspace.controller.registry-unavailable");
export function registryRoute(path: string): string {
  return path.split("?")[0]!.replace(/^\/operator\/orders\/[^/]+/, "/operator/orders/:order");
}
function failureCode(value: unknown): string | null {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : null;
}
function errorName(value: unknown): string | null {
  return value instanceof Error && /^[A-Za-z]{1,64}$/.test(value.name) ? value.name : null;
}

export class HttpRegistry implements RegistryPort {
  readonly boundEntries = true;
  private readonly origin: string;
  private readonly credential: Result<string>;
  private readonly timeout: number;
  constructor(origin: string, credential: Result<string>, timeout = 30_000) {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
        url.protocol === "http:" && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
        !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 120_000) refuse("invalid controller registry origin", "invalid");
    this.origin = url.origin; this.credential = credential; this.timeout = timeout;
  }
  private request(path: string, payload?: unknown): Result<unknown> {
    const self = this;
    return Effect.gen(function* () {
      const credential = yield* self.credential;
      let phase: RegistryUnavailable["phase"] = "request", status: number | null = null, started = 0;
      return yield* Effect.tryPromise({ try: async () => {
        if (credential.length < 32 || credential.length > 4096 || /\s/.test(credential)) refuse("invalid controller operator credential", "invalid");
        started = performance.now();
        const response = await fetch(self.origin + path, { method: payload === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(self.timeout),
          headers: { ...SINGLE_USE, Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
        status = response.status; phase = "body";
        const chunks: Uint8Array[] = []; let size = 0;
        if (response.body) {
          const reader = response.body.getReader();
          try {
            while (true) { const part = await reader.read(); if (part.done) break;
              size += part.value.length; if (size > 1024 * 1024) { await reader.cancel(); refuse("controller registry response too large", "invalid"); }
              chunks.push(part.value);
            }
          } finally { reader.releaseLock(); }
        }
        phase = "decode";
        if (response.status !== 200) refuse("controller registry operation refused", response.status >= 500 ? "unavailable" : "refused");
        return strictJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      }, catch: error => {
        if (error instanceof ControllerError) return error;
        if (registryUnavailable.hasSubscribers) {
          const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
          registryUnavailable.publish({ route: registryRoute(path), phase, elapsedMs: Math.round(performance.now() - started), status,
            error: errorName(error) ?? "unknown", cause: errorName(cause),
            code: failureCode((cause as { code?: unknown } | undefined)?.code) ?? failureCode((error as { code?: unknown }).code) } satisfies RegistryUnavailable);
        }
        return new ControllerError({ code: "unavailable", message: "controller registry response unavailable" });
      } });
    });
  }
  lookup(b: Batch): Result<Lookup> {
    const self = this; return Effect.gen(function* () {
      const payload = yield* checked("entry payload", () => entryPayload(b));
      const value = yield* self.request("/operator/issuance-entries/lookup", payload);
      return yield* checked("validate entry receipt", () => entryReceipt(value, b, true));
    });
  }
  enter(b: Batch): Result<EntryReceipt> {
    const self = this; return Effect.gen(function* () {
      const payload = yield* checked("entry payload", () => entryPayload(b));
      const raw = yield* self.request("/operator/issuance-entries", payload);
      return yield* checked("validate created entry", () => {
        const value = entryReceipt(raw, b);
        if (!value.found) return refuse("controller entry creation returned absence", "invalid"); return value;
      });
    });
  }
  arm(b: Batch): Result<ArmReceipt> {
    const self = this; return Effect.gen(function* () {
      const payload = yield* checked("arm payload", () => ({ ...entryPayload(b), delegate: b.delegate_in }));
      const raw = yield* self.request("/operator/issuance-entries/arm", payload);
      return yield* checked("validate arm receipt", () => entryReceipt(raw, b, false, true) as ArmReceipt);
    });
  }
  close(b: Batch): Result<EntryReceipt> {
    const self = this; return Effect.gen(function* () {
      const payload = yield* checked("close payload", () => entryPayload(b));
      const raw = yield* self.request("/operator/issuance-entries/close", payload);
      return yield* checked("validate closure receipt", () => {
        const value = entryReceipt(raw, b);
        if (!value.found || value.phase !== "closed") refuse("controller entry was not closed; locks retained"); return value;
      });
    });
  }
  order(b: Batch, oid: string): Result<OrderBinding> {
    const self = this; return Effect.gen(function* () {
      yield* checked("validate requested member", () => { if (!b.members.includes(oid)) refuse("unknown controller member", "invalid"); });
      const value = yield* self.request(`/operator/orders/${oid}`);
      return yield* checked("validate order binding", () => orderBinding(value, b, oid));
    });
  }
  journalOk(b: Batch, oid: string): Result<OrderJournalEvidence> {
    const self = this; return Effect.gen(function* () {
      yield* checked("validate journal member", () => { if (!b.members.includes(oid)) refuse("unknown controller member", "invalid"); });
      const raw = yield* self.request(`/operator/orders/${oid}/journal`, {});
      return yield* checked("validate order journal response", () => {
        shape(raw, "acknowledged,status,certificateValid,certificateRevision,commitmentRevision,certificateAcknowledged");
        const revision = (value: unknown, minimum: number, name: string) => (value === null) ||
          (typeof value === "number" && Number.isSafeInteger(value) && value >= minimum) ||
          refuse(`invalid order journal ${name}`, "invalid");
        if (typeof raw.acknowledged !== "boolean" || typeof raw.certificateAcknowledged !== "boolean" ||
            !ORDER_STATUSES.includes(raw.status as OrderStatus) || typeof raw.certificateValid !== "boolean" ||
            !revision(raw.certificateRevision, 1, "certificate revision") || !revision(raw.commitmentRevision, 0, "commitment revision"))
          refuse("invalid order journal evidence", "invalid");
        return structuredClone(raw) as unknown as OrderJournalEvidence;
      });
    });
  }
  inspect(oid: string): Result<OrderBinding> {
    const self = this; return Effect.gen(function* () {
      yield* checked("validate inspected order", () => { if (!/^o[1-9][0-9]{0,15}$/.test(oid)) refuse("invalid preparation order", "invalid"); });
      const raw = yield* self.request(`/operator/orders/${oid}`);
      return yield* checked("validate preparation order", () => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("invalid preparation order response", "invalid");
        const row = raw as Record<string, unknown>;
        if (row.oid !== oid || !canonicalHandle(row.name) || !validP2tr(row.recipient_spk) || !ORDER_STATUSES.includes(row.status as OrderStatus))
          refuse("invalid preparation order binding", "invalid");
        return { oid, name: row.name, recipient_spk: row.recipient_spk, status: row.status as OrderStatus };
      });
    });
  }
  converted(): Result<readonly string[]> {
    const self = this; return Effect.gen(function* () {
      const observed = yield* self.request("/operator/observe", {});
      yield* checked("validate preparation observation", () => { shape(observed, "observed"); if (observed.observed !== true) refuse("preparation observation unavailable"); });
      const raw = yield* self.request("/operator/orders?status=converted");
      return yield* checked("validate converted preparation list", () => {
        shape(raw, "orders");
        if (!Array.isArray(raw.orders) || raw.orders.length > 10_000 || raw.orders.some(id => typeof id !== "string" || !/^o[1-9][0-9]{0,15}$/.test(id)) ||
            new Set(raw.orders).size !== raw.orders.length) refuse("invalid converted order list", "invalid");
        return [...raw.orders] as string[];
      });
    });
  }
  batchable(oid: string): Result<boolean> {
    const self = this; return Effect.gen(function* () {
      yield* checked("validate preparation member", () => { if (!/^o[1-9][0-9]{0,15}$/.test(oid)) refuse("invalid preparation member", "invalid"); });
      const raw = yield* self.request(`/operator/orders/${oid}/batch-entry`, {});
      return yield* checked("validate batchable preparation member", () => {
        shape(raw, "batch_entry,issuing_recheck");
        if (typeof raw.batch_entry !== "boolean" || typeof raw.issuing_recheck !== "boolean") refuse("invalid preparation member receipt", "invalid");
        return raw.batch_entry;
      });
    });
  }
  pending(oids: readonly string[], intent?: string): Result<boolean> {
    return this.pendingRequest("/operator/pending", oids, intent);
  }
  pendingReceipt(oids: readonly string[], intent: string): Result<boolean> {
    return this.pendingRequest("/operator/pending/receipt", oids, intent);
  }
  private pendingRequest(path: string, oids: readonly string[], intent?: string): Result<boolean> {
    const self = this; return Effect.gen(function* () {
      const raw = yield* self.request(path, { oids, intent });
      return yield* checked("confirm pending preparation receipt", () => {
        shape(raw, intent === undefined ? "acknowledged" : "acknowledged,intent");
        if (typeof raw.acknowledged !== "boolean" || raw.intent !== intent) refuse("invalid pending preparation receipt", "invalid");
        return raw.acknowledged;
      });
    });
  }

  certificateEvidence(b: Batch): Result<CertificateEvidence> {
    const self = this; return Effect.gen(function* () {
      const binding = commitmentBinding(b), raw = yield* self.request("/operator/certificates/lookup", binding);
      return yield* checked("validate certificate evidence receipt", () => {
        shape(raw, "entry,revision,acknowledged,members");
        if (raw.entry !== b.entry_key || typeof raw.revision !== "number" || !Number.isSafeInteger(raw.revision) || raw.revision < 0 ||
            typeof raw.acknowledged !== "boolean" || !Array.isArray(raw.members) || raw.members.length !== b.members.length)
          refuse("invalid or mismatched certificate evidence", "invalid");
        for (const [index, member] of raw.members.entries()) {
          shape(member, "oid,status,certificateValid,certificateAcknowledged");
          if (member.oid !== b.members[index] || !ORDER_STATUSES.includes(member.status as OrderStatus) ||
              typeof member.certificateValid !== "boolean" || typeof member.certificateAcknowledged !== "boolean")
            refuse("invalid certificate member evidence", "invalid");
        }
        return structuredClone(raw) as unknown as CertificateEvidence;
      });
    });
  }
  commitmentStatus(b: Batch): Result<CommitmentReceipt> {
    const self = this; return Effect.gen(function* () {
      const binding = commitmentBinding(b), raw = yield* self.request("/operator/commitments/lookup", binding);
      return yield* checked("validate commitment status receipt", () => {
        const receipt = commitmentReceipt(raw, binding);
        if (receipt.observation && receipt.observation.txid !== b.txid) refuse("commitment transaction differs from controller", "invalid");
        return receipt;
      });
    });
  }
  acceptCertificate(b: Batch, revision: number, oid: string, certificateRoot: string, certificateHeight: number,
      message: Uint8Array): Result<CertificateAcceptanceReceipt> {
    const self = this; return Effect.gen(function* () {
      const binding = yield* checked("certificate binding", () => {
        if (!b.members.includes(oid) || !hash(certificateRoot) || !Number.isSafeInteger(certificateHeight) || certificateHeight < 0 ||
            message.length < 1 || message.length > 1_048_576) refuse("invalid certificate callback", "invalid");
        return commitmentBinding(b);
      });
      const raw = yield* self.request("/operator/certificates", { ...binding, revision, oid, certificateRoot, certificateHeight,
        message_b64: Buffer.from(message).toString("base64") });
      return yield* checked("validate certificate receipt", () => certificateReceipt(raw, b, revision, oid, certificateRoot, certificateHeight, message));
    });
  }

  deliveryStatus(b: Batch, oid: string): Result<DeliveryStatusReceipt> {
    const self = this; return Effect.gen(function* () {
      const binding = yield* checked("delivery status binding", () => {
        if (!b.members.includes(oid)) refuse("unknown controller member", "invalid"); return commitmentBinding(b);
      });
      const raw = yield* self.request("/operator/deliveries/lookup", { ...binding, oid });
      return yield* checked("validate delivery status receipt", () => {
        shape(raw, "oid,entry,revision,certificateHash,fulfilled,acknowledged");
        if (raw.oid !== oid || raw.entry !== b.entry_key || typeof raw.revision !== "number" || !Number.isSafeInteger(raw.revision) ||
            raw.revision < 0 || typeof raw.fulfilled !== "boolean" || typeof raw.acknowledged !== "boolean" ||
            (raw.certificateHash !== null && !hash(raw.certificateHash)) ||
            (raw.acknowledged && (raw.revision === 0 || raw.certificateHash === null)))
          refuse("invalid or mismatched delivery status", "invalid");
        return structuredClone(raw) as unknown as DeliveryStatusReceipt;
      });
    });
  }
  fulfillOrder(b: Batch, revision: number, oid: string, certificateHash: string, relayRoot: string, relayHeight: number,
      proofHash: string): Result<FulfillmentReceipt> {
    const self = this; return Effect.gen(function* () {
      const binding = yield* checked("fulfillment binding", () => {
        if (!b.members.includes(oid) || !Number.isSafeInteger(revision) || revision < 1 || !hash(certificateHash) || !hash(relayRoot) ||
            !Number.isSafeInteger(relayHeight) || relayHeight < 0 || !hash(proofHash)) refuse("invalid fulfillment callback", "invalid");
        return commitmentBinding(b);
      });
      const raw = yield* self.request("/operator/fulfillments", { ...binding, revision, oid, certificateHash, relayRoot, relayHeight, proofHash });
      return yield* checked("validate fulfillment receipt", () => {
        shape(raw, "oid,entry,fulfilled,acknowledged");
        if (raw.oid !== oid || raw.entry !== b.entry_key || raw.fulfilled !== true || typeof raw.acknowledged !== "boolean")
          refuse("invalid or mismatched fulfillment acknowledgment", "invalid");
        return structuredClone(raw) as unknown as FulfillmentReceipt;
      });
    });
  }
  reportCommitment(b: Batch, expectedRevision: number, observation: CommitmentObservationFacts): Result<CommitmentReceipt> {
    const self = this; return Effect.gen(function* () {
      const binding = commitmentBinding(b), report = { expectedRevision, observation };
      yield* checked("validate commitment report transaction", () => {
        if (observation.txid !== b.txid) refuse("commitment transaction differs from controller", "invalid");
      });
      const raw = yield* self.request("/operator/commitments", { ...binding, ...report });
      return yield* checked("validate commitment report receipt", () => commitmentReceipt(raw, binding, report));
    });
  }
  supersessionStatus(b: Batch): Result<SupersessionReceipt> {
    const self = this; return Effect.gen(function* () {
      const binding = commitmentBinding(b), raw = yield* self.request("/operator/supersessions/lookup", binding);
      return yield* checked("validate supersession status receipt", () => supersessionReceipt(raw, b));
    });
  }
  acceptSupersession(b: Batch, proof: SupersessionProofInput): Result<SupersessionReceipt> {
    const self = this; return Effect.gen(function* () {
      const binding = commitmentBinding(b);
      yield* checked("validate supersession submission", () => {
        if (proof.txid !== b.txid || !hash(proof.conflictTxid) || proof.conflictTxid === b.txid ||
            !hash(proof.blockHash) || !hash(proof.tipHash) ||
            !Number.isSafeInteger(proof.revision) || proof.revision < 1 ||
            !Number.isSafeInteger(proof.height) || proof.height < 0 ||
            !Number.isSafeInteger(proof.tipHeight) || proof.tipHeight < 0 ||
            proof.tipHeight - proof.height + 1 < 6 ||
            typeof proof.originalRaw !== "string" || !/^(?:[0-9a-f]{2})+$/.test(proof.originalRaw)) {
          refuse("invalid supersession submission", "invalid");
        }
      });
      const raw = yield* self.request("/operator/supersessions", {
        ...binding,
        revision: proof.revision,
        txid: proof.txid,
        originalRaw: proof.originalRaw,
        conflictTxid: proof.conflictTxid,
        blockHash: proof.blockHash,
        height: proof.height,
        tipHeight: proof.tipHeight,
        tipHash: proof.tipHash,
        rootAbsent: true,
        confirm: binding.entry,
      });
      return yield* checked("validate supersession acceptance receipt", () => {
        const receipt = supersessionReceipt(raw, b);
        if (!receipt.proof || receipt.proof.conflictTxid !== proof.conflictTxid || receipt.proof.revision !== proof.revision) {
          refuse("mismatched supersession acceptance receipt", "invalid");
        }
        return receipt;
      });
    });
  }
  failing(b: Batch, issuing: boolean): Result<readonly string[]> {
    const self = this; return Effect.gen(function* () {
      const observed = yield* self.request("/operator/observe", {});
      yield* checked("validate observation", () => {
        shape(observed, "observed"); if (observed.observed !== true) refuse("controller observation not confirmed", "invalid");
      });
      const failed: string[] = [];
      for (const member of b.members) {
        const value = yield* self.request(`/operator/orders/${member}/batch-entry`, {});
        const valid = yield* checked("validate member recheck", () => {
          shape(value, "batch_entry,issuing_recheck");
          if (typeof value.batch_entry !== "boolean" || typeof value.issuing_recheck !== "boolean") refuse("invalid controller member recheck", "invalid");
          return value[issuing ? "issuing_recheck" : "batch_entry"];
        });
        if (!valid) failed.push(member);
      }
      return failed;
    });
  }
}
