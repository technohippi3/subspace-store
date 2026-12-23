import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export interface LiveAdapterConfig {
  readonly port: number;
  readonly coreUrl: string; readonly coreCookiePath: string;
  readonly spacedUrl: string; readonly spacedCookiePath: string;
  readonly subsUrl: string; readonly relayUrl: string; readonly verifierPath: string;
  readonly operatorWallet: string; readonly workDirectory: string;
  readonly storeRegistryUrl: string; readonly storeRegistryToken: string;
}
class RpcError extends Error {
  readonly rpcError: unknown;
  constructor(method: string, rpcError: unknown) { super(`${method}: ${JSON.stringify(rpcError)}`); this.rpcError = rpcError; }
}
class JsonRpc {
  private n = 0;
  private readonly url: string; private readonly cookiePath: string;
  constructor(url: string, cookiePath: string) { this.url = url; this.cookiePath = cookiePath; }
  async call(method: string, params: unknown[] = []): Promise<unknown> {
    const cookie = readFileSync(this.cookiePath, "utf8").trim();
    const response = await fetch(this.url, { method: "POST", signal: AbortSignal.timeout(120_000),
      headers: { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(cookie).toString("base64") },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.n, method, params }) });
    const text = await response.text();
    let row: { result?: unknown; error?: unknown };
    try { row = JSON.parse(text) as { result?: unknown; error?: unknown }; }
    catch { throw Error(`${method}: invalid JSON-RPC response`); }
    if (row.error) throw new RpcError(method, row.error);
    return row.result;
  }
}
const obj = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("expected object upstream");
  return value as Record<string, unknown>;
};
const hex64 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
async function bodyBytes(request: IncomingMessage, maximum = 2 * 1024 * 1024): Promise<Buffer> {
  const parts: Buffer[] = []; let size = 0;
  for await (const part of request) {
    const bytes = Buffer.from(part); size += bytes.length;
    if (size > maximum) throw Error("adapter request too large");
    parts.push(bytes);
  }
  return Buffer.concat(parts);
}
async function upstream(config: LiveAdapterConfig, path: string, body?: Buffer, raw = false): Promise<{ status: number; body: Buffer }> {
  const response = await fetch(config.subsUrl.replace(/\/$/, "") + path, { method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body }),
    ...(path.endsWith("/broadcast") ? {} : { signal: AbortSignal.timeout(30_000) }), redirect: "error" });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!raw && !response.ok) throw Error(`subs HTTP ${response.status}: ${bytes.toString("utf8").slice(0, 300)}`);
  return { status: response.status, body: bytes };
}
async function verifyMessage(config: LiveAdapterConfig, message: Uint8Array, anchors: unknown, label: string) {
  const safe = label.replace(/[^A-Za-z0-9_.@-]/g, "_").slice(0, 100) || "message";
  const directory = join(config.workDirectory, `${String(Date.now())}-${randomUUID()}-${safe}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const messagePath = join(directory, "message.bin"), anchorsPath = join(directory, "anchors.json");
  writeFileSync(messagePath, message, { mode: 0o600 }); writeFileSync(anchorsPath, JSON.stringify(anchors), { mode: 0o600 });
  const result = await new Promise<{ code: number; stdout: string; stderr: string; exited: boolean }>(resolve => {
    execFile(config.verifierPath, [messagePath, anchorsPath], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const exited = !error || typeof error.code === "number";
      const code = typeof error?.code === "number" ? error.code : error ? 1 : 0;
      resolve({ code, stdout, stderr, exited });
    });
  });
  writeFileSync(join(directory, "libveritas.stdout.json"), result.stdout, { mode: 0o600 });
  if (result.stderr) writeFileSync(join(directory, "libveritas.stderr.txt"), result.stderr, { mode: 0o600 });
  if (!result.exited) throw Error("certificate verifier did not exit normally");
  let parsed: unknown;
  try { parsed = JSON.parse(result.stdout) as unknown; }
  catch { throw Error("certificate verifier output is malformed"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error("certificate verifier output is malformed");
  const row = parsed as Record<string, unknown>;
  if (result.code === 0) {
    if (row.verified !== true || !Array.isArray(row.zones)) throw Error("certificate verifier success output is malformed");
  } else if (result.code !== 1 || row.verified !== false || typeof row.error !== "string") throw Error("certificate verifier failure output is malformed");
  return { ...row, exitCode: result.code, artifactDirectory: directory };
}
function coreAbsent(error: unknown): boolean {
  if (!(error instanceof RpcError) || !error.rpcError || typeof error.rpcError !== "object" || Array.isArray(error.rpcError)) return false;
  const row = error.rpcError as { code?: unknown; message?: unknown };
  return row.code === -5 && typeof row.message === "string" && row.message.startsWith("No such mempool or blockchain transaction");
}
async function transactionPosition(core: JsonRpc, txid: string) {
  let tx: Record<string, unknown>;
  try { tx = obj(await core.call("getrawtransaction", [txid, true])); }
  catch (error) { if (coreAbsent(error)) return null; throw error; }
  if (typeof tx.blockhash !== "string" || !hex64(tx.blockhash)) return null;
  const header = obj(await core.call("getblockheader", [tx.blockhash]));
  const chain = obj(await core.call("getblockchaininfo"));
  if (!integer(header.height) || !integer(chain.blocks) || chain.blocks < header.height) throw Error("impossible Core transaction position");
  return { height: header.height, depth: chain.blocks - header.height };
}
async function unconfirmedAncestors(core: JsonRpc, txid: string): Promise<[string, string][]> {
  const out: [string, string][] = [], seen = new Set<string>();
  async function visit(child: string): Promise<void> {
    const tx = obj(await core.call("getrawtransaction", [child, true]));
    if (!Array.isArray(tx.vin)) throw Error("invalid transaction inputs");
    for (const input of tx.vin) {
      const outpoint = obj(input), parent = outpoint.txid, vout = outpoint.vout;
      if (!hex64(parent) || !integer(vout) || vout > 0xffffffff) throw Error("invalid transaction input outpoint");
      if (seen.has(parent)) continue;
      seen.add(parent);
      const row = obj(await core.call("getrawtransaction", [parent, true]));
      if (typeof row.blockhash === "string") {
        if (!hex64(row.blockhash) || !integer(row.confirmations) || (row.confirmations as number) < 1) throw Error("invalid confirmed ancestor position");
        continue;
      }
      await visit(parent);
      if (typeof row.hex !== "string" || !/^(?:[0-9a-f]{2})+$/.test(row.hex)) throw Error("invalid ancestor bytes");
      out.push([parent, row.hex]);
    }
  }
  await visit(txid);
  return out;
}
async function commitment(spaced: JsonRpc, space: string, root?: string) {
  const result = await spaced.call("getcommitment", root === undefined ? [space] : [space, root]);
  return result === null ? null : obj(result);
}
async function anchors(spaced: JsonRpc): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try { return await spaced.call("getrootanchors"); }
    catch (error) {
      if (attempt >= 19 || !/anchors file/.test(error instanceof Error ? error.message : "")) throw error;
      await new Promise(done => setTimeout(done, 250));
    }
  }
}
function send(response: ServerResponse, status: number, body: unknown, type = "application/json") {
  response.writeHead(status, { "Content-Type": type });
  response.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
export async function startLiveAdapter(config: LiveAdapterConfig) {
  mkdirSync(config.workDirectory, { recursive: true, mode: 0o700 });
  const core = new JsonRpc(config.coreUrl, config.coreCookiePath), spaced = new JsonRpc(config.spacedUrl, config.spacedCookiePath);
  const server = createServer(async (request, response) => {
    const fail = (status: number, error: unknown) => send(response, status, { error: error instanceof Error ? error.message.slice(0, 500) : "adapter failure" });
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1"), path = url.pathname;
      const input = request.method === "POST" ? await bodyBytes(request) : undefined;
      const pass = async (target: string) => {
        appendFileSync(join(config.workDirectory, "adapter-events.jsonl"), JSON.stringify({ method: request.method, path: target }) + "\n", { mode: 0o600 });
        const result = await upstream(config, target + url.search, input, true);
        send(response, result.status, result.body, target.endsWith("/message") ? "application/octet-stream" : "application/json");
      };
      if (request.method === "GET" && (path === "/pending" || path === "/health")) {
        const upstreamResponse = await fetch(config.storeRegistryUrl.replace(/\/$/, "") + path + url.search, {
          headers: { Authorization: `Bearer ${config.storeRegistryToken}` }, signal: AbortSignal.timeout(10_000), redirect: "error" });
        return send(response, upstreamResponse.status, Buffer.from(await upstreamResponse.arrayBuffer()));
      }
      if (request.method === "POST" && path === "/ack") {
        const row = JSON.parse(input!.toString("utf8")) as { handles?: unknown };
        if (!row || typeof row !== "object" || !Array.isArray(row.handles) || row.handles.length > 1000 ||
            row.handles.some(entry => !entry || typeof entry !== "object" || Array.isArray(entry) ||
              typeof (entry as { handle?: unknown }).handle !== "string" || typeof (entry as { outcome?: unknown }).outcome !== "string"))
          return send(response, 400, { error: "invalid acknowledgement" });
        return send(response, 200, {});
      }
      if (path === "/status" || path === "/registry/sync" || /^\/spaces\/[^/]+\/(?:pipeline|handles|park|commit|rollback-local|proving\/push|publish)$/.test(path) ||
          /^\/spaces\/[^/]+\/handles\/[^/]+$/.test(path)) return await pass(path);
      const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
      if (request.method === "GET" && parts[0] === "spaces" && parts[2] === "delegate" && parts.length === 3) {
        const num = await spaced.call("getdelegation", [parts[1]!]);
        if (num === null || num === undefined) return send(response, 503, { error: "space delegate unavailable" });
        const row = obj(await spaced.call("getnum", [num]));
        if (!hex64(row.txid) || !integer(row.n)) return send(response, 503, { error: "invalid delegate outpoint" });
        return send(response, 200, { outpoint: `${row.txid}:${row.n}` });
      }
      if (request.method === "POST" && parts[0] === "spaces" && parts[2] === "broadcast" && parts.length === 3) return await pass(path);
      if (request.method === "GET" && parts[0] === "spaces" && parts[2] === "transactions" && parts.length === 4) {
        const txid = parts[3]!;
        let raw: unknown;
        try { raw = await core.call("getrawtransaction", [txid]); }
        catch (error) { if (coreAbsent(error)) return send(response, 404, {}); throw error; }
        if (typeof raw !== "string" || !/^(?:[0-9a-f]{2})+$/.test(raw)) throw Error("invalid commitment transaction bytes");
        return send(response, 200, { txid, raw, ancestors: await unconfirmedAncestors(core, txid) });
      }
      if (request.method === "GET" && path === "/chain/tip") {
        const row = obj(await core.call("getblockchaininfo"));
        if (!integer(row.blocks) || !hex64(row.bestblockhash)) throw Error("invalid Core tip");
        return send(response, 200, { height: row.blocks, hash: row.bestblockhash });
      }
      if (request.method === "GET" && path === "/chain/spaced-tip") {
        const row = obj(await spaced.call("getserverinfo")), tip = obj(row.tip);
        if (!hex64(tip.hash)) throw Error("invalid spaced tip");
        return send(response, 200, { hash: tip.hash });
      }
      if (request.method === "GET" && parts[0] === "chain" && parts[1] === "transactions" && parts.length === 3) {
        const position = await transactionPosition(core, parts[2]!);
        return position === null ? send(response, 404, {}) : send(response, 200, position);
      }
      if (request.method === "GET" && parts[0] === "spaces" && parts[2] === "roots" && parts.length === 4) {
        const row = await commitment(spaced, parts[1]!, parts[3]!);
        return row && row.state_root === parts[3] && integer(row.block_height) ? send(response, 200, { root: parts[3], height: row.block_height }) : send(response, 404, {});
      }
      if (request.method === "GET" && path === "/chain/newest-root-anchor") {
        const list = await anchors(spaced), first = Array.isArray(list) && list.length ? obj(list[0]) : null, block = first ? obj(first.block) : null;
        return send(response, 200, { height: block && integer(block.height) ? block.height : null });
      }
      if (request.method === "GET" && parts[0] === "spaces" && parts[2] === "commitment" && parts.length === 3) {
        const row = await commitment(spaced, parts[1]!);
        return send(response, 200, { root: row && hex64(row.state_root) ? row.state_root : null });
      }
      if (request.method === "GET" && path === "/certificates/anchors") return send(response, 200, await anchors(spaced));
      if (request.method === "GET" && parts[0] === "certificates" && parts[2] === "message" && parts.length === 3) {
        return await pass(`/certs/${encodeURIComponent(parts[1]!)}/message`);
      }
      if (request.method === "GET" && parts[0] === "relay" && parts[1] === "lookups" && parts.length === 3) {
        const handle = parts[2]!, at = handle.indexOf("@");
        if (at < 1) return send(response, 400, { error: "invalid handle" });
        const space = handle.slice(at), query = encodeURIComponent(`${space},${handle}`);
        const relayResponse = await fetch(`${config.relayUrl.replace(/\/$/, "")}/query?q=${query}`, { signal: AbortSignal.timeout(30_000), redirect: "error" });
        if (!relayResponse.ok) throw Error(`relay lookup HTTP ${relayResponse.status}`);
        const message = Buffer.from(await relayResponse.arrayBuffer());
        if (!message.length || message.length > 1024 * 1024) throw Error("invalid relay message size");
        const verified = await verifyMessage(config, message, await anchors(spaced), `relay-${handle}`);
        return send(response, 200, { ...verified, proofHash: createHash("sha256").update(message).digest("hex") });
      }
      if (request.method === "POST" && path === "/certificates/verify") {
        const row = JSON.parse(input!.toString("utf8")) as { message_b64?: unknown; anchors?: unknown };
        if (typeof row.message_b64 !== "string" || row.anchors === undefined) return send(response, 400, { error: "message_b64 and anchors required" });
        const message = Buffer.from(row.message_b64, "base64");
        if (!message.length || message.length > 1024 * 1024) return send(response, 400, { error: "invalid message size" });
        const verified = await verifyMessage(config, message, row.anchors, createHash("sha256").update(message).digest("hex"));
        return send(response, 200, verified);
      }
      return send(response, 404, { error: "not found" });
    } catch (error) {
      try { appendFileSync(join(config.workDirectory, "adapter-errors.log"), `${new Date().toISOString()} ${request.method} ${request.url}: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`, { mode: 0o600 }); } catch { /* evidence writing never masks the failure */ }
      fail(503, error);
    }
  });
  await new Promise<void>(resolve => server.listen(config.port, "127.0.0.1", resolve));
  const address = server.address(), port = address && typeof address === "object" ? address.port : config.port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}
export { JsonRpc, verifyMessage, anchors };
