import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startLiveAdapter } from "../regtest/live-adapter.ts";

type RpcResponder = (method: string, params: unknown[]) => unknown;
async function rpcServer(respond: RpcResponder): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: unknown; method?: unknown; params?: unknown };
      try {
        const result = respond(String(input.method), Array.isArray(input.params) ? input.params : []);
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: input.id ?? null, result }));
      } catch (error) {
        const rpcError = error as { code?: number; message?: string };
        response.writeHead(500, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: input.id ?? null, error: { code: rpcError.code ?? -1, message: rpcError.message ?? "rpc failure" } }));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return { server, url: `http://127.0.0.1:${address.port}` };
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
async function adapterFixture(t: test.TestContext, core: RpcResponder, storeRegistry?: { url: string; token: string },
    verifier?: { stdout: string; code?: number }) {
  const coreRpc = await rpcServer(core), spacedRpc = await rpcServer(() => ({}));
  const directory = mkdtempSync(join(tmpdir(), "live-adapter-test-"));
  writeFileSync(join(directory, "core.cookie"), "user:pass", { mode: 0o600 });
  writeFileSync(join(directory, "spaced.cookie"), "user:pass", { mode: 0o600 });
  let verifierPath = join(directory, "missing-verifier");
  if (verifier) {
    verifierPath = join(directory, "verifier");
    writeFileSync(verifierPath, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(verifier.stdout)}, () => process.exit(${verifier.code ?? 0}));\n`, { mode: 0o700 });
  }
  const adapter = await startLiveAdapter({ port: 0, workDirectory: directory, coreUrl: coreRpc.url, coreCookiePath: join(directory, "core.cookie"),
    spacedUrl: spacedRpc.url, spacedCookiePath: join(directory, "spaced.cookie"), subsUrl: "http://127.0.0.1:9", relayUrl: "http://127.0.0.1:9",
    storeRegistryUrl: storeRegistry?.url ?? "http://127.0.0.1:9", storeRegistryToken: storeRegistry?.token ?? "token", verifierPath, operatorWallet: "operator" });
  t.after(async () => { await adapter.close(); await close(coreRpc.server); await close(spacedRpc.server); });
  return adapter.url;
}


test("live adapter forwards registry health with the store credential", async (t) => {
  const token = "registry-test-token".padEnd(48, "x");
  const seen: string[] = [];
  const registry = createServer((request, response) => {
    seen.push(`${request.method} ${request.url} ${request.headers.authorization ?? ""}`);
    if (request.url === "/health" && request.headers.authorization === `Bearer ${token}`) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    } else {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "unauthorized" }));
    }
  });
  await new Promise<void>(resolve => registry.listen(0, "127.0.0.1", resolve));
  t.after(async () => close(registry));
  const address = registry.address();
  assert(address && typeof address === "object");
  const url = await adapterFixture(t, () => ({}), { url: `http://127.0.0.1:${address.port}`, token });
  const response = await fetch(`${url}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(seen, [`GET /health Bearer ${token}`]);
});

test("live adapter distinguishes transaction absence from Core read failure", async (t) => {
  const txid = "a".repeat(64);
  let code = -5, message = "No such mempool or blockchain transaction. Use gettransaction for wallet transactions.";
  const url = await adapterFixture(t, () => { throw Object.assign(new Error(message), { code }); });
  const missing = await fetch(`${url}/chain/transactions/${txid}`);
  assert.equal(missing.status, 404);
  for (const failure of [
    "No such mempool transaction. Use -txindex or provide a block hash to enable blockchain transaction queries",
    "No such mempool transaction. Blockchain transactions are still in the process of being indexed",
    "core failure",
  ]) {
    message = failure;
    const failed = await fetch(`${url}/chain/transactions/${txid}`);
    assert.equal(failed.status, 503, failure);
  }
  code = -1;
  const failed = await fetch(`${url}/chain/transactions/${txid}`);
  assert.equal(failed.status, 503);
});

test("live adapter fails capture when an unconfirmed ancestor cannot be read", async (t) => {
  const txid = "b".repeat(64), parent = "c".repeat(64);
  const url = await adapterFixture(t, (method, params) => {
    assert.equal(method, "getrawtransaction");
    if (params[0] === txid && params[1] !== true) return "00";
    if (params[0] === txid) return { vin: [{ txid: parent }] };
    throw Object.assign(new Error("No such mempool or blockchain transaction"), { code: -5 });
  });
  const response = await fetch(`${url}/spaces/${encodeURIComponent("@space")}/transactions/${txid}`);
  assert.equal(response.status, 503);
});

test("live adapter fails capture instead of skipping a malformed transaction input", async (t) => {
  const txid = "d".repeat(64);
  const url = await adapterFixture(t, (method, params) => {
    assert.equal(method, "getrawtransaction");
    if (params[0] === txid && params[1] !== true) return "00";
    if (params[0] === txid) return { vin: [{}] };
    throw Error(`unexpected ancestor read ${String(params[0])}`);
  });
  const response = await fetch(`${url}/spaces/${encodeURIComponent("@space")}/transactions/${txid}`);
  assert.equal(response.status, 503);
});

test("live adapter fails capture for a valid parent transaction id with an invalid output index", async (t) => {
  const txid = "e".repeat(64), parent = "f".repeat(64);
  let input: Record<string, unknown> = { txid: parent };
  const url = await adapterFixture(t, (method, params) => {
    assert.equal(method, "getrawtransaction");
    if (params[0] === txid && params[1] !== true) return "00";
    if (params[0] === txid) return { vin: [input] };
    throw Error(`unexpected ancestor read ${String(params[0])}`);
  });
  for (const value of [undefined, -1, 1.5, 0x100000000]) {
    input = { txid: parent, ...(value === undefined ? {} : { vout: value }) };
    const response = await fetch(`${url}/spaces/${encodeURIComponent("@space")}/transactions/${txid}`);
    assert.equal(response.status, 503, JSON.stringify(input));
  }
});

test("live adapter treats malformed verifier output as unavailable and preserves an explicit rejection", async (t) => {
  const body = JSON.stringify({ message_b64: Buffer.from("certificate").toString("base64"), anchors: [] });
  for (const stdout of ["not json", JSON.stringify({ verified: false }), JSON.stringify({ verified: true })]) {
    const url = await adapterFixture(t, () => ({}), undefined, { stdout, code: 1 });
    const response = await fetch(`${url}/certificates/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    assert.equal(response.status, 503, stdout);
  }
  const url = await adapterFixture(t, () => ({}), undefined, { stdout: JSON.stringify({ verified: false, error: "invalid certificate" }), code: 1 });
  const response = await fetch(`${url}/certificates/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
  assert.equal(response.status, 200);
  const row = await response.json() as { exitCode?: unknown; verified?: unknown; error?: unknown; zones?: unknown };
  assert.equal(row.exitCode, 1); assert.equal(row.verified, false); assert.equal(row.error, "invalid certificate"); assert.equal(row.zones, undefined);
});
