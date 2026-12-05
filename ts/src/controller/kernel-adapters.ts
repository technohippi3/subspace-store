import { Effect } from "effect";
import { SINGLE_USE } from "../http-client.ts";
import { ControllerError } from "./errors.ts";
import type { BroadcastAnswer, CapturedTransaction, CertificatePorts, CertificateVerifierResult, CommitmentChainPorts, ControllerPorts, FulfillmentPorts, PublicationPorts, Result } from "./ports.ts";
import { hash, outpoint } from "./records.ts";
import { boundedResponseBody } from "./http.ts";
import { strictJson } from "./json.ts";
import type { Json } from "../storage/codec.ts";

const unavailable = (message: string) => new ControllerError({ code: "unavailable", message });
function invalid(message: string): never { throw new ControllerError({ code: "invalid", message }); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("invalid kernel adapter response");
  return value as Record<string, unknown>;
}
async function responseText(response: Response, maximum = 1024 * 1024): Promise<string> {
  return (await boundedResponseBody(response, maximum)).toString("utf8");
}
/** Narrow normalized HTTP boundary used by the shipped attended controller.
 * It performs no retries, never follows a redirect, and treats transport
 * failure, including a refused redirect, as unavailable. */
export class HttpKernelAdapter {
  private readonly origin: string;
  constructor(origin: string) { this.origin = origin; }
  private request(path: string, body?: unknown, absent = false): Result<unknown> {
    return Effect.tryPromise({ try: async () => {
      const response = await fetch(new URL(path, this.origin), { method: body === undefined ? "GET" : "POST", redirect: "error",
        signal: AbortSignal.timeout(10_000), headers: { ...SINGLE_USE, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (absent && response.status === 404) return null;
      if (!response.ok) throw Error(`kernel adapter HTTP ${response.status}`);
      return strictJson(await responseText(response));
    }, catch: () => unavailable("kernel adapter response unavailable") });
  }
  private bytes(path: string): Result<Uint8Array> {
    return Effect.tryPromise({ try: async () => {
      const response = await fetch(new URL(path, this.origin), { signal: AbortSignal.timeout(10_000), redirect: "error", headers: SINGLE_USE });
      if (!response.ok) throw Error(`kernel adapter HTTP ${response.status}`);
      return new Uint8Array(await boundedResponseBody(response, 1024 * 1024));
    }, catch: () => unavailable("kernel adapter byte response unavailable") });
  }
  delegate(space: string): Result<string> {
    return this.request(`/spaces/${encodeURIComponent(space)}/delegate`).pipe(Effect.map(value => {
      const row = object(value); if (!outpoint(row.outpoint)) invalid("invalid native delegate"); return row.outpoint;
    }));
  }
  broadcast(space: string, feeRate: number): Result<BroadcastAnswer> {
    return Effect.tryPromise({ try: async () => {
      const response = await fetch(new URL(`/spaces/${encodeURIComponent(space)}/broadcast`, this.origin), { method: "POST", redirect: "error",
        headers: { ...SINGLE_USE, "Content-Type": "application/json" }, body: JSON.stringify({ fee_rate: feeRate }), signal: AbortSignal.timeout(10_000) });
      return { status: response.status, body: await responseText(response) };
    }, catch: () => unavailable("native broadcast response unavailable") });
  }
  capture(space: string, txid: string): Result<CapturedTransaction | null> {
    return this.request(`/spaces/${encodeURIComponent(space)}/transactions/${txid}`, undefined, true).pipe(Effect.map(value => {
      if (value === null) return null;
      const row = object(value);
      if (row.txid !== txid || typeof row.raw !== "string" || !/^[0-9a-f]+$/.test(row.raw) || !Array.isArray(row.ancestors) || row.ancestors.length > 100 ||
          row.ancestors.some(a => !Array.isArray(a) || a.length !== 2 || !hash(a[0]) || typeof a[1] !== "string" || !/^[0-9a-f]*$/.test(a[1])))
        invalid("invalid captured commitment transaction");
      return { txid, raw: row.raw, ancestors: row.ancestors as [string, string][] };
    }));
  }
  height(): Result<number> {
    return this.request("/chain/tip").pipe(Effect.map(value => {
      const row = object(value); if (!Number.isSafeInteger(row.height) || (row.height as number) < 0) invalid("invalid chain height"); return row.height as number;
    }));
  }
  commitment(): CommitmentChainPorts {
    return {
      coreTip: () => this.request("/chain/tip").pipe(Effect.map(value => {
        const row = object(value); if (!Number.isSafeInteger(row.height) || (row.height as number) < 0 || !hash(row.hash)) invalid("invalid core tip");
        return { height: row.height as number, hash: row.hash as string };
      })),
      spacedTip: () => this.request("/chain/spaced-tip").pipe(Effect.map(value => {
        const row = object(value); if (!hash(row.hash)) invalid("invalid spaced tip"); return { hash: row.hash as string };
      })),
      transactionPosition: txid => this.request(`/chain/transactions/${txid}`, undefined, true).pipe(Effect.map(value => {
        if (value === null) return null;
        const row = object(value); if (!Number.isSafeInteger(row.height) || (row.height as number) < 0 || !Number.isSafeInteger(row.depth) || (row.depth as number) < 0) invalid("invalid transaction position");
        return { height: row.height as number, depth: row.depth as number };
      })),
      commitmentRoot: (space, root) => this.request(`/spaces/${encodeURIComponent(space)}/roots/${root}`, undefined, true).pipe(Effect.map(value => {
        if (value === null) return null;
        const row = object(value); if (row.root !== root || !Number.isSafeInteger(row.height) || (row.height as number) < 0) invalid("invalid commitment root position");
        return { root, height: row.height as number };
      })),
      newestRootAnchor: () => this.request("/chain/newest-root-anchor").pipe(Effect.map(value => {
        const row = object(value); if (row.height !== null && (!Number.isSafeInteger(row.height) || (row.height as number) < 0)) invalid("invalid root anchor");
        return row.height as number | null;
      })),
    };
  }
  certificates(): CertificatePorts {
    return {
      anchors: () => this.request("/certificates/anchors") as Result<Json>,
      message: handle => this.bytes(`/certificates/${encodeURIComponent(handle)}/message`),
      verify: (message, anchors) => this.request("/certificates/verify", { message_b64: Buffer.from(message).toString("base64"), anchors }).pipe(Effect.map(value => {
        const row = object(value);
        const negative = row.exitCode === 1 && row.verified === false && typeof row.error === "string";
        const positive = row.exitCode === 0 && row.verified === true && Array.isArray(row.zones);
        if (!Number.isSafeInteger(row.exitCode) || (!negative && !positive)) invalid("invalid certificate verifier response");
        return row as unknown as CertificateVerifierResult;
      })),
    };
  }
  publication(): PublicationPorts {
    return {
      publish: (space, labels) => this.request(`/spaces/${encodeURIComponent(space)}/publish`, { handles: [...labels] }).pipe(Effect.map(value => {
        const row = object(value);
        if (!Number.isSafeInteger(row.handles_published) || (row.handles_published as number) < 0 ||
            !Number.isSafeInteger(row.remaining) || (row.remaining as number) < 0) invalid("invalid native publication response");
      })),
      status: (space, label) => this.request(`/spaces/${encodeURIComponent(space)}/handles/${encodeURIComponent(label)}`).pipe(Effect.map(value => {
        const row = object(value);
        if (row.publish_status !== null && typeof row.publish_status !== "string") invalid("invalid native publication status");
        return { publish_status: row.publish_status as string | null };
      })),
    };
  }
  fulfillment(): FulfillmentPorts {
    return {
      lookup: handle => this.request(`/relay/lookups/${encodeURIComponent(handle)}`).pipe(Effect.map(value => {
        const row = object(value);
        if (!Number.isSafeInteger(row.exitCode) || !Array.isArray(row.zones) || !hash(row.proofHash)) invalid("invalid relay lookup response");
        return row as unknown as import("./ports.ts").RelayLookupResult;
      })),
    };
  }
  attachTxid(space: string, txid: string): Result<Json> {
    return this.request(`/spaces/${encodeURIComponent(space)}/commit/txid`, { txid }) as Result<Json>;
  }
}
export function kernelHttpPorts(origin: string): Pick<ControllerPorts, "delegate" | "broadcast" | "capture" | "height" | "commitment" | "certificates" | "publication" | "fulfillment" | "attachTxid"> {
  const adapter = new HttpKernelAdapter(origin);
  return { delegate: space => adapter.delegate(space), broadcast: (space, feeRate) => adapter.broadcast(space, feeRate),
    capture: batch => batch.txid ? adapter.capture(batch.space, batch.txid) : Effect.succeed(null), height: () => adapter.height(),
    commitment: adapter.commitment(), certificates: adapter.certificates(), publication: adapter.publication(),
    fulfillment: adapter.fulfillment(), attachTxid: (space, txid) => adapter.attachTxid(space, txid) };
}
