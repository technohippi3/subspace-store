import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { refuse } from "./errors.ts";
import { operatorToken } from "./preparation-adapters.ts";
import type { ProofIdentity, ProverProvider } from "./prover.ts";

export interface BatchProverConfig {
  readonly endpoint: string;
  readonly auth: "bearer";
  readonly token_file: string;
  readonly jobIdFormat: "input-sha256";
  readonly verifier: string;
}
export interface BatchProver {
  readonly provider: ProverProvider;
  readonly endpoint: string;
  readonly lock: string;
  next(space: string): Promise<Buffer | null>;
  applied(identity: ProofIdentity, receipt: Buffer): boolean;
  fulfill(space: string, body: Buffer): Promise<void>;
  verify(kind: ProofIdentity["kind"], initial: string, root: string, receipt: Buffer): Buffer;
}

export function validProver(value: unknown): value is BatchProverConfig {
  if (!value || typeof value !== "object" || Object.keys(value).sort().join() !== "auth,endpoint,jobIdFormat,token_file,verifier") return false;
  const v = value as BatchProverConfig;
  if (v.auth !== "bearer" || v.jobIdFormat !== "input-sha256" ||
      ![v.token_file, v.verifier].every(p => typeof p === "string" && isAbsolute(p) && !p.includes("\0")) ||
      typeof v.endpoint !== "string") return false;
  try {
    const url = new URL(v.endpoint);
    return [url.origin, url.origin + "/"].includes(v.endpoint) && (url.protocol === "https:" ||
      url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname));
  } catch { return false; }
}

const limit = 2 * 1024 * 1024;
async function request(url: string, maximum: number, body?: Buffer, auth?: string, status = 200, absent = false) {
  const response = await fetch(url, { method: body ? "POST" : "GET", redirect: "error",
    signal: AbortSignal.timeout(30_000), ...(body && { body: new Uint8Array(body) }),
    headers: { Connection: "close", ...(body && { "Content-Type": "application/octet-stream" }),
      ...(auth && { Authorization: "Bearer " + operatorToken(auth) }) } });
  if (response.status !== status || !response.body) {
    await response.body?.cancel();
    if (absent && response.status === 404) return null;
    refuse("unexpected proof service response", "unavailable");
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.length;
    if (size > maximum) { await reader.cancel(); refuse("oversized proof service response", "invalid"); }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

export function httpBatchProver(config: BatchProverConfig, subs: string, controller: string, data: string): BatchProver {
  const reader = proofReadback(config, data);
  const { endpoint } = reader;
  const native = (space: string) => subs + "/spaces/" + encodeURIComponent(space);
  const token = config.token_file;
  return {
    ...reader, lock: join(controller, "prover.lock"),
    provider: {
      async submit(input, identity) {
        const raw = await request(endpoint + "/prove", 65536, input, token, 202);
        const row = JSON.parse(raw!.toString());
        if (row.status !== "pending" || row.job_id !== identity.inputDigest) refuse("prover acceptance differs", "invalid");
        return row.job_id;
      },
      async job(id) {
        const raw = await request(endpoint + "/jobs/" + encodeURIComponent(id), 65536, undefined, token, 200, true);
        return raw === null ? null : JSON.parse(raw.toString());
      },
      receipt: id => request(endpoint + "/jobs/" + encodeURIComponent(id) + "/receipt", limit - 9, undefined, token, 200, true),
    },
    async next(space) {
      const raw = await request(native(space) + "/proving/next", 7_000_001);
      if (raw?.length === 1 && raw[0] === 0) return null;
      if (!raw || raw[0] !== 1 || raw.length < 2) refuse("invalid next proof option", "invalid");
      return raw.subarray(1);
    },
    async fulfill(space, body) {
      if (body.length <= 9 || body.length > limit) refuse("invalid proof fulfillment size", "invalid");
      const raw = await request(native(space) + "/proving/fulfill", 65536, body);
      if (JSON.parse(raw!.toString())?.success !== true) refuse("uncertain proof fulfillment", "restore_required");
    },
  };
}

export type ProofReadback = Pick<BatchProver, "endpoint" | "applied" | "verify">;

/** No provider token, job API or native write port is needed during recovery. */
export function proofReadback(config: BatchProverConfig, data: string): ProofReadback {
  if (!validProver(config)) refuse("invalid controller prover configuration", "invalid");
  return {
    endpoint: new URL(config.endpoint).origin,
    applied(identity, receipt) {
      // At the pin only a fold updates chain.tip_receipt_id. A drained
      // queue alone cannot prove what was attached to this commitment.
      const fields = identity.billing as Record<string, string>;
      if (!/^@[a-z0-9][a-z0-9-]{0,62}$/.test(identity.space) ||
          !/^[0-9a-f]{16}$/.test(fields.id ?? "")) return false;
      const dir = join(data, identity.space), file = join(dir, "subs.db");
      if (!lstatSync(data).isDirectory() || !lstatSync(dir).isDirectory()) return false;
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1) return false;
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        db.exec("pragma query_only=on; pragma trusted_schema=off");
        const column = identity.kind === "fold" ? "aggregate_receipt_id" : "step_receipt_id";
        const row = db.prepare(`select 1 from commitments c join receipts r on r.id=c.${column}
          where c.id=? and c.idx=? and c.root=? and c.prev_root=? and c.commit_txid is null
          and c.idx=(select max(idx) from commitments) and r.kind=? and r.data=?`)
          .get(Buffer.from(fields.id!, "hex").readBigInt64LE(), Number(fields.index),
            identity.commitment, fields.previous!, identity.kind, receipt);
        const current = lstatSync(file);
        return !!row && current.dev === stat.dev && current.ino === stat.ino;
      } finally { db.close(); }
    },
    verify(kind, initial, root, receipt) {
      const result = spawnSync(config.verifier, ["proof", kind, initial, root], {
        input: receipt, timeout: 30_000, maxBuffer: 65536, env: { PATH: "/usr/bin:/bin" },
      });
      if (result.error || result.status !== 0) refuse("proof receipt did not verify", "invalid");
      const row = JSON.parse(result.stdout.toString());
      if (row.kind !== kind || row.initial !== initial || row.root !== root ||
          typeof row.commitment !== "string" || !/^[0-9a-f]{322}$/.test(row.commitment))
        refuse("invalid verified proof journal", "invalid");
      return Buffer.from(row.commitment, "hex");
    },
  };
}
