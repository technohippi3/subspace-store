import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Effect } from "effect";
import type { SalesStore } from "../../src/application/store.ts";
import { serve } from "../../src/application/http.ts";
import { serveOperator } from "../../src/application/operator-http.ts";
import { payment, refundPolicy, script, use } from "./application-fixture.ts";
import { sendingFixture, paymentId } from "./refund-sending-fixture.ts";
import { credential } from "./entry-http-common.ts";

async function freePort() {
  const server = createNetServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw Error("missing port");
  await new Promise<void>(resolve => server.close(() => resolve())); return address.port;
}
async function switchingProxy(t: TestContext) {
  const control = { target: "", beforePath: "", afterPath: "", paths: [] as string[] };
  const server = createServer(async (request, response) => {
    try {
      const parts: Buffer[] = []; for await (const part of request) parts.push(Buffer.from(part));
      control.paths.push(`${request.method} ${request.url}`);
      if (control.beforePath && request.url === control.beforePath) { control.beforePath = ""; response.destroy(); return; }
      const upstream = await fetch(control.target + request.url, { method: request.method!,
        headers: { Authorization: request.headers.authorization ?? "", "Content-Type": "application/json" },
        ...(request.method === "POST" ? { body: Buffer.concat(parts).toString() } : {}) });
      const body = await upstream.text();
      if (control.afterPath && request.url === control.afterPath) { control.afterPath = ""; response.destroy(); return; }
      response.writeHead(upstream.status, { "Content-Type": "application/json" }); response.end(body);
    } catch { response.destroy(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address(); if (!address || typeof address === "string") throw Error("proxy unavailable");
  return { url: `http://127.0.0.1:${address.port}`, control };
}
test("O66: the shipped operator command recovers a cancelled checkout refund across dropped replies and restart", async (t) => {
  const f = sendingFixture(t), proxy = await switchingProxy(t), execute = promisify(execFile);
  const main = fileURLToPath(new URL("../../src/seller.ts", import.meta.url)), configuration = join(f.root, "operator-runtime.json");
  const operatorCredential = join(f.root, "operator-credential"), subsCredential = join(f.root, "subs-credential"), cookie = join(f.root, "core-cookie");
  writeFileSync(operatorCredential, credential, { mode: 0o600 }); writeFileSync(subsCredential, "mock-subs-credential".padEnd(48, "z"), { mode: 0o600 });
  writeFileSync(cookie, "__cookie__:mock-runtime-cookie", { mode: 0o600 });
  let buyerPort = 0;
  const cli = async (...args: string[]) => JSON.parse((await execute(process.execPath, [main, configuration, ...args], { timeout: 15000, maxBuffer: 1_000_000 })).stdout) as { [key: string]: unknown };
  const buyer = async (path: string, value?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${buyerPort}${path}`, { method: value === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
    return { code: response.status, value: await response.json() as { [key: string]: unknown } };
  };
  async function phase(work: (store: SalesStore) => Promise<void>) {
    await use(f, store => Effect.gen(function* () {
      const buyerListener = yield* serve(store), operator = yield* serveOperator(store, Effect.succeed(credential));
      proxy.control.target = operator.url; buyerPort = Number(new URL(buyerListener.url).port);
      const subsPort = yield* Effect.promise(() => freePort());
      writeFileSync(configuration, JSON.stringify({ version: 1, network: "regtest", database: f.config.database,
        journalDirectory: f.config.journalDirectory,
        listen: { buyer: buyerPort, operator: Number(new URL(proxy.url).port), subs: subsPort },
        core: { url: "http://127.0.0.1:1/", cookiePath: cookie, wallet: "merchant" },
        credentials: { operator: operatorCredential, subs: subsCredential }, riskBudgetSats: 1_000_000,
        refundPolicy, merchantDestinations: [], pollMilliseconds: 100 }), { mode: 0o600 });
      yield* Effect.promise(() => work(store));
    }));
  }

  let prepared: { [key: string]: unknown } = {};
  await phase(async () => {
    await cli("space", "add", "space", "--apply"); await cli("name", "list", "n0@space", "1000", "--apply"); await cli("resume", "--apply");
    const request = await buyer("/requests", { handle: "n0@space", script_pubkey: script }); assert.equal(request.code, 201);
    const token = String(request.value.token), orderPath = `/orders/${token}`;
    assert.equal((await buyer(`${orderPath}/quote`, {})).code, 200);
    f.node.outputs = [{ ...payment(1, 10_000, 6), outpoint: paymentId }];
    assert.equal((await buyer(`${orderPath}/refund-destination`, { address: "buyer-refund" })).code, 200);
    const cancelled = await buyer(`${orderPath}/cancel`, {}); assert.equal(cancelled.code, 200); assert.equal(cancelled.value.cancellation, "final");

    proxy.control.afterPath = "/operator/orders/o1/refunds";
    await assert.rejects(() => cli("refund", "o1", "--cause", "buyer"));
    assert.equal(f.senderState.builds, 1);
    prepared = await cli("refund", "o1", "--cause", "buyer");
    assert.equal(prepared.phase, "built"); assert.equal(prepared.kind, "cancellation"); assert.equal(prepared.cause, "buyer");
    assert.equal(typeof prepared.gid, "string"); assert.match(String(prepared.txid), /^[0-9a-f]{64}$/);
    assert.equal(f.senderState.builds, 1); assert.equal(f.sent.length, 0);
    const inspected = await cli("refund-status", String(prepared.gid));
    assert.equal(inspected.gid, prepared.gid); assert.equal(inspected.txid, prepared.txid);
    const requestsBeforeMalformed = proxy.control.paths.length;
    for (const args of [
      ["refund", "o1", "--cause", "buyer", "--kind"],
      ["refund", "o1", "--cause", "buyer", "--kind", "cancellation", "--kind", "excess"],
      ["broadcast-refund", String(prepared.gid), "--txid", String(prepared.txid), "--confirm"],
      ["refund-status", "not-a-group"],
    ]) await assert.rejects(() => cli(...args));
    assert.equal(proxy.control.paths.length, requestsBeforeMalformed);
  });

  await phase(async () => {
    const inspectedAfterRestart = await cli("refund-status", String(prepared.gid));
    for (const key of ["gid", "oid", "kind", "cause", "phase", "txid", "refund_address", "charged_sats", "maximum_charge_sats", "to_buyer_sats", "fee_sats", "buyer_fee_sats", "merchant_fee_sats"])
      assert.equal(inspectedAfterRestart[key], prepared[key]);
    assert.equal(f.senderState.builds, 1); assert.equal(f.sent.length, 0);

    proxy.control.afterPath = `/operator/refunds/${prepared.gid}/broadcast`;
    await assert.rejects(() => cli("broadcast-refund", String(prepared.gid), "--txid", String(prepared.txid), "--confirm", String(prepared.gid)));
    assert.equal(f.sent.length, 1);
  });

  await phase(async () => {
    const recovered = await cli("refund-status", String(prepared.gid));
    assert.equal(recovered.txid, prepared.txid); assert.equal(recovered.status, "mempool");
    const retried = await cli("broadcast-refund", String(prepared.gid), "--txid", String(prepared.txid), "--confirm", String(prepared.gid));
    assert.equal(retried.gid, prepared.gid); assert.equal(retried.txid, prepared.txid); assert.equal(retried.status, "mempool");
    assert.equal(f.senderState.builds, 1); assert.equal(f.sent.length, 1);
  });
});
