import { readFile } from "node:fs/promises";
import { SINGLE_USE } from "../http-client.ts";
import { randomUUID } from "node:crypto";
import { Data, Effect } from "effect";

export class RpcError extends Data.TaggedError("RpcError")<{
  readonly method: string; readonly kind: "transport" | "protocol" | "rejected";
  readonly rpcCode: number | null; readonly message: string; readonly oversized?: true;
}> {}
export interface RpcConfig { readonly url: string; readonly cookiePath: string; readonly wallet?: string;
  readonly timeoutMs?: number; readonly maximumBytes?: number }
function error(method: string, kind: RpcError["kind"], rpcCode: number | null = null): RpcError {
  // Node errors may contain response bodies or credentials. Never propagate them.
  return new RpcError({ method, kind, rpcCode, message: `Bitcoin RPC ${method} failed (${kind})` });
}
function oversized(method: string): RpcError {
  return new RpcError({ method, kind: "protocol", rpcCode: null, oversized: true,
    message: `Bitcoin RPC ${method} failed (protocol)` });
}
function endpoint(config: RpcConfig): string {
  let url: URL;
  try { url = new URL(config.url); } catch { throw error("configuration", "protocol"); }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw error("configuration", "protocol");
  if (config.wallet !== undefined) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(config.wallet)) throw error("configuration", "protocol");
    url.pathname = `/wallet/${encodeURIComponent(config.wallet)}`;
  }
  return url.href;
}
export const ADDRESS_BATCH_SIZE = 100;
export const TRANSACTION_BATCH_SIZE = 32;
interface Request { jsonrpc: "2.0"; id: string; method: string; params: readonly unknown[] }

function result(method: string, decoded: unknown, id: string, ok: boolean, batch: boolean) {
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw error(method, "protocol");
  const reply = decoded as { jsonrpc?: unknown; id?: unknown; error?: unknown; result?: unknown };
  if (reply.id !== id || (batch && (reply.jsonrpc !== "2.0" || ("error" in reply) === ("result" in reply))))
    throw error(method, "protocol");
  if (reply.error !== null && reply.error !== undefined) {
    if ("result" in reply && reply.result !== null) throw error(method, "protocol");
    const code = (reply.error as { code?: unknown }).code;
    if (!Number.isSafeInteger(code)) throw error(method, "protocol");
    throw error(method, "rejected", code as number);
  }
  if (!ok || !("result" in reply)) throw error(method, "protocol");
  return reply.result;
}

export class BitcoinRpc {
  private readonly config: RpcConfig;
  private readonly url: string;
  constructor(config: RpcConfig) {
    this.url = endpoint(config); this.config = { ...config };
    for (const n of [config.timeoutMs ?? 10_000, config.maximumBytes ?? 16_777_216])
      if (!Number.isSafeInteger(n) || n < 1) throw error("configuration", "protocol");
  }
  call(method: string, ...params: readonly unknown[]): Effect.Effect<unknown, RpcError> {
    return this.send(method, () => [{ jsonrpc: "2.0", id: randomUUID(), method, params }], false)
      .pipe(Effect.map(results => results[0]));
  }
  // These two read-only methods are the only batch entry points.
  transactions(ids: readonly string[]): Effect.Effect<unknown[], RpcError> {
    const method = "getrawtransaction";
    return this.send(method, () => {
      if (this.config.wallet !== undefined || !ids.length || ids.length > TRANSACTION_BATCH_SIZE ||
          new Set(ids).size !== ids.length || !ids.every(id => typeof id === "string" && /^[0-9a-f]{64}$/.test(id)))
        throw error(method, "protocol");
      return ids.map(txid => ({ jsonrpc: "2.0", id: randomUUID(), method, params: [txid, true] }));
    }, true);
  }
  addressInfo(addresses: readonly string[]): Effect.Effect<unknown[], RpcError> {
    const method = "getaddressinfo";
    return this.send(method, () => {
      if (!addresses.length || addresses.length > ADDRESS_BATCH_SIZE) throw error(method, "protocol");
      return addresses.map(address => ({ jsonrpc: "2.0", id: randomUUID(), method, params: [address] }));
    }, true);
  }
  private send(method: string, build: () => Request[], batch: boolean) {
    const self = this;
    return Effect.tryPromise({ try: async signal => {
      if (!/^[a-z][a-z0-9]*$/.test(method)) throw error("configuration", "protocol");
      const cookie = (await readFile(self.config.cookiePath, "utf8")).trim();
      if (cookie.length > 4096 || !/^[^:\s]+:[^\s]+$/.test(cookie)) throw error(method, "transport");
      const requests = build();
      const response = await fetch(self.url, { method: "POST", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(self.config.timeoutMs ?? 10_000)]),
        headers: { ...SINGLE_USE, "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(cookie).toString("base64") },
        body: JSON.stringify(batch ? requests : requests[0]) });
      const maximum = self.config.maximumBytes ?? 16_777_216;
      if (!response.body) throw error(method, "protocol");
      if (Number(response.headers.get("content-length") ?? 0) > maximum) {
        await response.body.cancel(); throw oversized(method);
      }
      const reader = response.body.getReader(), chunks: Uint8Array[] = []; let length = 0;
      try {
        for (;;) {
          const part = await reader.read(); if (part.done) break;
          length += part.value.length;
          if (length > maximum) throw oversized(method);
          chunks.push(part.value);
        }
      } finally { await reader.cancel(); reader.releaseLock(); }
      let decoded: unknown;
      try {
        decoded = JSON.parse(Buffer.concat(chunks).toString("utf8"),
          (key: string, value: unknown, context?: { source?: string }) => {
            // Preserve Core's exact decoded-output BTC number before binary
            // floating point can round it. Node 24 supplies primitive sources.
            if (["value", "amount", "feerate"].includes(key) && typeof value === "number") {
              if (!context?.source) throw Error("numeric source unavailable");
              return context.source;
            }
            return value;
          });
      } catch { throw error(method, "protocol"); }
      if (!batch) return [result(method, decoded, requests[0]!.id, response.ok, false)];
      if (!Array.isArray(decoded) || decoded.length !== requests.length) throw error(method, "protocol");
      const byId = new Map<string, unknown>();
      for (const reply of decoded) {
        if (typeof reply?.id !== "string" || byId.has(reply.id)) throw error(method, "protocol");
        byId.set(reply.id, reply);
      }
      return requests.map(({ id }) => result(method, byId.get(id), id, response.ok, true));
    }, catch: cause => cause instanceof RpcError ? cause : error(method, "transport") });
  }
}
