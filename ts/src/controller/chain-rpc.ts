import { readFileSync } from "node:fs";
import { carriesCommitmentRoot } from "../bitcoin/commitment.ts";
import { SINGLE_USE } from "../http-client.ts";
import { boundedResponseBody } from "./http.ts";
import type { CapturedTransaction } from "./ports.ts";
import { hash } from "./records.ts";

export interface RpcClientPeer {
  call(method: string, ...params: unknown[]): Promise<unknown> | unknown;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("invalid RPC response");
  return value as Record<string, unknown>;
}

export class HttpRpcPeer implements RpcClientPeer {
  private n = 0;
  private readonly url: string;
  private readonly cookiePath: string;
  constructor(url: string, cookiePath: string) { this.url = url; this.cookiePath = cookiePath; }
  async call(method: string, ...params: unknown[]): Promise<unknown> {
    const cookie = readFileSync(this.cookiePath, "utf8").trim();
    if (cookie.length > 4096 || !/^[^:\s]+:[^\s]+$/.test(cookie)) throw Error("RPC credential shape invalid");
    const id = ++this.n;
    const response = await fetch(this.url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { ...SINGLE_USE, "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(cookie).toString("base64") },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    const body = await boundedResponseBody(response, 16 * 1024 * 1024);
    const row = record(JSON.parse(body.toString("utf8")));
    if (row.id !== id) throw Error("RPC response identity differs");
    if (row.error !== null && row.error !== undefined) {
      const { code, message } = record(row.error);
      if (!Number.isSafeInteger(code) || typeof message !== "string" || row.result != null) throw Error("invalid RPC error");
      throw Object.assign(Error(`RPC ${method} rejected`), { rpcCode: code, rpcMessage: message });
    }
    if (!response.ok || !("result" in row)) throw Error("RPC response invalid");
    return row.result;
  }
}

// Only for Core getrawtransaction. A disabled or syncing index is also -5.
export function coreTransactionAbsent(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { rpcCode, rpcMessage } = error as { rpcCode?: unknown; rpcMessage?: unknown };
  return rpcCode === -5 && typeof rpcMessage === "string" &&
    /^No such mempool or blockchain transaction(?:\. Use gettransaction for wallet transactions)?\.?$/.test(rpcMessage);
}

// The pinned spaced RPC returns an optional value. Errors are never evidence of absence.
export async function spacedCommitment(spaced: RpcClientPeer, space: string, root?: string): Promise<Record<string, unknown> | null> {
  const value = await spaced.call("getcommitment", space, ...(root === undefined ? [] : [root]));
  return value === null ? null : record(value);
}

function natural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export async function mempoolIds(core: RpcClientPeer): Promise<string[]> {
  const ids = await core.call("getrawmempool");
  if (!Array.isArray(ids) || !ids.every(hash)) throw Error("invalid raw mempool response");
  return ids;
}

// A different input is unrelated. A spend without the expected commitment is negative evidence.
export function delegateSpend(raw: unknown, candidate: string, delegate: string, root: string): boolean | null {
  const tx = record(raw), [txid, index] = delegate.split(":");
  if (tx.txid !== candidate || !Array.isArray(tx.vin) || !Array.isArray(tx.vout)) throw Error("invalid broadcast readback evidence");
  let spends = false;
  for (const value of tx.vin) {
    const input = record(value);
    if (!hash(input.txid) || !natural(input.vout) || input.vout > 0xffffffff) throw Error("invalid transaction input");
    if (input.txid === txid && input.vout === Number(index)) spends = true;
  }
  for (const output of tx.vout) {
    const script = record(record(output).scriptPubKey).hex;
    if (typeof script !== "string" || script.length % 2 !== 0 || !/^[0-9a-f]*$/.test(script)) throw Error("invalid transaction output script");
  }
  return spends ? carriesCommitmentRoot(tx, root) : null;
}

async function activeBlock(core: RpcClientPeer, block: unknown) {
  if (!hash(block)) throw Error("invalid transaction block identity");
  const { hash: id, height, confirmations } = record(await core.call("getblockheader", block));
  if (id !== block || !natural(height) || !natural(confirmations) || confirmations < 1) {
    throw Error("commitment ancestor chain status unavailable");
  }
  return { height, confirmations };
}

export async function transactionBlock(core: RpcClientPeer, txid: string) {
  let value: unknown;
  try { value = await core.call("getrawtransaction", txid, true); }
  catch (error) { if (coreTransactionAbsent(error)) return null; throw error; }
  const tx = record(value);
  if (tx.txid !== txid) throw Error("transaction identity differs");
  return tx.blockhash === undefined ? null : activeBlock(core, tx.blockhash);
}

function bytes(value: unknown): value is string {
  return typeof value === "string" && value.length % 2 === 0 && /^[0-9a-f]+$/.test(value);
}

// Only the initial child lookup may return absence. Once found, the whole dependency
// graph must be readable. A failed attempt leaves no partial archive to replay.
export async function captureTransaction(core: RpcClientPeer, txid: string, prior: string | null): Promise<CapturedTransaction | null> {
  if (!hash(txid)) throw Error("invalid commitment transaction identity");
  let raw: unknown;
  try { raw = await core.call("getrawtransaction", txid, false); }
  catch (error) { if (coreTransactionAbsent(error)) return null; throw error; }
  if (!bytes(raw) || (prior !== null && raw !== prior)) throw Error("captured commitment bytes invalid");
  const ancestors: [string, string][] = [];
  const complete = new Set<string>(), visiting = new Set<string>();
  async function visit(id: string): Promise<void> {
    if (complete.has(id)) return;
    if (visiting.has(id)) throw Error("cyclic transaction inputs");
    visiting.add(id);
    let value: unknown;
    try { value = await core.call("getrawtransaction", id, true); }
    catch (error) {
      if (id !== txid && coreTransactionAbsent(error)) throw Error("commitment ancestor bytes unavailable", { cause: error });
      throw error;
    }
    const tx = record(value);
    if (tx.txid !== id) throw Error("transaction identity differs");
    if (id !== txid && tx.blockhash !== undefined) {
      if (!natural(tx.confirmations) || tx.confirmations < 1) throw Error("invalid confirmed ancestor position");
      await activeBlock(core, tx.blockhash);
    } else {
      if (!bytes(tx.hex) || (id === txid && tx.hex !== raw)) throw Error("invalid captured transaction bytes");
      if (!Array.isArray(tx.vin) || !tx.vin.length) throw Error("invalid transaction inputs");
      for (const input of tx.vin) {
        const { txid: parent, vout } = record(input);
        if (!hash(parent) || !natural(vout) || vout > 0xffffffff) throw Error("invalid transaction input outpoint");
        await visit(parent);
      }
      if (id !== txid) ancestors.push([id, tx.hex]);
    }
    visiting.delete(id);
    complete.add(id);
  }
  await visit(txid);
  return { txid, raw, ancestors };
}
